// The existing domain services use a small document API. Persist that API in
// indexed SQLite JSON rows; conditional writes use revision CAS, including
// reservation overlap checks and wallet debits across separate server processes.
import { createClient } from '@libsql/client';
import { BSON } from 'mongodb';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';

const encode = value => BSON.EJSON.stringify(value, { relaxed: true });
const decode = text => BSON.EJSON.parse(text, { relaxed: true });
const literal = text => `'${String(text).replaceAll("'", "''")}'`;
const jsonPath = key => '$' + key.split('.').map(part => `.${/^[A-Za-z_][A-Za-z0-9_]*$/.test(part) ? part : JSON.stringify(part)}`).join('');
const field = (root, key) => `json_extract(${root}, ${literal(jsonPath(key))})`;
const type = (root, key) => `json_type(${root}, ${literal(jsonPath(key))})`;
const duplicate = error => /SQLITE_CONSTRAINT_(?:UNIQUE|PRIMARYKEY)|UNIQUE constraint failed/.test(error.message || '');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function normalizeError(error) { if (duplicate(error)) return Object.assign(new Error('duplicate key'), { code: 11000, cause: error }); return error; }
const get = (item, key) => key.split('.').reduce((value, part) => value?.[part], item);
function set(item, key, value) {
  const parts = key.split('.'); let target = item;
  for (const part of parts.slice(0, -1)) {
    if (['__proto__', 'constructor', 'prototype'].includes(part)) throw new Error('Unsafe document path');
    if (!target[part] || typeof target[part] !== 'object') target[part] = {};
    target = target[part];
  }
  const last = parts.at(-1);
  if (['__proto__', 'constructor', 'prototype'].includes(last)) throw new Error('Unsafe document path');
  target[last] = value;
}
function unset(item, key) { const parts = key.split('.'); const target = get(item, parts.slice(0, -1).join('.')); if (parts.length === 1) delete item[key]; else if (target) delete target[parts.at(-1)]; }
function project(item, fields = {}) {
  const included = Object.entries(fields).filter(([key, value]) => value && key !== '_id');
  if (!included.length && fields._id !== 1) { for (const [key, value] of Object.entries(fields)) if (!value) unset(item, key); return item; }
  const result = {};
  if (fields._id !== 0 && item._id !== undefined) result._id = item._id;
  for (const [key] of included) if (get(item, key) !== undefined) set(result, key, get(item, key));
  return result;
}

// All values are bound, and all generated paths/identifiers are quoted. Reject
// unknown operators instead of silently broadening an authorization predicate.
export function sqlFilter(filter = {}, root = 'body', args = []) {
  const terms = [];
  const equal = (key, value) => {
    const expr = field(root, key), kind = type(root, key);
    if (value === null) return `${expr} IS NULL`;
    if (value === undefined) throw new Error('Undefined query value');
    let val = value;
    if (typeof value === 'object') val = encode(value);
    if (typeof value === 'boolean') { args.push(value ? 'true' : 'false'); return `${kind} = ?`; }
    args.push(val);
    return `${expr} IS ?`;
  };
  for (const [key, value] of Object.entries(filter)) {
    if (['$or', '$nor', '$and'].includes(key)) {
      const joined = value.map(part => `(${sqlFilter(part, root, args)})`).join(key === '$and' ? ' AND ' : ' OR ') || (key === '$and' ? '1' : '0');
      terms.push(key === '$nor' ? `NOT (${joined})` : `(${joined})`); continue;
    }
    if (key.startsWith('$')) throw new Error(`Unsupported query operator: ${key}`);
    const operators = value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).some(name => name.startsWith('$')) && !value._bsontype;
    if (!operators) { terms.push(equal(key, value)); continue; }
    for (const [op, expected] of Object.entries(value)) {
      if (op === '$exists') terms.push(`${type(root, key)} IS ${expected ? 'NOT ' : ''}NULL`);
      else if (op === '$ne') {
        const eq = equal(key, expected);
        terms.push(expected === null ? `NOT (${eq})` : `NOT coalesce((${eq}), 0)`);
      } else if (op === '$in') terms.push(`(${expected.map(item => `(${equal(key, item)})`).join(' OR ') || '0'})`);
      else if (['$gt', '$gte', '$lt', '$lte'].includes(op)) {
        args.push(expected);
        const comparable = typeof expected === 'number' ? `${type(root, key)} IN ('integer', 'real')` : `${type(root, key)} = 'text'`;
        terms.push(`(${comparable} AND ${field(root, key)} ${{ $gt: '>', $gte: '>=', $lt: '<', $lte: '<=' }[op]} ?)`);
      } else if (op === '$elemMatch') {
        const nested = sqlFilter(expected, "CASE WHEN element.type = 'object' THEN element.value ELSE '{}' END", args);
        terms.push(`EXISTS (SELECT 1 FROM json_each(${root}, ${literal(jsonPath(key))}) AS element WHERE element.type = 'object' AND ${nested})`);
      } else throw new Error(`Unsupported query operator: ${op}`);
    }
  }
  return terms.map(term => `(coalesce((${term}), 0))`).join(' AND ') || '1';
}

function applyUpdate(row, update, inserted) {
  for (const op of Object.keys(update)) if (!['$set', '$setOnInsert', '$inc', '$max', '$push', '$pull', '$unset'].includes(op)) throw new Error(`Unsupported update operator: ${op}`);
  if (inserted) for (const [key, value] of Object.entries(update.$setOnInsert || {})) set(row, key, value);
  for (const [key, value] of Object.entries(update.$set || {})) set(row, key, value);
  for (const [key, value] of Object.entries(update.$inc || {})) {
    const current = get(row, key);
    if ((current !== undefined && typeof current !== 'number') || typeof value !== 'number') throw new Error('$inc needs numeric values');
    set(row, key, (current ?? 0) + value);
  }
  for (const [key, value] of Object.entries(update.$max || {})) if (get(row, key) === undefined || get(row, key) < value) set(row, key, value);
  for (const [key, value] of Object.entries(update.$push || {})) {
    const current = get(row, key) ?? [];
    if (!Array.isArray(current)) throw new Error('$push needs an array');
    set(row, key, [...current, value]);
  }
  for (const key of Object.keys(update.$unset || {})) unset(row, key);
  return row;
}

export async function openSqliteStore({ url, authToken, client: providedClient } = {}) {
  const client = providedClient || createClient({ url, authToken, ...(url?.startsWith('file:') ? { concurrency: 1 } : {}) });
  if (url?.startsWith('file:')) {
    await client.execute('PRAGMA journal_mode=WAL');
    await client.execute('PRAGMA busy_timeout=100');
  }
  const execute = async statement => {
    for (let attempt = 0; ; attempt++) {
      try { return await client.execute(statement); }
      catch (error) {
        if (attempt < 20 && /SQLITE_BUSY|SQLITE_LOCKED/.test(error.code || error.message)) { await pause(5 + attempt * 5); continue; }
        throw normalizeError(error);
      }
    }
  };
  await execute(`CREATE TABLE IF NOT EXISTS documents (collection_name TEXT NOT NULL, document_key TEXT NOT NULL, body TEXT NOT NULL CHECK(json_valid(body)), revision INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(collection_name, document_key))`);
  await execute(`CREATE UNIQUE INDEX IF NOT EXISTS document_application_id ON documents(collection_name,json_extract(body,'$.id')) WHERE json_type(body,'$.id') IS NOT NULL`);
  await execute(`CREATE TABLE IF NOT EXISTS file_chunks (bucket TEXT NOT NULL, file_id TEXT NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, source TEXT, PRIMARY KEY(bucket, file_id, n))`);
  await execute(`CREATE TABLE IF NOT EXISTS migration_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  const collection = name => {
    const scope = `collection_name = ${literal(name)}`;
    const where = filter => { const args = []; const clause = sqlFilter(filter, 'body', args); return { sql: `${scope} AND (${clause})`, args }; };
    const select = async (filter, suffix = '', options = {}) => { const query = where(filter); return (await execute({ sql: `SELECT body, document_key, revision FROM documents WHERE ${query.sql}${suffix}`, args: query.args })).rows.map(row => ({ ...row, item: project(decode(row.body), options.projection) })); };
    const api = {
      async findOne(filter = {}, options = {}) { return (await select(filter, ' LIMIT 1', options))[0]?.item ?? null; },
      find(filter = {}, options = {}) {
        let order = '', limit = '', offset = '';
        const cursor = {
          sort(sort) { order = ' ORDER BY ' + Object.entries(sort).map(([key, direction]) => `${field('body', key)} ${direction === -1 ? 'DESC' : 'ASC'}`).join(', '); return cursor; },
          limit(count) { if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid limit'); limit = count ? ` LIMIT ${count}` : ''; return cursor; },
          skip(count) { if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid skip'); offset = ` OFFSET ${count}`; return cursor; },
          async toArray() { return (await select(filter, order + (limit || (offset ? ' LIMIT -1' : '')) + offset, options)).map(row => row.item); },
        }; return cursor;
      },
      async countDocuments(filter = {}) { const query = where(filter); return Number((await execute({ sql: `SELECT count(*) AS count FROM documents WHERE ${query.sql}`, args: query.args })).rows[0].count); },
      async insertOne(input) {
        const row = decode(encode(input)); row._id ??= randomUUID();
        await execute({ sql: 'INSERT INTO documents(collection_name,document_key,body) VALUES (?,?,?)', args: [name, encode(row._id), encode(row)] });
        return { acknowledged: true, insertedId: row._id };
      },
      async insertMany(rows) { const insertedIds = {}; for (const [index, row] of rows.entries()) insertedIds[index] = (await api.insertOne(row)).insertedId; return { acknowledged: true, insertedCount: rows.length, insertedIds }; },
      async updateOne(filter, update, options = {}) {
        for (let attempt = 0; attempt < 80; attempt++) {
          const found = (await select(filter, ' LIMIT 1'))[0];
          if (!found) {
            if (!options.upsert) return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
            const row = {};
            for (const [key, value] of Object.entries(filter)) if (!key.startsWith('$') && !(value && typeof value === 'object' && Object.keys(value).some(key => key.startsWith('$')))) set(row, key, value);
            const next = applyUpdate(row, update, true);
            try { const inserted = await api.insertOne(next); return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: inserted.insertedId }; }
            catch (error) { if (error.code !== 11000 || !await api.findOne(filter)) throw error; continue; }
          }
          const next = applyUpdate(found.item, update, false);
          // $pull predicates run through the same SQL query compiler, on this
          // version's array, before the compare-and-swap commit.
          for (const [key, predicate] of Object.entries(update.$pull || {})) {
            const current = get(next, key); if (!Array.isArray(current)) continue;
            const kept = [];
            for (const value of current) {
              // A CTE binds the element once even when the predicate has several fields.
              const params = []; const test = sqlFilter(predicate, 'element', params);
              const matched = await execute({ sql: `WITH candidate(element) AS (VALUES (?)) SELECT 1 AS matched FROM candidate WHERE ${test}`, args: [encode(value), ...params] });
              if (!matched.rows.length) kept.push(value);
            }
            set(next, key, kept);
          }
          if (isDeepStrictEqual(decode(found.body), next)) return { acknowledged: true, matchedCount: 1, modifiedCount: 0, upsertedCount: 0 };
          if (!isDeepStrictEqual(next._id, decode(found.body)._id)) throw new Error('Cannot change document identity');
          const result = await execute({ sql: 'UPDATE documents SET body=?, revision=revision+1 WHERE collection_name=? AND document_key=? AND revision=?', args: [encode(next), name, found.document_key, found.revision] });
          if (result.rowsAffected) return { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
          await pause(Math.min(attempt, 10));
        }
        throw Object.assign(new Error('Concurrent update retry limit reached'), { status: 503 });
      },
      async updateMany(filter, update) {
        const keys = await select(filter); let modifiedCount = 0, matchedCount = 0;
        for (const { item } of keys) { const result = await api.updateOne({ $and: [filter, { _id: item._id }] }, update); modifiedCount += result.modifiedCount; matchedCount += result.matchedCount; }
        return { acknowledged: true, modifiedCount, matchedCount };
      },
      async deleteOne(filter) { const query = where(filter); const result = await execute({ sql: `DELETE FROM documents WHERE collection_name=${literal(name)} AND document_key IN (SELECT document_key FROM documents WHERE ${query.sql} LIMIT 1)`, args: query.args }); return { acknowledged: true, deletedCount: result.rowsAffected }; },
      async deleteMany(filter = {}) { const query = where(filter); const result = await execute({ sql: `DELETE FROM documents WHERE ${query.sql}`, args: query.args }); return { acknowledged: true, deletedCount: result.rowsAffected }; },
      async createIndex(keys, options = {}) {
        const signature = encode([name, keys, !!options.unique, !!options.sparse]);
        const index = 'doc_' + createHash('sha256').update(signature).digest('hex').slice(0, 24);
        const columns = Object.entries(keys).flatMap(([key, direction]) => options.unique
          ? [`coalesce(${type('body', key)}, 'null')`, `coalesce(${field('body', key)}, '')`]
          : [`${field('body', key)} ${direction === -1 ? 'DESC' : 'ASC'}`]);
        const sparse = options.sparse ? ' AND (' + Object.keys(keys).map(key => `${type('body', key)} IS NOT NULL`).join(' OR ') + ')' : '';
        await execute(`CREATE ${options.unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${index} ON documents (${columns.join(', ')}) WHERE ${scope}${sparse}`);
        if (options.unique) await api.createIndex(keys);
        return index;
      },
    };
    return api;
  };
  const db = {
    driver: 'sqlite', client, execute, collection, close: () => client.close(),
    async relationships(user) {
      const params = [];
      const match = user.role === 'students' ? (params.push(user.id), " AND json_extract(b.body, '$.student_id') = ?") : user.role === 'teachers' ? (params.push(user.id), " AND json_extract(s.body, '$.teacher_id') = ?") : '';
      const result = await execute({ sql: `SELECT DISTINCT json_extract(s.body, '$.teacher_id') AS teacher_id, json_extract(b.body, '$.student_id') AS student_id FROM documents b JOIN documents s ON s.collection_name='slots' AND json_extract(s.body, '$.id')=json_extract(b.body, '$.slot_id') WHERE b.collection_name='bookings'${match}`, args: params });
      return result.rows.map(row => ({ teacher_id: row.teacher_id, student_id: row.student_id }));
    },
    fileBytes(bucket) {
      const files = collection(`${bucket}.files`), fileKey = id => encode(id);
      return {
        async write(id, filename, source) {
          if (await files.findOne({ _id: id })) throw new Error('File already exists');
          let n = 0, length = 0, pending = Buffer.alloc(0); const chunkSize = 255 * 1024;
          const save = async data => { await execute({ sql: 'INSERT INTO file_chunks(bucket,file_id,n,data) VALUES (?,?,?,?)', args: [bucket, fileKey(id), n++, data] }); length += data.length; };
          try {
            for await (const input of source) {
              pending = Buffer.concat([pending, Buffer.from(input)]);
              while (pending.length >= chunkSize) { await save(pending.subarray(0, chunkSize)); pending = pending.subarray(chunkSize); }
            }
            if (pending.length) await save(pending);
            await files.insertOne({ _id: id, filename, length, chunkSize, uploadDate: new Date() });
          } catch (error) { await execute({ sql: 'DELETE FROM file_chunks WHERE bucket=? AND file_id=?', args: [bucket, fileKey(id)] }); throw error; }
        },
        read(id, range = null) {
          return Readable.from((async function* () {
            let file = await files.findOne({ _id: id }); let depth = 0;
            while (file?.metadata?.storageId) { if (++depth > 8) throw new Error('Invalid file reference'); id = file.metadata.storageId; file = await files.findOne({ _id: id }); }
            if (!file) throw new Error('File not found');
            const start = range?.start ?? 0, end = range?.end ?? file.length - 1;
            if (start < 0 || end >= file.length || end < start) { if (!file.length) return; throw new Error('Invalid file range'); }
            const chunkSize = Number(file.chunkSize), first = Math.floor(start / chunkSize), last = Math.floor(end / chunkSize);
            let delivered = 0;
            // Page chunks so downloads remain bounded even for a 100 MB lesson file.
            for (let position = first; position <= last; position += 4) {
              const result = await execute({ sql: 'SELECT n,data FROM file_chunks WHERE bucket=? AND file_id=? AND n>=? AND n<=? ORDER BY n', args: [bucket, fileKey(id), position, Math.min(position + 3, last)] });
              if (result.rows.length !== Math.min(4, last - position + 1)) throw new Error('File chunks missing');
              for (const row of result.rows) {
                const data = Buffer.from(row.data), offset = Number(row.n) * chunkSize;
                const part = data.subarray(Math.max(0, start - offset), Math.min(data.length, end - offset + 1));
                delivered += part.length; yield part;
              }
            }
            if (delivered !== end - start + 1) throw new Error('Incomplete file payload');
          })());
        },
        async remove(id) {
          const file = await files.findOne({ _id: id });
          if (file?.metadata?.storageId) { await files.deleteOne({ _id: id }); return; }
          if (await files.findOne({ 'metadata.storageId': id })) return;
          await files.deleteOne({ _id: id });
          await execute({ sql: 'DELETE FROM file_chunks WHERE bucket=? AND file_id=?', args: [bucket, fileKey(id)] });
        },
      };
    },
  };
  return db;
}
