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
  '20261130020000_staged_library_limit.sql',
  '20261130030000_staged_referrals.sql',
  '20261130040000_sandbox_subscriptions.sql',
  '20261130050000_sandbox_checkouts.sql',
  '20261130060000_sandbox_paid_cycles.sql',
  '20261130070000_sandbox_checkout_lifecycle.sql'
];

test('actual PostgreSQL enforces staged quota, revisions, roles and two-month retention', { skip: !pglite }, async () => {
  const { PGlite } = require(pglite);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xc-pg-'));
  const alice = 'verified_' + 'a'.repeat(64);
  const bob = 'verified_' + 'b'.repeat(64);
  let db = new PGlite(dir);
  const commit = async ({ owner = alice, id, revision = null, action = 'reserve', kind = 'pdfs',
    operation = kind === 'pdfs' ? 'outline' : '0:0', cap = 50, expires = Date.now()+300000, paidLimits }) =>
    (await db.query(
      'select public.xc_commit_staged_usage($1,$2,$3,$4,$5,$6,$7,$8,$9) as receipt',
      [owner,id,revision,{owner,id,version:1,_libraryLimit:cap,_sandboxLimits:paidLimits},id+':'+operation,kind,action,
        kind==='pdfs'?5:10,new Date(expires).toISOString()]
    )).rows[0].receipt[0].revision;
  const reserve = (id, options = {}) => commit({ id, ...options });
  const finish = (id, revision = 1, options = {}) => commit({ id, revision, action:'complete', ...options });
  const scalar = async (sql, params=[]) => Object.values((await db.query(sql,params)).rows[0])[0];
  try {
    await db.exec('create role anon; create role authenticated; create role service_role bypassrls;');
    for (const migration of migrations.slice(0,-1)) await db.exec(await readFile(path.join(migrationDir,migration),'utf8'));
    const legacy='verified_'+'7'.repeat(64);
    const legacyClaim=(await scalar('select public.xc_claim_sandbox_checkout($1,$2,$3,$4)',
      [legacy,'pro','plan_fixture',19900]))[0];
    await db.query('select public.xc_bind_sandbox_checkout($1,$2,$3,$4)',
      [legacy,legacyClaim.id,'sub_legacy','https://rzp.io/i/legacy']);
    await db.query(`insert into public.xc_sandbox_subscription_events(event_id,digest,subscription_id)
      values('legacy-event','legacy-digest','sub_legacy')`);
    await db.exec(await readFile(path.join(migrationDir,migrations.at(-1)),'utf8'));
    assert.equal(await scalar('select state from public.xc_sandbox_checkouts where id=$1',[legacyClaim.id]),'bound');
    assert.equal(await scalar("select digest from public.xc_sandbox_subscription_events where event_id='legacy-event'"),'legacy-digest');
    assert.equal(await scalar("select has_table_privilege('service_role','public.xc_sandbox_checkouts','delete')"),false);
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
    const profile=async owner=>(await scalar('select public.xc_referral_profile($1)',[owner]))[0];
    const award=async (code, claimant, digest)=>
      (await scalar('select public.xc_award_referral($1,$2,$3)',[code,claimant,digest]))[0].awarded;
    const invite=(await profile(alice)).code;
    assert.equal((await profile(alice)).code,invite);
    assert.equal(await award(invite,alice,'1'.repeat(64)),false);
    const claimants=['d','e','f','0'].map(c=>'verified_'+c.repeat(64));
    assert.equal(await award(invite,claimants[0],'1'.repeat(64)),true);
    assert.equal(await award(invite,claimants[0],'2'.repeat(64)),false);
    assert.equal(await award(invite,claimants[1],'1'.repeat(64)),false);
    assert.equal(await award(invite,claimants[1],'2'.repeat(64)),true);
    assert.equal(await award(invite,claimants[2],'3'.repeat(64)),true);
    assert.equal(await award(invite,claimants[3],'4'.repeat(64)),false);
    await db.query("update public.xc_referral_awards set expires_at=now()-interval '1 hour' where claimant=$1",[claimants[0]]);
    const referralPdf=randomUUID();
    await reserve(referralPdf);
    await commit({id:referralPdf,revision:1,action:'release'});
    await reserve(referralPdf,{revision:2});
    await finish(referralPdf,3);
    assert.deepEqual((await profile(alice)).credits.map(x=>x.state).sort(),['available','expired','used']);
    const overdue=randomUUID();
    await reserve(overdue,{expires:Date.now()-1000});
    await assert.rejects(finish(overdue),{code:'PT409'});
    const retry=randomUUID();
    await reserve(retry);
    await finish(retry);
    await assert.rejects(reserve(randomUUID()),{code:'PT429'});
    await db.exec('reset role; set role authenticated;');
    await assert.rejects(db.query('select * from public.xc_referral_awards'),{code:'42501'});
    await assert.rejects(profile(alice),{code:'42501'});
    await db.exec('reset role;');
    await db.exec('set role service_role;');
    await db.query(`insert into public.xc_sandbox_subscriptions(subscription_id,owner,plan,provider_plan,price_paise)
      values('sub_fixture',$1,'pro','plan_fixture',19900)`,[alice]);
    const now=Math.floor(Date.now()/1000);
    const event={eventId:'payment1',digest:'digest1',subscriptionId:'sub_fixture',providerPlan:'plan_fixture',
      status:'charged',occurredAt:now,paymentId:'pay_fixture',amountPaise:19900,start:now-5,end:now+1000};
    const apply=async data=>(await scalar('select public.xc_apply_sandbox_subscription_event($1)',[data]))[0].applied;
    assert.equal(await apply({...event,amountPaise:1}),false);
    assert.equal(await apply(event),true);
    assert.equal(await apply({...event,eventId:'replay',digest:'different'}),false);
    assert.equal(await apply({eventId:'cancel',digest:'digest2',subscriptionId:event.subscriptionId,
      providerPlan:event.providerPlan,status:'cancelled',occurredAt:now+1}),true);
    assert.equal(await apply({...event,eventId:'older',digest:'digest3',paymentId:'pay_older',end:now+5000}),false);
    assert.equal(await scalar("select status from public.xc_sandbox_subscriptions where subscription_id='sub_fixture'"),'cancelled');
    const checkout=async owner=>(await scalar('select public.xc_claim_sandbox_checkout($1,$2,$3,$4)',
      [owner,'pro','plan_fixture',19900]))[0];
    const claim=await checkout(bob);
    assert.equal(claim.claimed,true);
    assert.equal((await checkout(bob)).claimed,false);
    await db.query('select public.xc_dispatch_sandbox_checkout($1,$2)',[bob,claim.id]);
    await assert.rejects(db.query('select public.xc_bind_sandbox_checkout($1,$2,$3,$4)',
      [alice,claim.id,'sub_other','https://rzp.io/fixture']),{code:'PT409'});
    await db.query('select public.xc_bind_sandbox_checkout($1,$2,$3,$4)',
      [bob,claim.id,'sub_other','https://rzp.io/fixture']);
    assert.equal((await checkout(bob)).link,'https://rzp.io/fixture');
    const paidLimits={pro:{pdfs:15,lessons:50,aura:100}};
    const beforePaid=randomUUID();
    await assert.rejects(reserve(beforePaid),{code:'PT429'});
    const paid=await reserve(beforePaid,{owner:bob,paidLimits});
    assert.equal(paid,1);
    assert.equal(await scalar('select billing_cycle from public.xc_staged_usage where owner=$1 and operation=$2',
      [bob,beforePaid+':outline']),null);
    for(let i=0;i<15;i++){
      const id=randomUUID();
      await reserve(id,{paidLimits}); await finish(id,1,{paidLimits});
    }
    await assert.rejects(reserve(randomUUID(),{paidLimits}),{code:'PT429'});
    assert.equal(await apply({...event,eventId:'renewed',digest:'digest4',paymentId:'pay_renewal',
      subscriptionId:'sub_fixture',occurredAt:now+2,start:now-1,end:now+2000}),true);
    await reserve(randomUUID(),{paidLimits});
    await db.query("update public.xc_sandbox_subscriptions set paid_until=now()-interval '1 second' where owner=$1",[alice]);
    await assert.rejects(reserve(randomUUID(),{paidLimits}),{code:'PT429'});
    const owner='verified_'+'9'.repeat(64);
    const startCheckout=async(plan='pro')=>(await scalar(
      'select public.xc_claim_sandbox_checkout($1,$2,$3,$4)',[owner,plan,'plan_fixture',19900]))[0];
    const dispatch=id=>db.query('select public.xc_dispatch_sandbox_checkout($1,$2)',[owner,id]);
    const bind=(id,subscription)=>db.query('select public.xc_bind_sandbox_checkout($1,$2,$3,$4)',
      [owner,id,subscription,'https://rzp.io/fixture']);
    const terminal=(id,status)=>db.query('select public.xc_observe_sandbox_terminal($1,$2,$3)',[owner,id,status]);
    const stale=await startCheckout();
    await db.query("update public.xc_sandbox_checkouts set created_at=now()-interval '11 minutes' where id=$1",[stale.id]);
    const failure=await startCheckout();
    assert.notEqual(stale.id,failure.id);
    await assert.rejects(dispatch(stale.id),{code:'PT409'});
    await dispatch(failure.id);
    await db.query('select public.xc_fail_sandbox_checkout($1,$2)',[owner,failure.id]);
    const firstPurchase=await startCheckout();
    await dispatch(firstPurchase.id);
    await db.query("update public.xc_sandbox_checkouts set created_at=now()-interval '2 hours' where id=$1",[firstPurchase.id]);
    assert.equal((await startCheckout()).id,firstPurchase.id); // Ambiguous dispatch cannot auto-expire.
    assert.equal((await apply({...event,subscriptionId:'sub_first',eventId:'early'})),false);
    await bind(firstPurchase.id,'sub_first');
    await bind(firstPurchase.id,'sub_first');
    assert.equal((await startCheckout()).link,'https://rzp.io/fixture');
    assert.equal((await startCheckout('plus')).claimed,false);
    const captured={...event,subscriptionId:'sub_first',eventId:'first',digest:'first',
      paymentId:'pay_first',start:now-1,end:now+1000};
    assert.equal(await apply(captured),true);
    assert.equal(await apply(captured),false);
    await terminal('sub_first','cancelled');
    assert.equal((await startCheckout()).claimed,false); // Wait out the paid period.
    await db.query("update public.xc_sandbox_subscriptions set paid_from=now()-interval '2 hours',paid_until=now()-interval '1 hour' where subscription_id='sub_first'");
    const same=await startCheckout();
    assert.notEqual(same.id,firstPurchase.id);
    assert.equal(same.plan,'pro');
    await dispatch(same.id);
    await bind(same.id,'sub_same');
    await terminal('sub_same','expired');
    const upgraded=await startCheckout('plus');
    assert.equal(upgraded.plan,'plus');
    await dispatch(upgraded.id);
    await bind(upgraded.id,'sub_upgrade');
    const upgradeCharge={...captured,subscriptionId:'sub_upgrade',eventId:'upgrade',digest:'upgrade',paymentId:'pay_upgrade'};
    assert.equal(await apply(upgradeCharge),true);
    const conflict={...upgradeCharge,subscriptionId:'sub_same',eventId:'overlap',digest:'overlap',paymentId:'pay_overlap'};
    assert.equal(await apply(conflict),false);
    assert.equal(await scalar("select outcome from public.xc_sandbox_subscription_events where event_id='overlap'"),'overlap');
    assert.equal(await scalar('select count(*)::int from public.xc_sandbox_subscriptions where owner=$1 and paid_until>now()',[owner]),1);
    await terminal('sub_upgrade','completed');
    await db.query("update public.xc_sandbox_subscriptions set paid_from=now()-interval '2 hours',paid_until=now()-interval '1 hour' where subscription_id='sub_upgrade'");
    assert.equal((await startCheckout('pro')).claimed,true); // Downgrade for the next purchase.
    assert.equal(await scalar('select count(*)::int from public.xc_sandbox_checkouts where owner=$1',[owner]),6);
    await db.close();
    db = new PGlite(dir);
    assert.equal(await readCached(),4);
    assert.equal(await scalar("select count(*)::int from public.xc_staged_usage where owner=$1 and kind='pdfs' and state='completed'",[alice]),27);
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
    const invite=(await first.query('select public.xc_referral_profile($1) as profile',[owner])).rows[0].profile[0].code;
    const claimant='verified_'+'d'.repeat(64);
    const award=(client)=>client.query('select public.xc_award_referral($1,$2,$3) as outcome',
      [invite,claimant,'a'.repeat(64)]);
    const awards=await Promise.all([award(first),award(second)]);
    assert.equal(awards.filter(result=>result.rows[0].outcome[0].awarded).length,1);
    const checkout=client=>client.query("select public.xc_claim_sandbox_checkout($1,'pro','plan_fixture',19900) as result",[owner]);
    const attempts=await Promise.all([checkout(first),checkout(second)]);
    const results=attempts.map(result=>result.rows[0].result[0]);
    assert.equal(results.filter(result=>result.claimed).length,1);
    assert.equal(results[0].id,results[1].id);
  }finally{
    if(first) await first.query('rollback').catch(()=>{});
    if(candidate) await candidate.catch(()=>{});
    await first?.end().catch(()=>{});
    await second?.end().catch(()=>{});
    await server.stop().catch(()=>{});
    await rm(directory,{recursive:true,force:true});
  }
});
