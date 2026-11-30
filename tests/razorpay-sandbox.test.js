'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHmac}=require('node:crypto');
const {verifySandboxEvent,sandboxPlan}=require('../lib/razorpay-sandbox');
test('Razorpay sandbox adapter authenticates exact bytes and rejects live keys and uncaptured payments',()=>{
  const secret='sandbox-fixture-secret';
  const config={keyId:'rzp_test_fixture',secret};
  const body={event:'subscription.charged',created_at:1700000000,payload:{
    subscription:{entity:{id:'sub_fixture',plan_id:'plan_fixture',current_start:1700000000,current_end:1701000000}},
    payment:{entity:{id:'pay_fixture',amount:19900,currency:'INR',status:'captured'}}
  }};
  const raw=Buffer.from(JSON.stringify(body));
  const sign=bytes=>createHmac('sha256',secret).update(bytes).digest('hex');
  assert.equal(verifySandboxEvent(raw,sign(raw),'event1',config).amountPaise,sandboxPlan('pro').pricePaise);
  assert.equal(verifySandboxEvent(raw,'0'.repeat(64),'event1',config),null);
  assert.equal(verifySandboxEvent(Buffer.concat([raw,Buffer.from(' ')]),sign(raw),'event1',config),null);
  assert.equal(verifySandboxEvent(raw,sign(raw),'event1',{...config,keyId:'rzp_live_fixture'}),null);
  body.payload.payment.entity.status='authorized';
  const unpaid=Buffer.from(JSON.stringify(body));
  assert.equal(verifySandboxEvent(unpaid,sign(unpaid),'event2',config),null);
});

test('sandbox checkout binds catalog prices and prevents duplicate creation and cross-account cancellation',async()=>{
  const {createSandboxBilling}=require('../lib/razorpay-sandbox-checkout');
  let created=0,cancelled=0,claim;
  const store={
    async sandboxCheckout(owner,plan){return claim?{...claim,claimed:false}:{claimed:true,id:'checkout1'};},
    async dispatchSandboxCheckout(){},
    async bindSandboxCheckout(owner,id,subscription,link){claim={owner,id,subscription,link,plan:'pro'};},
    async ownsSandboxSubscription(owner,id){return claim?.owner===owner&&claim.subscription===id;}
  };
  const fetcher=async(url,options)=>{
    if(url.endsWith('/plans/plan_sandbox'))return Response.json({id:'plan_sandbox',period:'monthly',interval:1,item:{currency:'INR',amount:19900}});
    if(url.endsWith('/subscriptions/sub_sandbox'))return Response.json({id:'sub_sandbox',status:'active'});
    const body=JSON.parse(options.body);
    if(url.endsWith('/cancel')){
      cancelled++;
      assert.equal(body.cancel_at_cycle_end,true);
      return Response.json({id:'sub_sandbox'});
    }
    created++;
    assert.deepEqual(body.notes,{xc_checkout:'checkout1'});
    return Response.json({id:'sub_sandbox',plan_id:'plan_sandbox',short_url:'https://rzp.io/i/fixture'});
  };
  const config={secret:'fixture',store,fetcher,providerPlans:{pro:'plan_sandbox',plus:'plan_sandbox'}};
  assert.equal(createSandboxBilling({...config,keyId:'rzp_live_fixture'}),null);
  const billing=createSandboxBilling({...config,keyId:'rzp_test_fixture'});
  await assert.rejects(billing.checkout('alice','plus'),{status:409});
  assert.equal((await billing.checkout('alice','pro')).reused,false);
  assert.equal((await billing.checkout('alice','pro')).reused,true);
  assert.equal(created,1);
  await assert.rejects(billing.cancel('bob','sub_sandbox'),{status:404});
  assert.equal((await billing.cancel('alice','sub_sandbox')).requested,true);
  assert.equal(cancelled,1);
  await assert.rejects(billing.reconcile('bob','sub_sandbox'),{status:404});
  assert.deepEqual(await billing.reconcile('alice','sub_sandbox'),{providerStatus:'active'});
});

test('test checkout releases a definitive rejection and reconciles an ambiguous dispatch by provider note',async()=>{
  const {createSandboxBilling}=require('../lib/razorpay-sandbox-checkout');
  let state, creates=0, release=0, reconciled=false, cancellation;
  const store={
    async sandboxCheckout(owner,plan){
      if(state) return {...state,claimed:false};
      state={id:'attempt-fixture',owner,plan,state:'reserved',provider_plan:'plan_sandbox'};
      return {...state,claimed:true};
    },
    async dispatchSandboxCheckout(){state.state='dispatching';},
    async failSandboxCheckout(){release++;state=null;},
    async sandboxAttempt(owner,id){return state?.owner===owner&&state.id===id?state:null;},
    async bindSandboxCheckout(owner,id,subscription,link){Object.assign(state,{state:'bound',subscription,link});},
    async ownsSandboxSubscription(owner,id){return state?.owner===owner&&state.subscription===id;},
    async observeSandboxTerminal(owner,id,status){cancellation=status;}
  };
  const fetcher=async(url,request)=>{
    if(url.endsWith('/plans/plan_sandbox'))return Response.json({id:'plan_sandbox',period:'monthly',interval:1,item:{currency:'INR',amount:19900}});
    if(url.endsWith('/cancel')){
      assert.equal(JSON.parse(request.body).cancel_at_cycle_end,false);
      return Response.json({id:'sub_found',status:'cancelled'});
    }
    if(url.endsWith('/subscriptions/sub_found'))return Response.json({id:'sub_found',plan_id:'plan_sandbox',
      status:'created',paid_count:0,short_url:'https://rzp.io/i/fixture',
      notes:{xc_checkout:reconciled?'attempt-fixture':'unrelated'}});
    if(++creates===1) return Response.json({error:{code:'BAD_REQUEST_ERROR'}},{status:400});
    throw Error('Simulated timeout after remote creation');
  };
  const billing=createSandboxBilling({secret:'fixture',store,fetcher,keyId:'rzp_test_fixture',providerPlans:{pro:'plan_sandbox'}});
  await assert.rejects(billing.checkout('alice','pro'),{status:502});
  assert.equal(release,1);
  await assert.rejects(billing.checkout('alice','pro'),{status:503});
  await assert.rejects(billing.checkout('alice','pro'),{status:409});
  await assert.rejects(billing.recover('alice','attempt-fixture','sub_found'),{status:404});
  reconciled=true;
  await assert.rejects(billing.recover('bob','attempt-fixture','sub_found'),{status:404});
  assert.deepEqual(await billing.recover('alice','attempt-fixture','sub_found'),{providerStatus:'created'});
  assert.equal((await billing.checkout('alice','pro')).reused,true);
  assert.equal((await billing.cancel('alice','sub_found')).requested,true);
  assert.equal(cancellation,'cancelled');
  assert.equal(creates,2);
});
