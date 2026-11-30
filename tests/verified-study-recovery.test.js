'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, rm, writeFile, readFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { createHash, randomUUID } = require('node:crypto');
const { createStudyStore } = require('../lib/staged-study-store');

test('verified sessions rotate and recover private study progress across actual server restart', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'xc-verified-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const provider = 'https://identity.example.test';
  const aliceId = 'a12f1840-11f6-435f-b7e2-b396b051a888';
  const bobId = 'b12f1840-11f6-435f-b7e2-b396b051a888';
  const owner = 'verified_' + createHash('sha256').update(provider + '\n' + aliceId).digest('hex');
  const store = createStudyStore(directory);
  const id = randomUUID();
  const stored = {
    id, owner, version: 1, status: 'ready', pages: [{number:1,text:'Private source'}],
    syllabus: { title:'Private DBMS', units:[] },
    topics: {'0:0':{status:'ready',completionOrder:1,lesson:{
      concepts:[{title:'Selection'}],questions:[{options:['A','B']}]
    }}}
  };
  await store.put(stored);
  const callsFile=path.join(directory,'provider-calls');
  const mockFixture=path.join(__dirname,'fixtures','staged-gemini.cjs');
  let child;
  async function stop(){
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const previous = child;
    await new Promise(resolve => { previous.once('exit', resolve); previous.kill(); });
  }
  t.after(stop);
  async function start(){
    const script = `
      global.fetch=async (url, options)=>{
        const nvidia=String(url)==='https://integrate.api.nvidia.com/v1/chat/completions';
        if(nvidia||String(url).startsWith('https://generativelanguage.googleapis.com/')){
          const request=JSON.parse(options.body);
          if(nvidia&&options.headers.Authorization!=='Bearer mock-nvidia') throw Error('missing NVIDIA credentials');
          const prompt=nvidia?request.messages.at(-1).content:request.contents[0].parts[0].text;
          const {stage,data}=require(${JSON.stringify(mockFixture)})(prompt);
          require('node:fs').appendFileSync(${JSON.stringify(callsFile)},stage+'\\n');
          return Response.json(nvidia?{choices:[{message:{content:JSON.stringify(data)}}]}:{output_text:JSON.stringify(data)});
        }
        if(url!=='${provider}/auth/v1/verify') throw new Error('Network disabled');
        const {email,token}=JSON.parse(options.body);
        const id=email==='alice@example.test'?'${aliceId}':email==='bob@example.test'?'${bobId}':null;
        if(!id||token!=='123456') return new Response('{}',{status:401});
        return Response.json({access_token:'discard-me',user:{id,email,role:'authenticated',email_confirmed_at:'2026-01-01'}});
      };
      require('./server').server.listen(Number(process.env.PORT),'127.0.0.1');
    `;
    child=spawn(process.execPath,['-e',script],{
      cwd:path.join(__dirname,'..'),stdio:'ignore',
      env:{...process.env,PORT:String(port),HOST:'127.0.0.1',NODE_ENV:'test',
        XAMCODE_STAGED_STUDY_DIR:directory,XAMCODE_VERIFIED_AUTH_URL:provider,
        XAMCODE_VERIFIED_AUTH_ORIGIN:origin,XAMCODE_VERIFIED_AUTH_KEY:'mock-provider-key',GEMINI_API_KEY:'mock-gemini',
        XAMCODE_STAGED_AI_PROVIDER:process.env.XAMCODE_TEST_NVIDIA==='true'?'nvidia':'gemini',
        NVIDIA_API_KEY:'mock-nvidia',NVIDIA_MODEL:'mock-nim-model'}
    });
    for(let i=0;i<80;i++){
      if(child.exitCode!==null) assert.fail('Local server exited: '+child.exitCode);
      try{if((await fetch(origin+'/api/health')).ok) return;}catch{}
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.fail('Local server failed to start');
  }
  async function request(route, {method='GET',session,body,headers={}}={}){
    return fetch(origin+route,{method,headers:{
      'content-type':'application/json',origin,
      ...(session?{cookie:session.cookie,'x-csrf-token':session.csrf}:{}),...headers
    },body:body===undefined?undefined:JSON.stringify(body)});
  }
  async function signIn(email, headers) {
    const response=await request('/api/auth/verified/verify',{
      method:'POST',body:{email,code:'123456',userId:owner},headers
    });
    assert.equal(response.status,200);
    const data=await response.json();
    assert.equal(data.token,undefined);
    assert.equal(data.access_token,undefined);
    const cookie=response.headers.get('set-cookie');
    assert.match(cookie,/HttpOnly; SameSite=Strict/);
    return {cookie:cookie.split(';')[0],csrf:data.csrfToken,user:data.user};
  }
  const browserStudyId=randomUUID();
  if(process.env.XAMCODE_TEST_EDGE==='true'){
    await store.put({...stored,id:browserStudyId,topics:{},syllabus:{
      title:'Browser saved syllabus',subject:'Databases',summary:'Verification fixture',
      units:[{title:'Queries',overview:'Learn query structure',learningGoals:['Understand queries'],topics:[{
        title:'Selection',overview:'Filter rows',sourcePage:'Page 1',conceptTitles:['Predicate'],sourceRange:[1,1]
      }]}]
    }});
  }
  const route='/api/staged-studies/'+id;
  await start();
  assert.equal((await request(route)).status,401);
  assert.equal((await request('/api/auth/verified/verify',{method:'POST',
    body:{email:'alice@example.test',code:'000000'}})).status,401);
  assert.equal((await request('/api/auth/verified/verify',{method:'POST',headers:{origin:'https://elsewhere.example'},
    body:{email:'alice@example.test',code:'123456'}})).status,403);

  const fixed='xc_verified=xcv_'+ '1'.repeat(64);
  const alice=await signIn('alice@example.test',{cookie:fixed});
  assert.notEqual(alice.cookie,fixed);
  assert.equal(alice.user.id,owner);
  assert.equal((await request(route,{session:{cookie:fixed}})).status,401);
  assert.equal((await request(route+'/progress',{method:'PATCH',session:alice,headers:{'x-csrf-token':'incorrect'},
    body:{questionIndex:0,answerIndex:1}})).status,403);
  assert.equal((await request(route+'/progress',{method:'PATCH',session:alice,body:{questionIndex:0,answerIndex:1}})).status,200);

  const pdf=await readFile(path.join(__dirname,'../fixtures/database-systems.pdf'));
  const upload=await request('/api/staged-studies',{method:'POST',session:alice,body:{pdfBase64:pdf.toString('base64')}});
  assert.equal(upload.status,202,await upload.clone().text());
  const freshId=(await upload.json()).id;
  const freshRoute='/api/staged-studies/'+freshId;
  async function waitForFresh(session, condition){
    for(let i=0;i<100;i++){
      const response=await request(freshRoute,{session});
      assert.equal(response.status,200);
      const study=await response.json();
      if(condition(study)) return study;
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    assert.fail('Fresh generation did not finish');
  }
  const course=await waitForFresh(alice,record=>record.status!=='generating');
  assert.equal(course.status,'ready',course.error);
  assert.deepEqual(course.topics,{});
  assert.equal(course.syllabus.units[0].topics[0].issue,null);
  assert.equal(await readFile(callsFile,'utf8'),'outline\n');
  const topicRequest={method:'POST',session:alice,body:{unitIndex:0,topicIndex:0}};
  assert.equal((await request(freshRoute+'/lessons',topicRequest)).status,202);
  const generated=await waitForFresh(alice,record=>record.topics['0:0']?.status!=='generating');
  assert.equal(generated.topics['0:0'].status,'ready',generated.topics['0:0'].error);
  assert.equal(generated.topics['0:0'].lesson.concepts[0].sourcePage,'Page 1');
  assert.equal((await request(freshRoute+'/lessons',topicRequest)).status,202);
  assert.equal(await readFile(callsFile,'utf8'),'outline\nlesson\nbank\n');
  assert.equal((await request(freshRoute+'/progress',{method:'PATCH',session:alice,
    body:{questionIndex:0,answerIndex:1}})).status,200);

  const bob=await signIn('bob@example.test');
  assert.notEqual(bob.user.id,owner);
  for(const [url,method,body] of [[route,'GET'],[route+'/lessons','POST',{unitIndex:0,topicIndex:0}],
    [route+'/progress','PATCH',{questionIndex:0,answerIndex:0}],[route,'DELETE'],[route+'/retry','POST']]){
    const response=await request(url,{method,body,session:bob,headers:{'x-user-id':owner}});
    assert.equal(response.status,404);
    assert.doesNotMatch(await response.text(),/Private DBMS|Private source/);
  }
  const logout=await request('/api/auth/verified/signout',{method:'POST',session:alice,body:{}});
  assert.equal(logout.status,200);
  assert.equal((await request(route,{session:alice})).status,401);
  const again=await signIn('alice@example.test');
  assert.equal(again.user.id,alice.user.id);
  assert.notEqual(again.cookie,alice.cookie);

  await stop();
  await start();
  assert.equal((await request(route,{session:again})).status,401);
  const recovered=await signIn('alice@example.test');
  const response=await request(route,{session:recovered});
  assert.equal(response.status,200);
  const study=await response.json();
  assert.equal(study.syllabus.title,'Private DBMS');
  assert.equal(study.topics['0:0'].lesson.concepts[0].title,'Selection');
  assert.deepEqual(study.progress,{0:1});
  assert.equal(study.pages,undefined);
  const fresh=await waitForFresh(recovered, item=>item.status==='ready');
  assert.deepEqual(fresh.progress,{0:1});
  assert.equal(fresh.topics['0:0'].lesson.concepts[0].title,'Primary keys');
  if(process.env.XAMCODE_TEST_EDGE==='true'){
    const {chromium}=require('playwright');
    const browser=await chromium.launch({channel:'msedge',headless:true});
    try{
      const context=await browser.newContext();
      const invite=origin+'/?ref='+randomUUID();
      const pendingAttempt=randomUUID();
      let billingRecovered=false;
      await context.route('**/*',async route=>{
        const url=new URL(route.request().url());
        if(url.origin!==origin) return route.abort();
        if(url.pathname==='/api/staged-studies'&&route.request().method()==='GET'){
          const response=await route.fetch();
          if(!response.ok()) return route.fulfill({response});
          const payload=await response.json();
          const enabled=payload.studies.some(study=>study.title==='Fresh database syllabus');
          return route.fulfill({response,json:{...payload,referralsEnabled:enabled,sandboxBillingEnabled:enabled}});
        }
        if(url.pathname==='/api/staged-studies/billing/status') return route.fulfill({json:{
          subscriptions:billingRecovered?[{subscription_id:'sub_fixture',plan:'pro',status:'charged',paid_until:'2026-12-29T00:00:00Z'}]:[],
          pending:billingRecovered?null:{id:pendingAttempt,plan:'pro'}
        }});
        if(url.pathname==='/api/staged-studies/billing/recover'){
          assert.deepEqual(route.request().postDataJSON(),{attemptId:pendingAttempt,subscriptionId:'sub_fixture'});
          billingRecovered=true;
          return route.fulfill({json:{providerStatus:'active'}});
        }
        if(url.pathname==='/api/staged-studies/billing/checkout') return route.fulfill({json:{link:'https://rzp.io/i/test'}});
        if(url.pathname==='/api/staged-studies/billing/reconcile') return route.fulfill({json:{providerStatus:'active'}});
        if(url.pathname==='/api/staged-studies/billing/cancel') return route.fulfill({json:{requested:true}});
        if(url.pathname==='/api/staged-studies/referrals'){
          return route.fulfill({json:{link:invite,credits:[{state:'available',expiresAt:'2026-12-29T00:00:00Z'}]}});
        }
        return route.continue();
      });
      const page=await context.newPage();
      page.setDefaultTimeout(5000);
      const open=async tab=>{
        await tab.goto(origin,{waitUntil:'domcontentloaded'});
        await tab.locator('[data-open="upload"]:visible').first().click();
      };
      const verify=async (tab,email)=>{
        await tab.locator('#verifiedStudyEmail').fill(email);
        await tab.locator('#verifiedStudyCode').fill('123456');
        await tab.locator('#verifiedStudyVerify').click();
        await tab.getByText('Signed in as '+email,{exact:true}).waitFor();
      };
      await page.goto(origin,{waitUntil:'domcontentloaded'});
      await page.getByRole('button',{name:'PRICING',exact:true}).first().click();
      await page.getByRole('heading',{name:'XAMCODE plans'}).waitFor();
      assert.equal(await page.locator('.pricing-card').count(),4);
      for(const price of ['₹0','₹199','₹399','₹799']) assert.ok((await page.locator('.pricing-grid').innerText()).includes(price));
      await page.setViewportSize({width:390,height:844});
      assert.ok(await page.locator('.pricing-grid').evaluate(grid=>grid.scrollWidth<=grid.clientWidth+1));
      await page.setViewportSize({width:1280,height:800});
      await open(page);
      await verify(page,'alice@example.test');
      await page.getByRole('heading',{name:'Invite & Earn'}).waitFor();
      assert.equal(await page.locator('#stagedInviteLink').inputValue(),invite);
      await page.getByText('available · expires 2026-12-29 UTC',{exact:true}).waitFor();
      await page.getByRole('heading',{name:'Subscription test mode'}).waitFor();
      await page.getByText('Attempt: '+pendingAttempt,{exact:true}).waitFor();
      await page.getByLabel('Test subscription ID').fill('sub_fixture');
      await page.getByRole('button',{name:'Recover test checkout'}).click();
      await page.getByText('Test checkout recovered. Check its status below.',{exact:true}).waitFor();
      assert.equal(await page.locator('#sandboxRecovery').isVisible(),false);
      await page.getByRole('button',{name:'Create test checkout'}).click();
      assert.equal(await page.getByRole('link',{name:'Open Razorpay test checkout'}).getAttribute('href'),'https://rzp.io/i/test');
      await page.getByRole('button',{name:'Check provider status'}).click();
      await page.getByText(/Razorpay test status: active/).waitFor();
      await page.getByRole('button',{name:'Request test cancellation'}).click();
      await page.getByText(/Cancellation requested/).waitFor();
      await page.getByText(/Library: \d+\/50 saved studies\. Monthly PDF credits are separate\./).waitFor();
      await page.getByRole('button',{name:'Fresh database syllabus · ready',exact:true}).click();
      await page.getByRole('heading',{name:'Fresh database syllabus',exact:true}).waitFor();
      await page.locator('[data-ai-page="concept"][data-concept-index="0"]:visible').first().click();
      const modes=['crash','compare','solve','life','history','flash','cheat','exam','eli5'];
      for(const mode of modes){
        const button=page.locator('.study-tabs [data-ai-mode="'+mode+'"]');
        await button.click();
        assert.equal(await button.getAttribute('aria-pressed'),'true');
        if(mode==='flash'){
          await page.locator('.ai-flashcard[data-ai-concept-flip]').click();
          await page.getByText('Key answer 0',{exact:true}).waitFor();
        }
      }
      await page.locator('#sourceGroundingFooter').getByText('Verified excerpt · Page 1').waitFor();
      assert.doesNotMatch(await page.locator('#sourceGroundingFooter').innerText(),/Paragraph|Zero Extraneous/);
      await page.getByRole('button',{name:'Vaathiyar Intuition'}).click();
      await page.locator('#auraChatPane').getByText(/Verified excerpt \(Page 1\)/).waitFor();
      assert.ok(await page.locator('[data-ai-answer="0:1"].selected').count());
      await page.locator('[data-ai-answer="0:0"]:visible').first().click();
      await page.locator('[data-ai-answer="0:0"].selected').first().waitFor();
      await page.locator('[data-ai-page="formulas"]:visible').first().click();
      await page.getByRole('heading',{name:'Formulas from your PDF.'}).waitFor();
      await page.locator('[data-ai-page="ask"]:visible').first().click();
      await page.locator('#aiChatForm input').fill('What identifies a tuple?');
      await page.locator('#aiChatForm button[type="submit"]').click();
      await page.getByText('Primary keys identify tuples.',{exact:true}).waitFor();
      await page.locator('[data-open="upload"]:visible').first().click();
      await page.getByRole('button',{name:'Browser saved syllabus · ready',exact:true}).click();
      await page.getByRole('heading',{name:'Browser saved syllabus',exact:true}).waitFor();
      const second=await context.newPage();
      second.setDefaultTimeout(5000);
      await open(second);
      await second.locator('#verifiedStudySignOut').click();
      await page.getByRole('heading',{name:'Browser saved syllabus',exact:true}).waitFor({state:'hidden'});
      await verify(second,'bob@example.test');
      assert.equal(await second.locator('#stagedInvitePanel').isVisible(),false);
      assert.equal(await second.locator('#sandboxBillingPanel').isVisible(),false);
      assert.equal(await second.locator('#stagedInviteLink').inputValue(),'');
      assert.equal(await second.getByRole('button',{name:'Browser saved syllabus · ready',exact:true}).count(),0);
      await second.locator('#verifiedStudySignOut').click();
      await verify(second,'alice@example.test');
      await second.getByRole('button',{name:'Browser saved syllabus · ready',exact:true}).click();
      await second.getByRole('heading',{name:'Browser saved syllabus',exact:true}).waitFor();
    }finally{await browser.close();}
  }
  assert.equal((await request(route,{method:'DELETE',session:recovered})).status,200);
  assert.equal((await request(route,{session:recovered})).status,404);

  await store.put(stored);
  const corruptedPath=path.join(directory,createHash('sha256').update(owner).digest('hex'),id+'.json');
  await writeFile(corruptedPath,'{broken');
  const corrupted=await request(route,{session:recovered});
  assert.equal(corrupted.status,500);
  assert.doesNotMatch(await corrupted.text(),/broken|Private source/);
});

test('verified session expires and HTTPS cookies use host-only protections', async t => {
  const origin='https://study.example.test';
  const names=['XAMCODE_VERIFIED_AUTH_URL','XAMCODE_VERIFIED_AUTH_ORIGIN','XAMCODE_VERIFIED_AUTH_KEY','NODE_ENV','XAMCODE_STAGED_PUBLIC_RELEASE'];
  const previous=names.map(name=>process.env[name]);
  t.after(()=>names.forEach((name,index)=>{
    if(previous[index]===undefined) delete process.env[name];
    else process.env[name]=previous[index];
  }));
  [process.env[names[0]],process.env[names[1]],process.env[names[2]]]=['https://identity.example.test',origin,'mock'];
  const {configuration,handleVerifiedAuth,sessionFrom}=require('../lib/verified-auth');
  process.env.NODE_ENV='production';
  delete process.env.XAMCODE_STAGED_PUBLIC_RELEASE;
  assert.equal(configuration(),null);
  process.env.XAMCODE_STAGED_PUBLIC_RELEASE='true';
  t.mock.method(globalThis,'fetch',async()=>Response.json({access_token:'fixture',user:{
    id:randomUUID(),email:'alice@example.test',role:'authenticated',email_confirmed_at:'2026-01-01'
  }}));
  let setCookie;
  const result=await handleVerifiedAuth({
    method:'POST',headers:{origin,'content-type':'application/json'}
  },{setHeader(name,value){assert.equal(name,'Set-Cookie');setCookie=value;}},'/api/auth/verified/verify',
  async()=>({email:'alice@example.test',code:'123456'}),(status,body)=>({status,...body}));
  assert.equal(result.status,200);
  assert.match(setCookie,/^__Host-xc_verified=.*; Path=\/; HttpOnly; SameSite=Strict;.*; Secure$/);
  const request={headers:{cookie:setCookie.split(';')[0]}};
  assert.ok(sessionFrom(request));
  t.mock.method(Date,'now',()=>result.expiresAt);
  assert.equal(sessionFrom(request),null);
});
