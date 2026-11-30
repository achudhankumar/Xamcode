'use strict';
const { sandboxPlan } = require('./razorpay-sandbox');
const subscriptionId = /^sub_[A-Za-z0-9]+$/;
const fail = (status,message) => Object.assign(new Error(message),{status});

function createSandboxBilling({ keyId, secret, providerPlans, store, fetcher = fetch }) {
  if (!/^rzp_test_[A-Za-z0-9]+$/.test(keyId || '') || !secret || !store?.sandboxCheckout) return null;
  const authorization='Basic '+Buffer.from(keyId+':'+secret).toString('base64');
  async function call(path, method='GET', body) {
    let response;
    try {
      response=await fetcher('https://api.razorpay.com/v1/'+path, {
        method, redirect:'error', signal:AbortSignal.timeout(8000),
        headers:{Authorization:authorization,'content-type':'application/json'},
        body:body===undefined?undefined:JSON.stringify(body)
      });
    } catch { throw fail(503,'Razorpay test mode did not respond. Check the saved checkout before retrying.'); }
    if (!response.ok) {
      const error=fail(response.status===429?429:502,'Razorpay test mode could not complete the request.');
      if (response.status===400) {
        const detail=await response.json().catch(()=>null);
        error.definitiveRejection=detail?.error?.code==='BAD_REQUEST_ERROR';
      }
      throw error;
    }
    return response.json().catch(()=>{throw fail(502,'Razorpay test mode returned an invalid response.');});
  }
  function checkoutLink(value) {
    try {
      const url=new URL(value);
      if(url.protocol==='https:'&&!url.username&&!url.password&&['rzp.io','razorpay.com','checkout.razorpay.com'].includes(url.hostname)) return url.href;
    }catch{}
    throw fail(502,'Razorpay test mode did not return a recognized checkout link.');
  }
  return {
    async checkout(owner, planId) {
      const plan=sandboxPlan(planId);
      const providerPlan=Object.hasOwn(providerPlans,planId) ? providerPlans[planId] : null;
      if (!plan || !/^plan_[A-Za-z0-9]+$/.test(providerPlan||'')) throw fail(422,'This test plan is unavailable.');
      const remote=await call('plans/'+providerPlan);
      if(remote.id!==providerPlan||remote.period!=='monthly'||remote.interval!==1||
         remote.item?.currency!=='INR'||remote.item?.amount!==plan.pricePaise) {
        throw fail(409,'The Razorpay test plan does not match the catalog.');
      }
      const claim=await store.sandboxCheckout(owner,planId,providerPlan,plan.pricePaise);
      if(!claim.claimed){
        if(claim.link&&claim.plan===planId) return {link:checkoutLink(claim.link),reused:true};
        throw fail(409,claim.state==='dispatching'
          ? 'The previous test checkout needs recovery before you can start another.'
          : 'Cancel or finish the existing test subscription before changing plans.');
      }
      // An ambiguous remote failure deliberately retains the claim. An
      // operator must reconcile the provider object before releasing it.
      await store.dispatchSandboxCheckout(owner,claim.id);
      let subscription;
      try {
        subscription=await call('subscriptions','POST',{
          plan_id:providerPlan,total_count:12,quantity:1,customer_notify:0,
          notes:{xc_checkout:claim.id}
        });
      } catch(error) {
        if(error.definitiveRejection) await store.failSandboxCheckout(owner,claim.id);
        throw error;
      }
      if(!subscriptionId.test(subscription.id||'')||subscription.plan_id!==providerPlan) {
        throw fail(502,'Razorpay test mode returned an unexpected subscription.');
      }
      const link=checkoutLink(subscription.short_url);
      await store.bindSandboxCheckout(owner,claim.id,subscription.id,link);
      return {link,reused:false};
    },
    async recover(owner,attemptId,id) {
      if (!subscriptionId.test(id||'')) throw fail(422,'Enter the Razorpay test subscription ID.');
      const attempt=await store.sandboxAttempt(owner,attemptId);
      if (!attempt||attempt.state!=='dispatching') throw fail(404,'An unresolved test checkout was not found.');
      const remote=await call('subscriptions/'+id);
      if(remote.id!==id||remote.plan_id!==attempt.provider_plan||remote.notes?.xc_checkout!==attempt.id) {
        throw fail(404,'A matching Razorpay test checkout was not found.');
      }
      const terminal=['cancelled','completed','expired'].includes(remote.status);
      const link=remote.status==='created'&&remote.short_url?checkoutLink(remote.short_url):null;
      await store.bindSandboxCheckout(owner,attempt.id,id,link);
      if(terminal) await store.observeSandboxTerminal(owner,id,remote.status);
      return {providerStatus:remote.status};
    },
    async reconcile(owner,id) {
      if (!subscriptionId.test(id||'')||!await store.ownsSandboxSubscription(owner,id)) throw fail(404,'Test subscription not found.');
      const result=await call('subscriptions/'+id);
      const allowed=['created','authenticated','active','pending','halted','cancelled','completed','expired','paused'];
      if(result.id!==id||!allowed.includes(result.status)) throw fail(502,'Razorpay test mode returned an unexpected subscription.');
      if(['cancelled','completed','expired'].includes(result.status)) {
        await store.observeSandboxTerminal(owner,id,result.status);
      }
      return {providerStatus:result.status};
    },
    async cancel(owner,id) {
      if(!subscriptionId.test(id||'')||!await store.ownsSandboxSubscription(owner,id)) throw fail(404,'Test subscription not found.');
      const before=await call('subscriptions/'+id);
      if(before.id!==id) throw fail(502,'Razorpay test mode returned an unexpected subscription.');
      if(['cancelled','completed','expired'].includes(before.status)){
        await store.observeSandboxTerminal(owner,id,before.status);
        return {requested:false,terminal:true};
      }
      const result=await call('subscriptions/'+id+'/cancel','POST',{
        cancel_at_cycle_end:!(before.status==='created'&&before.paid_count===0)
      });
      if(result.id!==id) throw fail(502,'Razorpay test mode returned an unexpected subscription.');
      if(['cancelled','completed','expired'].includes(result.status)) await store.observeSandboxTerminal(owner,id,result.status);
      return {requested:true};
    }
  };
}
module.exports={createSandboxBilling};
