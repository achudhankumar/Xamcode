'use strict';
const {createHmac,timingSafeEqual}=require('node:crypto');
const invitePattern=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const maxAge=60*60*1000;
function createReferralSignup(store, secret){
  if(!store?.referralProfile||typeof secret!=='string'||secret.length<32) return null;
  const sign=(provider,email,data)=>createHmac('sha256',secret)
    .update(JSON.stringify([provider,email,data])).digest();
  return {
    async signupOptions(provider,email,code){
      if(typeof code!=='string'||!invitePattern.test(code)||!await store.referralExists(code.toLowerCase())) return {};
      const data=code.toLowerCase()+'.'+Date.now();
      return {create_user:true,data:{xc_invite:data+'.'+sign(provider,email,data).toString('hex')}};
    },
    async verified(provider,user,owner){
      const parts=typeof user.user_metadata?.xc_invite==='string' && user.user_metadata.xc_invite.split('.');
      if(!parts||parts.length!==3||!invitePattern.test(parts[0])||!/^\d{13}$/.test(parts[1])||!/^\p{ASCII_Hex_Digit}{64}$/u.test(parts[2])) return;
      const issued=Number(parts[1]), created=Date.parse(user.created_at);
      if(!Number.isFinite(created)||issued>Date.now()||Date.now()-issued>maxAge||created<issued-2000||created>issued+300000) return;
      const expected=sign(provider,user.email.toLowerCase(),parts.slice(0,2).join('.'));
      if(!timingSafeEqual(expected,Buffer.from(parts[2],'hex'))) return;
      await store.awardReferral(parts[0],owner,sign(provider,user.email.toLowerCase(),'award-identity').toString('hex'));
    }
  };
}
module.exports={createReferralSignup};
