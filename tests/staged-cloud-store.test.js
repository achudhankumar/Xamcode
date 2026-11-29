'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createCloudStudyStore } = require('../lib/staged-cloud-store');
const { createStagedStudies } = require('../lib/staged-studies');

test('cloud adapter scopes revisions and prevents duplicate provider work across workers', async () => {
  const alice = 'verified_' + 'a'.repeat(64);
  const bob = 'verified_' + 'b'.repeat(64);
  const id = randomUUID();
  const rows = new Map();
  const config = {
    origin: 'https://project.example.test', key: 'sb_secret_fixture',
    async fetcher(input, options) {
      assert.equal(options.headers.apikey, 'sb_secret_fixture');
      assert.equal(options.headers.Authorization, undefined);
      assert.equal(options.redirect, 'error');
      const query = new URL(input).searchParams;
      const field = name => query.get(name)?.slice(3);
      const result = [];
      if (options.method === 'POST') {
        const row = JSON.parse(options.body);
        const key = JSON.stringify([row.owner, row.id]);
        if (rows.has(key)) return new Response('', { status: 409 });
        rows.set(key, row);
        return Response.json([{ revision: row.revision }]);
      }
      assert.ok(field('owner'));
      if (options.method !== 'GET') assert.ok(field('id') && field('revision'));
      for (const [key, row] of rows) {
        if (row.owner !== field('owner') || (field('id') && row.id !== field('id')) ||
            (field('revision') && row.revision !== Number(field('revision')))) continue;
        if (options.method === 'PATCH') {
          const updated = JSON.parse(options.body);
          rows.set(key, updated);
          result.push({ revision: updated.revision });
        } else if (options.method === 'DELETE') {
          rows.delete(key);
          result.push({ id: row.id });
        } else result.push(structuredClone(row));
      }
      return Response.json(result);
    }
  };
  const a = createCloudStudyStore(config);
  const b = createCloudStudyStore(config);
  const topic = { title: 'Keys', conceptTitles: ['Primary keys'], sourceRange: [1,1] };
  await a.put({ version:1, owner:alice, id, status:'ready', pages:[{text:'Primary keys'}],
    syllabus:{units:[{topics:[topic]}]}, topics:{} });
  assert.equal(await b.get(bob,id),null);
  const before = await b.get(alice,id);
  let calls=0;
  let finish;
  const generateLesson = async () => {
    calls++;
    return new Promise(resolve=>{finish=resolve;});
  };
  const main = createStagedStudies({ store:a, generateLesson });
  const other = createStagedStudies({ store:b, generateLesson });
  const results = await Promise.allSettled([main.lesson(alice,id,0,0),other.lesson(alice,id,0,0)]);
  assert.ok(results.some(result=>result.status==='fulfilled'));
  for (const result of results) if (result.status==='rejected') assert.equal(result.reason.status,409);
  assert.equal(calls,1);
  assert.equal((await other.get(alice,id)).topics['0:0'].status,'generating');
  await assert.rejects(other.delete(alice,id),{status:409});
  await assert.rejects(b.put(before),{status:409});
  finish({ concepts:[{ title:'Primary keys' }] });
  for (let i=0;i<50 && (await other.get(alice,id)).topics['0:0'].status==='generating';i++) {
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal((await other.lesson(alice,id,0,0)).topics['0:0'].status,'ready');
  assert.equal(calls,1);
  await other.delete(alice,id);
  await assert.rejects(a.put(before),{status:409});
  assert.equal(await a.get(alice,id),null);
});
