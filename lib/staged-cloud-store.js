'use strict';

const validOwner = owner => typeof owner === 'string' && /^verified_[a-f0-9]{64}$/.test(owner);
const validId = id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
const fail = (status, message) => Object.assign(new Error(message), { status });

function createCloudStudyStore({ origin, key, fetcher = fetch, enforceUsage = false }) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.href !== url.origin + '/' || !key) {
    throw new Error('Cloud study storage requires a configured HTTPS project and server key.');
  }
  const endpoint = url.origin + '/rest/v1/xc_staged_studies';
  const filters = (owner, id) => new URLSearchParams({ owner: 'eq.' + owner, ...(id ? { id: 'eq.' + id } : {}) });
  async function request(query, method = 'GET', body, target = endpoint) {
    let response;
    try {
      response = await fetcher(target + '?' + query, {
        method, redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { apikey: key, ...(!key.startsWith('sb_secret_') ? { Authorization: 'Bearer ' + key } : {}),
          'Content-Type': 'application/json',
          ...(method !== 'GET' ? { Prefer: 'return=representation' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
    } catch { throw fail(503, 'Study storage is temporarily unavailable.'); }
    if (response.status === 429 && enforceUsage) throw fail(429, 'Your monthly allowance is exhausted or storage is rate limited.');
    if (response.status === 409) {
      const detail = await response.json().catch(() => null);
      if (detail?.message === 'STAGED_LIBRARY_FULL') {
        throw Object.assign(fail(409, 'Your saved-study library is full. Monthly PDF credits are separate.'),
          { code: 'STAGED_LIBRARY_FULL' });
      }
      throw fail(409, 'Study changed. Reopen it and try again.');
    }
    if (!response.ok) throw fail(503, 'Study storage is temporarily unavailable.');
    const rows = await response.json().catch(() => null);
    if (!Array.isArray(rows)) throw fail(503, 'Study storage returned an unreadable response.');
    return rows;
  }

  const rpc = async (name, body) => (await request('', 'POST', body, url.origin+'/rest/v1/rpc/'+name))[0];
  return {
    leaseMs: 5 * 60 * 1000,
    async applySandboxEvent(event) {
      return rpc('xc_apply_sandbox_subscription_event', { p_event: event });
    },
    async referralExists(code) {
      if (!validId(code)) return false;
      const query = new URLSearchParams({ code: 'eq.' + code, select: 'code' });
      return (await request(query, 'GET', undefined, url.origin+'/rest/v1/xc_referral_codes')).length === 1;
    },
    async referralProfile(owner) {
      if (!validOwner(owner)) throw fail(401, 'Verified account required.');
      return rpc('xc_referral_profile', { p_owner: owner });
    },
    async awardReferral(code, owner, digest) {
      if (!validId(code) || !validOwner(owner)) throw fail(400, 'Invalid invitation.');
      return rpc('xc_award_referral', { p_code: code, p_claimant: owner, p_identity_digest: digest });
    },
    async get(owner, id) {
      if (!validOwner(owner) || !validId(id)) return null;
      const query = filters(owner, id);
      query.set('select', 'revision,payload');
      const [row] = await request(query);
      if (!row) return null;
      const record = row.payload;
      if (!Number.isSafeInteger(row.revision) || row.revision < 1 || record?.version !== 1 ||
          record.owner !== owner || record.id !== id || !Array.isArray(record.pages) || !record.topics) {
        throw Error('Invalid stored study record.');
      }
      return { ...record, _revision: row.revision };
    },
    async list(owner) {
      if (!validOwner(owner)) return [];
      const query = filters(owner);
      query.set('select', 'id');
      query.set('order', 'updated_at.desc,id.asc');
      return (await request(query)).map(row => row.id).filter(validId);
    },
    async listSummaries(owner) {
      if (!validOwner(owner)) return [];
      const query = filters(owner);
      query.set('select', 'id,status:payload->>status,title:payload->syllabus->>title,leaseUntil:payload->>leaseUntil');
      query.set('order', 'updated_at.desc,id.asc');
      return request(query);
    },
    async usage(owner) {
      if (!enforceUsage || !validOwner(owner)) return null;
      const now = new Date();
      const period = now.toISOString().slice(0, 7) + '-01';
      const query = filters(owner);
      query.set('select', 'kind,state,reserved_until,referral_award');
      query.set('period_start', 'eq.' + period);
      const rows = await request(query, 'GET', undefined, url.origin + '/rest/v1/xc_staged_usage');
      const used = { pdfs: 0, lessons: 0 };
      const pending = { pdfs: 0, lessons: 0 };
      for (const row of rows) {
        if (row.referral_award || !Object.hasOwn(used, row.kind)) continue;
        if (row.state === 'completed') used[row.kind]++;
        if (row.state === 'reserved' && Date.parse(row.reserved_until) > now.getTime()) pending[row.kind]++;
      }
      return { period, used, pending };
    },
    async put(record, usage) {
      const { _revision, ...payload } = record;
      if (!validOwner(payload.owner) || !validId(payload.id)) throw Error('Invalid study reference.');
      if (_revision !== undefined && (!Number.isSafeInteger(_revision) || _revision < 1)) throw Error('Invalid revision.');
      const query = _revision === undefined ? new URLSearchParams() : filters(payload.owner, payload.id);
      query.set('select', 'revision');
      if (_revision !== undefined) query.set('revision', 'eq.' + _revision);
      const revision = (_revision || 0) + 1;
      const [saved] = enforceUsage && usage
        ? await request('', 'POST', { p_owner:payload.owner, p_id:payload.id,
          p_revision:_revision || null, p_payload:payload, p_operation:payload.id+':'+usage.operation,
          p_kind:usage.kind, p_action:usage.action, p_limit:usage.limit,
          p_until:payload.leaseUntil ? new Date(payload.leaseUntil).toISOString() : null
        }, url.origin+'/rest/v1/rpc/xc_commit_staged_usage')
        : await request(query, _revision === undefined ? 'POST' : 'PATCH', {
          owner: payload.owner, id: payload.id, revision, payload, updated_at: new Date().toISOString()
        });
      if (saved?.revision !== revision) throw fail(409, 'Study changed. Reopen it and try again.');
      record._revision = revision;
    },
    async delete(owner, id, revision) {
      if (!validOwner(owner) || !validId(id) || !Number.isSafeInteger(revision)) return;
      const query = filters(owner, id);
      query.set('revision', 'eq.' + revision);
      query.set('select', 'id');
      if (!(await request(query, 'DELETE')).length) throw fail(409, 'Study changed. Reopen it and try again.');
    }
  };
}

module.exports = { createCloudStudyStore };
