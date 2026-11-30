'use strict';

const { randomUUID } = require('node:crypto');
const { auditOutlineCoverage, auditTopicSources, validateOutline, outlineContexts, mergeOutlines, outlineSchema } = require('./staged-syllabus');

const MAX_BYTES = 14 * 1024 * 1024;
const normalPlan = require('../js/plan-catalog').plans[0];
const normalLimits = normalPlan.allowances;
const { CONCEPTS_PER_BATCH, mergeLessonBatches } = require('./staged-lesson-batches');
const fail = (status, message) => Object.assign(new Error(message), { status });

function createStagedStudies({ store, extract, generateOutline, generateLesson, generateAura, maxActive = 2, maxTopicAttempts = 3, savedStudyLimit = normalPlan.savedStudies }) {
  if (!Number.isInteger(savedStudyLimit) || savedStudyLimit < 1 || savedStudyLimit > 1000) {
    throw new RangeError('Saved study limit must be between 1 and 1000.');
  }
  const active = new Set();
  const insertingOwners = new Set();
  const keyFor = (owner, id) => JSON.stringify([owner, id]);
  const leased = record => Boolean(store.leaseMs && record.leaseUntil > Date.now());
  const claimLease = record => { if (store.leaseMs) record.leaseUntil = Date.now() + store.leaseMs; };
  const view = (record, owner) => {
    const running = active.has(keyFor(owner, record.id)) || leased(record);
    const status = value => value === 'generating' && !running ? 'interrupted' : value;
    return {
      id: record.id, status: status(record.status), syllabus: record.syllabus,
      coverage: record.coverage, error: record.error, progress: record.progress || {},
      topics: Object.fromEntries(Object.entries(record.topics)
        .map(([key, { batches, ...value }]) => [key, { ...value, status: status(value.status) }]))
    };
  };
  async function load(owner, id) {
    const record = await store.get(owner, id);
    if (!record) throw fail(404, 'Study not found.');
    return record;
  }
  function reserve(owner, id) {
    const key = keyFor(owner, id);
    if (active.has(key)) return null;
    if (active.size >= maxActive) throw fail(503, 'Study generation is busy. Try again shortly.');
    active.add(key);
    return () => active.delete(key);
  }
  const write = (record, kind, operation, action) =>
    store.put(record, { kind, operation, action, limit: normalLimits[kind] });
  async function run(record, kind, operation, work, markFailure, release) {
    try {
      await work();
    } catch (error) {
      try {
        if (error.status === 409) return;
        delete record.leaseUntil;
        markFailure(record, error.status ? error.message : 'Generation failed. Retry this study.');
        await write(record, kind, operation, 'release');
      } catch { /* The last committed record remains recoverable. */ }
    } finally {
      release();
    }
  }
  async function startOutline(owner, record, release) {
    claimLease(record);
    record.status = 'generating';
    record.attempts = (record.attempts || 0) + 1;
    delete record.error;
    await write(record, 'pdfs', 'outline', 'reserve');
    void run(record, 'pdfs', 'outline', async () => {
      if (!record.pages.length) throw fail(422, 'Stored source text is missing. Upload the PDF again.');
      const contexts = outlineContexts(record.pages);
      record.outlineParts ||= [];
      for (let i = record.outlineParts.length; i < contexts.length; i++) {
        const part = await generateOutline(contexts[i], outlineSchema, { number: i + 1, total: contexts.length });
        const problem = validateOutline(part);
        if (problem) throw fail(502, problem);
        record.outlineParts.push(part);
        claimLease(record);
        await write(record, 'pdfs', 'outline', 'extend');
      }
      const outline = mergeOutlines(record.outlineParts);
      const problem = validateOutline(outline);
      if (problem) throw fail(502, problem);
      const coverage = auditOutlineCoverage(record.pages, outline);
      const mappings = auditTopicSources(record.pages, outline);
      coverage.status = coverage.unmatched.length || coverage.lowTextPages.length ||
        mappings.some(unit => unit.some(topic => topic.issue)) ? 'needs-source-review' : 'structural-check-passed';
      record.syllabus = {
        title: outline.title, subject: outline.subject, summary: outline.summary,
        units: outline.units.map((unit, u) => ({
          title: unit.title, overview: unit.overview, learningGoals: unit.learningGoals,
          topics: unit.topics.map((topic, t) => ({ ...topic, ...mappings[u][t] }))
        }))
      };
      record.coverage = coverage;
      const { outlineParts, leaseUntil, ...completed } = record;
      await write({ ...completed, status: 'ready' }, 'pdfs', 'outline', 'complete');
    }, (failed, error) => Object.assign(failed, { status: 'failed', error }), release);
    return view(record, owner);
  }
  return {
    savedStudyLimit,
    async create(owner, pdfBase64, level) {
      if (typeof pdfBase64 !== 'string' || pdfBase64.length > Math.ceil(MAX_BYTES / 3) * 4 ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(pdfBase64)) throw fail(400, 'Send a valid PDF up to 14 MiB.');
      const bytes = Buffer.from(pdfBase64, 'base64');
      if (bytes.length > MAX_BYTES || bytes.subarray(0, 5).toString() !== '%PDF-') throw fail(422, 'Invalid PDF.');
      const id = randomUUID();
      if (insertingOwners.has(owner)) throw fail(409, 'An upload is already being processed for this account.');
      const release = reserve(owner, 'upload');
      insertingOwners.add(owner);
      try {
        if ((await store.list(owner)).length >= savedStudyLimit) {
          throw Object.assign(fail(409, `Your library holds ${savedStudyLimit} saved studies. Delete a study only if you no longer need it, then try again. Monthly PDF credits are separate.`),
            { code: 'STAGED_LIBRARY_FULL' });
        }
        const extracted = await extract(bytes, 100);
        if (!extracted || !Number.isInteger(extracted.numPages) || extracted.numPages < 1 ||
            extracted.numPages > 100 || extracted.pages?.length !== extracted.numPages) {
          throw fail(422, 'Unable to read the PDF or it exceeds 100 pages.');
        }
        const pages = extracted.pages.map((page, index) => ({
          number: index + 1,
          text: page.needsOcr ? '' : (page.lines?.join('\n') || page.text || '')
        }));
        const chars = pages.reduce((sum, page) => sum + page.text.length, 0);
        if (chars < 60 || chars > 2_000_000) throw fail(422, 'The PDF needs readable text. OCR or split it first.');
        // Transfer the concurrency reservation to the durable document ID.
        const uploadKey = keyFor(owner, 'upload');
        const documentKey = keyFor(owner, id);
        active.delete(uploadKey);
        active.add(documentKey);
        try {
          return await startOutline(owner, {
            version: 1, id, owner, pages, topics: {}, _libraryLimit: savedStudyLimit, level: ['beginner','intermediate','advanced'].includes(level) ? level : 'beginner'
          }, () => active.delete(documentKey));
        } catch (error) {
          active.delete(documentKey);
          throw error;
        }
      } catch (error) {
        release();
        throw error;
      } finally {
        insertingOwners.delete(owner);
      }
    },
    async get(owner, id) { return view(await load(owner, id), owner); },
    async list(owner) {
      if (store.listSummaries) {
        const records = await store.listSummaries(owner);
        return records.map(record => ({
          id: record.id, title: record.title,
          status: record.status === 'generating' && !leased(record) && !active.has(keyFor(owner, record.id))
            ? 'interrupted' : record.status
        }));
      }
      return Promise.all((await store.list(owner)).map(async id => {
        const record = await load(owner, id);
        return { id, status: view(record, owner).status, title: record.syllabus?.title };
      }));
    },
    async retry(owner, id) {
      const current = await load(owner, id);
      if (current.status === 'ready' || leased(current) || active.has(keyFor(owner, id))) return view(current, owner);
      const release = reserve(owner, id);
      try {
        const record = await load(owner, id);
        if (record.status === 'ready' || leased(record)) { release(); return view(record, owner); }
        if (record.attempts >= 3) throw fail(429, 'This study has reached its retry limit.');
        return await startOutline(owner, record, release);
      } catch (error) { release(); throw error; }
    },
    async lesson(owner, id, unitIndex, topicIndex) {
      const current = await load(owner, id);
      const key = `${unitIndex}:${topicIndex}`;
      if (!Number.isInteger(unitIndex) || !Number.isInteger(topicIndex) ||
          !current.syllabus?.units[unitIndex]?.topics[topicIndex]) throw fail(404, 'Topic not found.');
      if (current.topics[key]?.status === 'ready' || leased(current) || active.has(keyFor(owner, id))) return view(current, owner);
      const release = reserve(owner, id);
      try {
        const record = await load(owner, id);
        const previous = record.topics[key];
        if (previous?.status === 'ready' || leased(record)) { release(); return view(record, owner); }
        if ((previous?.attempts || 0) >= maxTopicAttempts) {
          throw fail(429, 'This topic has reached its retry limit. Other topics remain available.');
        }
        const unit = record.syllabus.units[unitIndex];
        const topic = unit.topics[topicIndex];
        const range = topic.sourceRange;
        const pages = range && record.pages.slice(range[0] - 1, range[1]);
        if (topic.issue || !pages?.some(page => page.text.trim())) throw fail(422, 'Topic needs source review.');
        claimLease(record);
        record.topics[key] = { status: 'generating', attempts: (previous?.attempts || 0) + 1, batches: previous?.batches || [] };
        await write(record, 'lessons', key, 'reserve');
        void run(record, 'lessons', key, async () => {
          const progress = record.topics[key];
          for (let offset = progress.batches.length * CONCEPTS_PER_BATCH; offset < topic.conceptTitles.length; offset += CONCEPTS_PER_BATCH) {
            const conceptTitles = topic.conceptTitles.slice(offset, offset + CONCEPTS_PER_BATCH);
            const batch = await generateLesson({ syllabus: record.syllabus, unit,
              topic: { ...topic, conceptTitles }, pages, level: record.level });
            if (JSON.stringify(batch.concepts?.map(concept => concept.title)) !== JSON.stringify(conceptTitles)) {
              throw fail(502, 'A lesson batch did not cover its requested concepts. Retry this topic.');
            }
            progress.batches.push(batch);
            claimLease(record);
            await write(record, 'lessons', key, 'extend');
          }
          const lesson = mergeLessonBatches(progress.batches);
          const { batches, ...completedTopic } = progress;
          const { leaseUntil, ...completed } = record;
          completed.topics = { ...record.topics, [key]: { ...completedTopic, status: 'ready', lesson,
            completionOrder: 1 + Math.max(0, ...Object.values(record.topics).map(item => item.completionOrder || 0)) } };
          await write(completed, 'lessons', key, 'complete');
        }, (failed, error) => {
          delete failed.topics[key].lesson;
          Object.assign(failed.topics[key], { status: 'failed', error });
        }, release);
        return view(record, owner);
      } catch (error) { release(); throw error; }
    },
    async auraResult(owner,id,requestId) {
      if(typeof requestId!=='string'||!/^[a-f0-9-]{36}$/i.test(requestId)) throw fail(400,'Invalid AURA request.');
      const record=await load(owner,id);
      const result=record.aura?.[requestId];
      if(!result) throw fail(404,'AURA request not found.');
      if(result.status==='generating'&&!leased(record)&&!active.has(keyFor(owner,id))) return {status:'interrupted'};
      return result;
    },
    async askAura(owner,id,requestId,question) {
      if(typeof requestId!=='string'||!/^[a-f0-9-]{36}$/i.test(requestId)||typeof question!=='string'||
          !question.trim()||question.length>1200) throw fail(400,'Enter an AURA question of at most 1200 characters.');
      const release=reserve(owner,id);
      if(!release) return this.auraResult(owner,id,requestId);
      try{
        const record=await load(owner,id);
        const existing=record.aura?.[requestId];
        if(existing?.status==='ready'||(existing&&leased(record))){release();return existing;}
        if(leased(record)) throw fail(409,'Wait for the active study job first.');
        const concepts=Object.values(record.topics).filter(topic=>topic.status==='ready')
          .flatMap(topic=>topic.lesson.concepts);
        if(!concepts.length) throw fail(422,'Generate a topic before asking AURA about your lessons.');
        const terms=question.toLowerCase().match(/[a-z0-9]{3,}/g)||[];
        const context=concepts.map(concept=>{
          const title=String(concept.title||'');
          const summary=String(concept.summary||'');
          const text=(title+' '+summary).toLowerCase();
          return {title:title.slice(0,180),summary:summary.slice(0,600),
            excerpt:String(concept.sourceExcerpt||'').slice(0,300),page:String(concept.sourcePage||'').slice(0,40),
            score:terms.filter(term=>text.includes(term)).length};
        }).sort((a,b)=>b.score-a.score).slice(0,6);
        record.aura=Object.fromEntries(Object.entries(record.aura||{}).filter(([key])=>key!==requestId).slice(-19));
        record.aura[requestId]={status:'generating'};
        claimLease(record);
        const operation='aura:'+requestId;
        await write(record,'aura',operation,'reserve');
        void run(record,'aura',operation,async()=>{
          const result=await generateAura(question,context);
          if(typeof result?.answer!=='string'||!result.answer.trim()||result.answer.length>2400)
            throw fail(502,'AURA did not return a usable answer.');
          const {leaseUntil,...completed}=record;
          completed.aura={...record.aura,[requestId]:{status:'ready',answer:result.answer.trim()}};
          await write(completed,'aura',operation,'complete');
        },(failed,error)=>{failed.aura[requestId]={status:'failed',error};},release);
        return {status:'generating'};
      }catch(error){release();throw error;}
    },
    async saveProgress(owner, id, questionIndex, answerIndex) {
      const release = reserve(owner, id);
      if (!release) throw fail(409, 'Wait for generation before saving this answer.');
      try {
        const record = await load(owner, id);
        if (leased(record)) throw fail(409, 'Wait for generation before saving this answer.');
        const questions = Object.values(record.topics).filter(topic => topic.status === 'ready')
          .sort((a,b) => a.completionOrder - b.completionOrder)
          .flatMap(topic => topic.lesson.questions || []);
        if (!Number.isInteger(questionIndex) || !Number.isInteger(answerIndex) ||
            answerIndex < 0 || answerIndex >= (questions[questionIndex]?.options?.length || 0)) {
          throw fail(422, 'Choose a valid study answer.');
        }
        record.progress = { ...record.progress, [questionIndex]: answerIndex };
        await store.put(record);
        return { progress: record.progress };
      } finally { release(); }
    },
    async delete(owner, id) {
      await load(owner, id);
      const release = reserve(owner, id);
      if (!release) throw fail(409, 'Wait for active generation before deleting this study.');
      try {
        const record = await load(owner, id);
        if (leased(record)) throw fail(409, 'Wait for active generation before deleting this study.');
        await store.delete(owner, id, record._revision);
      } finally { release(); }
    }
  };
}

module.exports = { createStagedStudies };
