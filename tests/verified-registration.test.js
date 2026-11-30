'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {handleVerifiedAuth,registrationMode,canRegister}=require('../lib/verified-auth');

test('OTP creation is authorized by registration mode, independent of referrals',async t=>{
  const config={
    NODE_ENV:'test',XAMCODE_VERIFIED_AUTH_URL:'https://identity.example.test',
    XAMCODE_VERIFIED_AUTH_ORIGIN:'https://study.example.test',XAMCODE_VERIFIED_AUTH_KEY:'fixture',
    XAMCODE_REGISTRATION_MODE:'invite-only',XAMCODE_BETA_REGISTRATION_EMAILS:' allowed@example.test '
  };
  const previous=Object.fromEntries(Object.keys(config).map(key=>[key,process.env[key]]));
  t.after(()=>{for(const [key,value] of Object.entries(previous))if(value===undefined)delete process.env[key];else process.env[key]=value;});
  Object.assign(process.env,config);
  assert.equal(registrationMode({NODE_ENV:'production',XAMCODE_REGISTRATION_MODE:'open'}),'invite-only');
  assert.equal(canRegister('allowed@example.test',config),true);
  let providerCalls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    providerCalls.push(JSON.parse(options.body));
    return new Response('{}',{status:url.endsWith('/verify')?401:200});
  });
  const referral={signupOptions:async(provider,email,code)=>code==='valid'?{data:{xc_invite:'signed'}}:{}};
  const send=async (email,referralCode,path='send')=>handleVerifiedAuth({
    method:'POST',headers:{origin:config.XAMCODE_VERIFIED_AUTH_ORIGIN,'content-type':'application/json'}
  },{setHeader(){}},'/api/auth/verified/'+path,async()=>({email,referralCode,code:'123456'}),(status,body)=>({status,...body}),referral);
  assert.equal((await send('other@example.test','valid')).status,200);
  assert.deepEqual(providerCalls.at(-1),{email:'other@example.test',create_user:false});
  assert.equal((await send('allowed@example.test','valid')).status,200);
  assert.deepEqual(providerCalls.at(-1),{email:'allowed@example.test',create_user:true,data:{xc_invite:'signed'}});
  process.env.XAMCODE_REGISTRATION_MODE='open';
  for(const [email,code] of [['new@example.test',null],['referred@example.test','valid'],['invalid@example.test','bad']]){
    assert.equal((await send(email,code)).status,200);
    assert.equal(providerCalls.at(-1).create_user,true);
    assert.equal(Boolean(providerCalls.at(-1).data),code==='valid');
  }
  await send('new@example.test'); await send('new@example.test');
  const calls=providerCalls.length;
  assert.equal((await send('new@example.test')).status,429);
  assert.equal(providerCalls.length,calls);
  for(let i=0;i<8;i++) assert.equal((await send('guess@example.test',null,'verify')).status,401);
  assert.equal((await send('guess@example.test',null,'verify')).status,429);
});
