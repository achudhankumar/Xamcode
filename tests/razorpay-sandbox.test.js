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
