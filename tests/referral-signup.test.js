'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {createReferralSignup}=require('../lib/referral-signup');

test('referral attribution requires a signed, fresh provider signup for the same email',async()=>{
  const code=randomUUID();
  const calls=[];
  const store={referralProfile(){},referralExists:async value=>value===code,
    awardReferral:async (...args)=>calls.push(args)};
  const signup=createReferralSignup(store,'x'.repeat(40));
  const provider='https://mock.example';
  const email='new@example.test';
  assert.deepEqual(await signup.signupOptions(provider,email,randomUUID()),{});
  const options=await signup.signupOptions(provider,email,code);
  assert.equal(options.create_user,undefined);
  assert.equal(calls.length,0);
  const user={email,created_at:new Date().toISOString(),user_metadata:options.data};
  await signup.verified(provider,{...user,email:'different@example.test'},'recipient');
  await signup.verified(provider,{...user,created_at:'2020-01-01'},'recipient');
  await signup.verified('https://wrong.example',user,'recipient');
  assert.equal(calls.length,0);
  await signup.verified(provider,user,'recipient');
  assert.equal(calls.length,1);
  assert.equal(calls[0][0],code);
  assert.match(calls[0][2],/^[a-f0-9]{64}$/);
});
