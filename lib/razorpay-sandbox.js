'use strict';
const { createHash, createHmac, timingSafeEqual } = require('node:crypto');
const { plans } = require('../js/plan-catalog');

function verifySandboxEvent(raw, signature, eventId, { keyId, secret }) {
  if (!/^rzp_test_[A-Za-z0-9]+$/.test(keyId || '') || typeof secret !== 'string' || secret.length < 16 ||
      !Buffer.isBuffer(raw) || raw.length > 65536 || !/^[a-f0-9]{64}$/i.test(signature || '') ||
      !/^[\w-]{1,128}$/.test(eventId || '')) return null;
  if (!timingSafeEqual(createHmac('sha256', secret).update(raw).digest(), Buffer.from(signature, 'hex'))) return null;
  let body;
  try { body = JSON.parse(raw); } catch { return null; }
  const statuses = { 'subscription.charged':'charged', 'subscription.cancelled':'cancelled',
    'subscription.pending':'pending', 'subscription.halted':'halted' };
  const status=Object.hasOwn(statuses,body?.event)?statuses[body.event]:null;
  const sub = body?.payload?.subscription?.entity;
  const payment = body?.payload?.payment?.entity;
  if (!status || !/^sub_[A-Za-z0-9]+$/.test(sub?.id || '') ||
      !/^plan_[A-Za-z0-9]+$/.test(sub.plan_id || '') || !Number.isSafeInteger(body.created_at) ||
      body.created_at < 1 || body.created_at > 4102444800) return null;
  if (status === 'charged' && (payment?.status !== 'captured' || payment.currency !== 'INR' ||
      !/^pay_[A-Za-z0-9]+$/.test(payment.id || '') || !Number.isSafeInteger(payment.amount) ||
      ![sub.current_start,sub.current_end].every(value=>Number.isSafeInteger(value)&&value>0&&value<=4102444800) ||
      sub.current_end <= sub.current_start)) return null;
  return { eventId, digest:createHash('sha256').update(raw).digest('hex'), status,
    subscriptionId:sub.id, providerPlan:sub.plan_id, occurredAt:body.created_at,
    ...(status==='charged' ? { paymentId:payment.id, amountPaise:payment.amount,
      start:sub.current_start, end:sub.current_end } : {}) };
}

function sandboxPlan(planId) {
  return plans.find(plan => plan.id === planId && plan.pricePaise > 0) || null;
}

module.exports = { verifySandboxEvent, sandboxPlan };
