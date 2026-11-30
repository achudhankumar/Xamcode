'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createStudyStore } = require('../lib/staged-study-store');
const { createStagedStudies } = require('../lib/staged-studies');

const outline = {
  title: 'Database course', subject: 'Databases', summary: 'Study database designs.',
  units: [{ title: 'Database design', overview: 'Design principles', learningGoals: ['Learn relations'],
    topics: [{ title: 'Relational Algebra', overview: 'Query relations', sourcePage: 'Page 1',
      sourceNote: 'An introduction to operations.', conceptTitles: ['Selection'] }] }]
};
const pdfBase64 = Buffer.from('%PDF-1.4\nsynthetic fixture').toString('base64');
const extract = async () => ({ numPages: 1, pages: [
  { lines: ['Chapter 1: Relational Algebra', 'Relational Algebra describes how a query applies a series of operations to relations.'] }
] });
const pause = () => new Promise(resolve => setTimeout(resolve, 10));

async function waitFor(get, condition) {
  for (let i = 0; i < 150; i++) {
    const result = await get();
    if (condition(result)) return result;
    await pause();
  }
  assert.fail('Generation did not settle');
}

test('account records survive process exit, resume, deduplicate and delete safely', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'xc-staged-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storeModule = require.resolve('../lib/staged-study-store');
  const studiesModule = require.resolve('../lib/staged-studies');
  const id = execFileSync(process.execPath, ['-e', `
    const {createStagedStudies}=require(process.argv[1]);
    const {createStudyStore}=require(process.argv[2]);
    const api=createStagedStudies({store:createStudyStore(process.argv[3]),
      extract:${extract.toString()}, generateOutline:()=>new Promise(()=>{})});
    api.create('alice', process.argv[4]).then(study=>console.log(study.id));
  `, studiesModule, storeModule, directory, pdfBase64], { encoding: 'utf8' }).trim();
  const store = createStudyStore(directory);
  let calls = 0;
  let finish;
  const api = createStagedStudies({
    store, extract, generateOutline: async () => outline,
    generateLesson: async () => { calls++; return new Promise(resolve => { finish = resolve; }); }
  });
  assert.equal((await api.get('alice', id)).status, 'interrupted');
  assert.deepEqual(await api.list('bob'), []);
  for (const operation of [
    () => api.get('bob', id), () => api.lesson('bob', id, 0, 0), () => api.delete('bob', id)
  ]) await assert.rejects(operation, { status: 404 });
  await api.retry('alice', id);
  const ready = await waitFor(() => api.get('alice', id), record => record.status === 'ready');
  assert.equal(ready.coverage.status, 'structural-check-passed');
  assert.equal(ready.pages, undefined);
  await Promise.all([api.lesson('alice', id, 0, 0), api.lesson('alice', id, 0, 0)]);
  assert.equal(calls, 1);
  await assert.rejects(api.delete('alice', id), { status: 409 });
  finish({ concepts: [{ title: 'Selection' }] });
  await waitFor(() => api.get('alice', id), record => record.topics['0:0'].status === 'ready');
  const fresh = createStagedStudies({ store: createStudyStore(directory) });
  assert.equal((await fresh.lesson('alice', id, 0, 0)).topics['0:0'].lesson.concepts[0].title, 'Selection');
  await fresh.delete('alice', id);
  await assert.rejects(fresh.get('alice', id), { status: 404 });
});

test('page limit and source review reject provider work', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'xc-staged-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createStudyStore(directory);
  const oversized = createStagedStudies({ store, extract: async () => ({ numPages: 101 }) });
  await assert.rejects(oversized.create('alice', pdfBase64), { status: 422 });
  const wrong = structuredClone(outline);
  wrong.units[0].topics[0].sourcePage = 'Page 4';
  const api = createStagedStudies({ store, extract, generateOutline: async () => wrong });
  const { id } = await api.create('alice', pdfBase64);
  const ready = await waitFor(() => api.get('alice', id), record => record.status === 'ready');
  assert.equal(ready.coverage.status, 'needs-source-review');
  await assert.rejects(api.lesson('alice', id, 0, 0), { status: 422 });
});

test('interrupted topic can recover and provider failures keep the existing syllabus', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'xc-staged-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createStudyStore(directory);
  const first = createStagedStudies({ store, extract, generateOutline: async () => outline });
  const { id } = await first.create('alice', pdfBase64);
  await waitFor(() => first.get('alice', id), record => record.status === 'ready');

  const storeModule = require.resolve('../lib/staged-study-store');
  const studiesModule = require.resolve('../lib/staged-studies');
  execFileSync(process.execPath, ['-e', `
    const {createStagedStudies}=require(process.argv[1]);
    const {createStudyStore}=require(process.argv[2]);
    const api=createStagedStudies({store:createStudyStore(process.argv[3]),
      generateLesson:()=>new Promise(()=>{})});
    api.lesson('alice', process.argv[4], 0, 0).catch(error=>{console.error(error);process.exitCode=1});
  `, studiesModule, storeModule, directory, id]);

  let calls = 0;
  const second = createStagedStudies({
    store, generateLesson: async () => {
      if (++calls === 1) throw Object.assign(new Error('Provider rate limit'), { status: 429 });
      return { concepts: [{ title: 'Selection' }] };
    }
  });
  assert.equal((await second.get('alice', id)).topics['0:0'].status, 'interrupted');
  await second.lesson('alice', id, 0, 0);
  const failed = await waitFor(() => second.get('alice', id), record => record.topics['0:0'].status === 'failed');
  assert.equal(failed.topics['0:0'].error, 'Provider rate limit');
  assert.equal(failed.syllabus.title, outline.title);
  await second.lesson('alice', id, 0, 0);
  await waitFor(() => second.get('alice', id), record => record.topics['0:0'].status === 'ready');
  await second.lesson('alice', id, 0, 0);
  assert.equal(calls, 2);
});

test('bounded batches preserve 9, 15 and 25 concepts and resume from the last successful checkpoint', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'xc-staged-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const count of [9, 15, 25]) {
    const store = createStudyStore(directory);
    const input = structuredClone(outline);
    const titles = Array.from({length:count}, (_,i) => 'Concept '+(i+1));
    input.units[0].topics[0].conceptTitles = titles;
    let fail = true;
    const calls = [];
    const api = createStagedStudies({store, extract, generateOutline:async()=>input,
      async generateLesson({topic}) {
        calls.push(topic.conceptTitles);
        if (calls.length===2 && fail) { fail=false; throw Object.assign(new Error('Test provider failure'),{status:503}); }
        return {concepts:topic.conceptTitles.map(title=>({title,sourcePage:'Page 1'})),
          questions:topic.conceptTitles.map((_,conceptIndex)=>({conceptIndex})),
          flashcards:topic.conceptTitles.map((_,conceptIndex)=>({conceptIndex})),formulas:[]};
      }
    });
    const {id}=await api.create('alice',pdfBase64);
    await waitFor(()=>api.get('alice',id), record=>record.status==='ready');
    await api.lesson('alice',id,0,0);
    const failed=await waitFor(()=>api.get('alice',id), record=>record.topics['0:0']?.status==='failed');
    assert.equal(failed.topics['0:0'].batches, undefined);
    await api.lesson('alice',id,0,0);
    const ready=await waitFor(()=>api.get('alice',id), record=>record.topics['0:0']?.status==='ready');
    assert.deepEqual(ready.topics['0:0'].lesson.concepts.map(c=>c.title),titles);
    assert.deepEqual(ready.topics['0:0'].lesson.questions.map(q=>q.conceptIndex),titles.map((_,i)=>i));
    assert.deepEqual(calls[1],calls[2]);
    assert.equal(calls.filter(batch=>batch.includes(titles[0])).length,1);
    assert.ok(calls.every(batch=>batch.length<=4));
  }
});

test('26 valid topics remain available after generating the first 24', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'xc-staged-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input=structuredClone(outline);
  input.units[0].topics=Array.from({length:26},(_,i)=>({
    ...input.units[0].topics[0],title:'Lecture '+(i+1)
  }));
  const api=createStagedStudies({store:createStudyStore(directory),generateOutline:async()=>input,
    extract:async()=>({numPages:1,pages:[{text:input.units[0].topics.map(topic=>topic.title).join('\n')}]}),
    generateLesson:async({topic})=>({concepts:topic.conceptTitles.map(title=>({title}))})
  });
  const {id}=await api.create('alice',pdfBase64);
  await waitFor(()=>api.get('alice',id), record=>record.status==='ready');
  for(let i=0;i<26;i++){
    await api.lesson('alice',id,0,i);
    await waitFor(()=>api.get('alice',id),record=>record.topics['0:'+i].status==='ready');
  }
  assert.equal(Object.keys((await api.get('alice',id)).topics).length,26);
});

test('outline contexts keep all 100 page texts including headings late on long pages', () => {
  const {outlineContexts}=require('../lib/staged-syllabus');
  const pages=Array.from({length:100},(_,i)=>({number:i+1,
    text:'Opening sentence.\n'+'middle paragraph\n'.repeat(i===49?4000:30)+
      'Chapter '+(i+1)+': Final heading on physical page '+(i+1)}));
  const contexts=outlineContexts(pages);
  const all=contexts.join('\n\n');
  assert.ok(contexts.length>1);
  assert.ok(contexts.every(context=>context.length<=48000));
  for(const page of pages){
    assert.ok(all.includes('[PDF PAGE '+page.number+']'));
    assert.ok(all.includes('Final heading on physical page '+page.number));
  }
  assert.equal((all.match(/middle paragraph/g)||[]).length,99*30+4000);
});

test('lesson context finds a later concept without exceeding its input budget', () => {
  const {lessonSourceContext}=require('../lib/staged-lesson-batches');
  const pages=Array.from({length:10},(_,i)=>({number:11+i,text:'Other data. '.repeat(300)}));
  pages[9].text+=' A composite primary key identifies records by multiple attributes.';
  const selected=lessonSourceContext(pages,['Composite primary key'],2500);
  assert.ok(selected.length<=2500);
  assert.match(selected,/\[PDF PAGE 20\]/);
  assert.match(selected,/composite primary key/);
});

test('saved-study capacity is independent, explicit, and never evicts existing studies', async t => {
  const directory=await mkdtemp(path.join(tmpdir(),'xc-library-cap-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const store=createStudyStore(directory);
  const api=createStagedStudies({store,extract,generateOutline:async()=>outline,savedStudyLimit:2});
  const ids=[];
  for(let i=0;i<2;i++){
    const {id}=await api.create('alice',pdfBase64);
    ids.push(id);
    await waitFor(()=>api.get('alice',id),record=>record.status==='ready');
  }
  await assert.rejects(api.create('alice',pdfBase64),{status:409,code:'STAGED_LIBRARY_FULL'});
  assert.deepEqual((await api.list('alice')).map(item=>item.id).sort(),ids.sort());
  const bob=await api.create('bob',pdfBase64);
  assert.equal(bob.status,'generating');
  await waitFor(()=>api.get('bob',bob.id),record=>record.status==='ready');
  await api.delete('alice',ids[0]);
  const {id}=await api.create('alice',pdfBase64);
  await waitFor(()=>api.get('alice',id),record=>record.status==='ready');
  assert.ok((await api.list('alice')).some(item=>item.id===ids[1]));
});

test('staged AURA reserves once, releases failures, and reuses a successful answer', async t=>{
  const {randomUUID}=require('node:crypto');
  const directory=await mkdtemp(path.join(tmpdir(),'xc-aura-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const store=createStudyStore(directory);
  const writes=[];
  const put=store.put;
  store.put=async(record,usage)=>{writes.push(usage);return put(record);};
  let calls=0;
  const api=createStagedStudies({store,extract,generateOutline:async()=>outline,
    generateLesson:async({topic})=>({concepts:topic.conceptTitles.map(title=>({title,summary:'Keys in relations'}))}),
    generateAura:async(question,context)=>{
      assert.ok(context.some(concept=>concept.title==='Selection'));
      if(++calls===1) throw Object.assign(new Error('Mock unavailable'),{status:503});
      return {answer:'Selection filters rows.'};
    }});
  const {id}=await api.create('alice',pdfBase64);
  await waitFor(()=>api.get('alice',id),r=>r.status==='ready');
  await api.lesson('alice',id,0,0);
  await waitFor(()=>api.get('alice',id),r=>r.topics['0:0']?.status==='ready');
  const request=randomUUID();
  const ask=()=>api.askAura('alice',id,request,'How does selection work?');
  await ask();
  await waitFor(()=>api.auraResult('alice',id,request),r=>r.status==='failed');
  await ask();
  const ready=await waitFor(()=>api.auraResult('alice',id,request),r=>r.status==='ready');
  assert.deepEqual(await ask(),ready);
  await assert.rejects(api.auraResult('bob',id,request),{status:404});
  assert.equal(calls,2);
  assert.deepEqual(writes.filter(write=>write?.kind==='aura').map(write=>write.action),
    ['reserve','release','reserve','complete']);
});
