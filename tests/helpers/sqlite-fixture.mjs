// Optional real SQLite profile for the existing API/payment regression suite.
// The facade keeps fixture construction synchronous; every operation awaits seed.
import { after } from 'node:test';
import { Readable } from 'node:stream';
import { openSqliteStore } from '../../server/sqlite-store.js';
const opened = new Set();
after(async () => { for (const ready of opened) (await ready).close(); opened.clear(); });
export function sqliteFixture(seed = {}) {
  const ready = (async () => {
    const db = await openSqliteStore({ url: ':memory:' });
    for (const [name, rows] of Object.entries(seed)) await db.collection(name).insertMany(rows);
    return db;
  })();
  opened.add(ready); let fault;
  return {
    driver: 'sqlite',
    failOnce(predicate) { fault = predicate; },
    async relationships(user) { return (await ready).relationships(user); },
    fileBytes(bucket) {
      return {
        async write(...args) { return (await ready).fileBytes(bucket).write(...args); },
        async remove(...args) { return (await ready).fileBytes(bucket).remove(...args); },
        read(...args) { return Readable.from((async function* () { yield* (await ready).fileBytes(bucket).read(...args); })()); },
      };
    },
    collection(name) {
      const methods = Object.fromEntries(['findOne', 'countDocuments', 'insertOne', 'insertMany', 'updateOne', 'updateMany', 'deleteOne', 'deleteMany', 'createIndex'].map(method => [method, async (...args) => {
        if (method === 'updateOne' && fault?.(name, args[0], args[1])) { fault = undefined; throw new Error('simulated storage failure'); }
        return (await ready).collection(name)[method](...args);
      }]));
      methods.find = (...args) => {
        const operations = [], cursor = {
          sort(value) { operations.push(['sort', value]); return cursor; },
          limit(value) { operations.push(['limit', value]); return cursor; },
          async toArray() { const result = (await ready).collection(name).find(...args); for (const [method, value] of operations) result[method](value); return result.toArray(); },
        }; return cursor;
      };
      return methods;
    },
  };
}
