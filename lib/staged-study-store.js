'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const validId = id => typeof id === 'string' && /^[a-f0-9-]{36}$/i.test(id);

// Each document is a single atomically replaced record on an explicitly
// configured persistent volume. This backend supports one server process.
function createStudyStore(directory) {
  if (!path.isAbsolute(directory)) throw new Error('Study storage requires an absolute path.');
  const ownerPath = owner => path.join(directory, createHash('sha256').update(owner).digest('hex'));
  const recordPath = (owner, id) => {
    if (!validId(id)) throw new Error('Invalid study reference.');
    return path.join(ownerPath(owner), id + '.json');
  };
  return {
    async get(owner, id) {
      if (!validId(id)) return null;
      try {
        const record = JSON.parse(await fs.readFile(recordPath(owner, id), 'utf8'));
        if (record.version !== 1 || record.owner !== owner || record.id !== id ||
            !Array.isArray(record.pages) || !record.topics) throw new Error('Invalid stored study record.');
        return record;
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    },
    async list(owner) {
      try {
        return (await fs.readdir(ownerPath(owner))).filter(name => name.endsWith('.json'))
          .map(name => name.slice(0, -5)).filter(validId);
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
    },
    async put(record) {
      const target = recordPath(record.owner, record.id);
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      const temporary = target + '.' + randomUUID() + '.tmp';
      try {
        const file = await fs.open(temporary, 'wx', 0o600);
        try {
          await file.writeFile(JSON.stringify(record));
          await file.sync();
        } finally {
          await file.close();
        }
        await fs.rename(temporary, target);
      } finally {
        await fs.rm(temporary, { force: true });
      }
    },
    async delete(owner, id) {
      if (validId(id)) await fs.rm(recordPath(owner, id), { force: true });
    }
  };
}

module.exports = { createStudyStore };
