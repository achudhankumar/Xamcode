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
    if (!response.ok) throw fail(response.status===429?429:502,'Razorpay test mode could not complete the request.');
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
        throw fail(409,'An existing test checkout or subscription needs reconciliation before starting another.');
      }
      // An ambiguous remote failure deliberately retains the claim. An
      // operator must reconcile the provider object before releasing it.
      const subscription=await call('subscriptions','POST',{
        plan_id:providerPlan,total_count:12,quantity:1,customer_notify:0,
        notes:{xc_checkout:claim.id}
      });
      if(!subscriptionId.test(subscription.id||'')||subscription.plan_id!==providerPlan) {
        throw fail(502,'Razorpay test mode returned an unexpected subscription.');
      }
      const link=checkoutLink(subscription.short_url);
      await store.bindSandboxCheckout(owner,claim.id,subscription.id,link);
      return {link,reused:false};
    },
    async reconcile(owner,id) {
      if (!subscriptionId.test(id||'')||!await store.ownsSandboxSubscription(owner,id)) throw fail(404,'Test subscription not found.');
      const result=await call('subscriptions/'+id);
      const allowed=['created','authenticated','active','pending','halted','cancelled','completed','expired','paused'];
      if(result.id!==id||!allowed.includes(result.status)) throw fail(502,'Razorpay test mode returned an unexpected subscription.');
      return {providerStatus:result.status};
    },
    async cancel(owner,id) {
      if(!subscriptionId.test(id||'')||!await store.ownsSandboxSubscription(owner,id)) throw fail(404,'Test subscription not found.');
      const result=await call('subscriptions/'+id+'/cancel','POST',{cancel_at_cycle_end:true});
      if(result.id!==id) throw fail(502,'Razorpay test mode returned an unexpected subscription.');
      return {requested:true};
    }
  };
}
module.exports={createSandboxBilling};
