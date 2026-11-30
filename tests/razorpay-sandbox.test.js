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
