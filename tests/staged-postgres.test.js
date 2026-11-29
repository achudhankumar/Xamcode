'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFile, mkdtemp, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const pglite = process.env.XAMCODE_PGLITE_MODULE;
const migrationDir = path.join(__dirname, '../supabase/migrations');
const migrations = [
  '20261130000000_staged_studies.sql',
  '20261130010000_staged_usage.sql',
  '20261130020000_staged_library_limit.sql'
];

test('actual PostgreSQL enforces staged quota, revisions, roles and two-month retention', { skip: !pglite }, async () => {
  const { PGlite } = require(pglite);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xc-pg-'));
  const alice = 'verified_' + 'a'.repeat(64);
  const bob = 'verified_' + 'b'.repeat(64);
  let db = new PGlite(dir);
  const commit = async ({ owner = alice, id, revision = null, action = 'reserve', kind = 'pdfs',
    operation = kind === 'pdfs' ? 'outline' : '0:0', cap = 50, expires = Date.now()+300000 }) =>
    (await db.query(
      'select public.xc_commit_staged_usage($1,$2,$3,$4,$5,$6,$7,$8,$9) as receipt',
      [owner,id,revision,{owner,id,version:1,_libraryLimit:cap},id+':'+operation,kind,action,
        kind==='pdfs'?5:10,new Date(expires).toISOString()]
    )).rows[0].receipt[0].revision;
  const reserve = (id, options = {}) => commit({ id, ...options });
  const finish = (id, revision = 1, options = {}) => commit({ id, revision, action:'complete', ...options });
  const scalar = async (sql, params=[]) => Object.values((await db.query(sql,params)).rows[0])[0];
  try {
    await db.exec('create role anon; create role authenticated; create role service_role bypassrls;');
    for (const migration of migrations) await db.exec(await readFile(path.join(migrationDir,migration),'utf8'));
    assert.equal(await scalar("select count(*)::int from pg_class where relname in ('xc_staged_studies','xc_staged_usage') and relrowsecurity"),2);
    const denied = {code:'42501'};
    for (const role of ['anon','authenticated']){
      await db.exec('set role '+role);
      await assert.rejects(db.query('select * from public.xc_staged_studies'),denied);
      await assert.rejects(db.query('select * from public.xc_staged_usage'),denied);
      await assert.rejects(reserve(randomUUID()),denied);
      await db.exec('reset role');
    }
    await db.exec("set time zone 'Pacific/Kiritimati'; set role service_role;");
    const first = Array.from({length:5},randomUUID);
    for (const id of first.slice(0,4)) { await reserve(id); await finish(id); }
    const failed=first[4];
    await reserve(failed);
    const rejected=randomUUID();
    await assert.rejects(reserve(rejected),{code:'PT429'});
    assert.equal(await scalar('select count(*)::int from public.xc_staged_studies where id=$1',[rejected]),0);
    await commit({id:failed,revision:1,action:'release'});
    const expired=randomUUID();
    await reserve(expired,{expires:Date.now()-1000});
    const final=randomUUID();
    await reserve(final);
    await assert.rejects(reserve(expired,{revision:1}),{code:'PT429'});
    assert.equal(await scalar('select revision from public.xc_staged_studies where id=$1',[expired]),1);
    await assert.rejects(finish(final,9),{code:'PT409'});
    await finish(final);
    await assert.rejects(finish(final,2),{code:'PT409'});
    assert.equal(await scalar('select revision from public.xc_staged_studies where id=$1',[final]),2);
    await assert.rejects(reserve(randomUUID()),{code:'PT429'});
    assert.equal(await scalar("select count(*)::int from public.xc_staged_usage where owner=$1 and kind='pdfs' and state='completed'",[alice]),5);

    await assert.rejects(reserve(final,{owner:bob,revision:2}),{code:'PT409'});
    const bobId=randomUUID();
    await reserve(bobId,{owner:bob});
    await finish(bobId,1,{owner:bob});
    await commit({id:final,revision:2,kind:'lessons'});
    await finish(final,3,{kind:'lessons'});
    const readCached=()=>scalar('select revision from public.xc_staged_studies where owner=$1 and id=$2',[alice,final]);
    assert.equal(await readCached(),4);
    assert.equal(await readCached(),4);
    assert.equal(await scalar("select count(*)::int from public.xc_staged_usage where owner=$1 and kind='lessons' and state='completed'",[alice]),1);

    // Age the existing ledger to the previous UTC bucket without changing the
    // database clock or deleting any of the five successful studies.
    await db.query("update public.xc_staged_usage set period_start=(date_trunc('month', now() at time zone 'UTC') - interval '1 month')::date where owner=$1",[alice]);
    const second=Array.from({length:5},randomUUID);
    for(const id of second){await reserve(id);await finish(id);}
    await assert.rejects(reserve(randomUUID()),{code:'PT429'});
    assert.equal(await scalar("select count(*)::int from public.xc_staged_usage where owner=$1 and kind='pdfs' and state='completed'",[alice]),10);
    assert.equal(await scalar('select count(*)::int from public.xc_staged_studies where owner=$1 and id=any($2::uuid[])',[alice,[...first.slice(0,4),final,...second]]),10);
    await assert.rejects(reserve(randomUUID(),{cap:10}),{code:'PT409',message:'STAGED_LIBRARY_FULL'});
    await db.query('delete from public.xc_staged_studies where owner=$1 and id=$2',[alice,second[0]]);
    await assert.rejects(reserve(randomUUID()),{code:'PT429'});
    await db.close();
    db = new PGlite(dir);
    assert.equal(await readCached(),4);
    assert.equal(await scalar("select count(*)::int from public.xc_staged_usage where owner=$1 and kind='pdfs' and state='completed'",[alice]),10);
  } finally {
    await db.close();
    await rm(dir,{recursive:true,force:true});
  }
});

test('two native PostgreSQL sessions race for one remaining PDF credit', {
  skip: !process.env.XAMCODE_NATIVE_PG_MODULE, timeout: 45000
}, async () => {
  const net = require('node:net');
  const EmbeddedPostgres = (await import(require('node:url').pathToFileURL(
    require.resolve(process.env.XAMCODE_NATIVE_PG_MODULE)).href)).default;
  const socket=net.createServer();
  await new Promise(resolve=>socket.listen(0,'127.0.0.1',resolve));
  const port=socket.address().port;
  await new Promise(resolve=>socket.close(resolve));
  const directory=await mkdtemp(path.join(os.tmpdir(),'xc-native-pg-'));
  const server=new EmbeddedPostgres({
    databaseDir:path.join(directory,'pgdata'),port,user:'postgres',password:randomUUID(),
    persistent:true,postgresFlags:['-h','127.0.0.1'],onLog:()=>{},onError:()=>{}
  });
  let first,second,candidate;
  try{
    await server.initialise();
    await server.start();
    first=server.getPgClient(); second=server.getPgClient();
    await Promise.all([first.connect(),second.connect()]);
    await first.query('create role anon; create role authenticated; create role service_role bypassrls;');
    for(const migration of migrations) await first.query(await readFile(path.join(migrationDir,migration),'utf8'));
    const owner='verified_'+'c'.repeat(64);
    const params=(id, revision, action)=>[owner,id,revision,{owner,id,version:1},id+':outline',
      'pdfs',action,5,new Date(Date.now()+300000).toISOString()];
    const call=(client,id,revision=null,action='reserve')=>client.query(
      'select public.xc_commit_staged_usage($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      params(id,revision,action)
    );
    for(let i=0;i<4;i++){
      const id=randomUUID();
      await call(first,id);
      await call(first,id,1,'complete');
    }
    const winner=randomUUID(), loser=randomUUID();
    await first.query('begin');
    await call(first,winner);
    candidate=assert.rejects(call(second,loser),{code:'PT429'});
    // Wait until PostgreSQL itself reports the second backend blocked on the
    // owner lock, proving both reservations overlapped on separate sessions.
    let waiting=false;
    for(let i=0;i<100&&!waiting;i++){
      await first.query("select pg_stat_clear_snapshot();");
      const result=await first.query("select wait_event from pg_stat_activity where pid=$1",[second.processID]);
      waiting=result.rows[0]?.wait_event==='advisory';
      if(!waiting) await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.ok(waiting,'second connection must wait on the owner lock');
    await first.query('commit');
    await candidate;
    assert.equal((await first.query('select id from public.xc_staged_studies where id=$1',[loser])).rowCount,0);
  }finally{
    if(first) await first.query('rollback').catch(()=>{});
    if(candidate) await candidate.catch(()=>{});
    await first?.end().catch(()=>{});
    await second?.end().catch(()=>{});
    await server.stop().catch(()=>{});
    await rm(directory,{recursive:true,force:true});
  }
});
