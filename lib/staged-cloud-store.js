'use strict';

const validOwner = owner => typeof owner === 'string' && /^verified_[a-f0-9]{64}$/.test(owner);
const validId = id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
const fail = (status, message) => Object.assign(new Error(message), { status });

function createCloudStudyStore({ origin, key, fetcher = fetch }) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.href !== url.origin + '/' || !key) {
    throw new Error('Cloud study storage requires a configured HTTPS project and server key.');
  }
  const endpoint = url.origin + '/rest/v1/xc_staged_studies';
  const filters = (owner, id) => new URLSearchParams({ owner: 'eq.' + owner, ...(id ? { id: 'eq.' + id } : {}) });
  async function request(query, method = 'GET', body) {
    let response;
    try {
      response = await fetcher(endpoint + '?' + query, {
        method, redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { apikey: key, ...(!key.startsWith('sb_secret_') ? { Authorization: 'Bearer ' + key } : {}),
          'Content-Type': 'application/json',
          ...(method !== 'GET' ? { Prefer: 'return=representation' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
    } catch { throw fail(503, 'Study storage is temporarily unavailable.'); }
    if (response.status === 409) throw fail(409, 'Study changed. Reopen it and try again.');
    if (!response.ok) throw fail(503, 'Study storage is temporarily unavailable.');
    const rows = await response.json().catch(() => null);
    if (!Array.isArray(rows)) throw fail(503, 'Study storage returned an unreadable response.');
    return rows;
  }

  return {
    leaseMs: 5 * 60 * 1000,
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
    async put(record) {
      const { _revision, ...payload } = record;
      if (!validOwner(payload.owner) || !validId(payload.id)) throw Error('Invalid study reference.');
      if (_revision !== undefined && (!Number.isSafeInteger(_revision) || _revision < 1)) throw Error('Invalid revision.');
      const query = _revision === undefined ? new URLSearchParams() : filters(payload.owner, payload.id);
      query.set('select', 'revision');
      if (_revision !== undefined) query.set('revision', 'eq.' + _revision);
      const revision = (_revision || 0) + 1;
      const [saved] = await request(query, _revision === undefined ? 'POST' : 'PATCH', {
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
