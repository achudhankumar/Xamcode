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
