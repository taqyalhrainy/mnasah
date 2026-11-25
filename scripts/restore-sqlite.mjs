// Authenticates the complete encrypted archive before restoring a NEW SQLite
// destination. No archived JavaScript is extracted or executed.
import { readFile, writeFile } from 'node:fs/promises';
import { createHash, createDecipheriv } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BSON } from 'mongodb';
import { parse } from 'dotenv';
import { inspectBackup, openBackupZip } from './database-backup.mjs';
import { openSqliteStore } from '../server/sqlite-store.js';

const encode = value => BSON.EJSON.stringify(value, { relaxed: true });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const totalHash = hashes => hash(hashes.sort().join('\n'));
const valueHash = row => hash(encode(row));
const chunkHash = (bucket, id, n, data, source) => hash(encode([bucket, id, n, hash(data), source]));
async function* frames(stream) {
  let pending = Buffer.alloc(0);
  for await (const part of stream) {
    pending = Buffer.concat([pending, part]);
    while (pending.length >= 4) {
      const size = pending.readInt32LE();
      if (size < 5 || size > 16 * 1024 * 1024) throw new Error('Invalid BSON frame');
      if (pending.length < size) break;
      yield BSON.deserialize(pending.subarray(0, size), { promoteBuffers: true });
      pending = pending.subarray(size);
    }
  }
  if (pending.length) throw new Error('Incomplete BSON frame');
}
async function* decrypted(zip, prefix, entry, key) {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(entry.iv, 'hex'));
  decipher.setAuthTag(Buffer.from(entry.tag, 'hex'));
  const digest = createHash('sha256'); let size = 0;
  for await (const part of await zip.stream(prefix + entry.file)) {
    const plain = decipher.update(part); digest.update(plain); size += plain.length; yield plain;
  }
  const final = decipher.final(); digest.update(final); size += final.length; if (final.length) yield final;
  if (digest.digest('hex') !== entry.sha256 || size !== entry.bytes) throw new Error(`Backup changed during restore: ${entry.name}`);
}
function metadata(entry, key) {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(entry.metadataIv, 'hex'));
  decipher.setAuthTag(Buffer.from(entry.metadataTag, 'hex'));
  return BSON.deserialize(Buffer.concat([decipher.update(Buffer.from(entry.metadata, 'base64')), decipher.final()]));
}

export async function verifySqlite(db, expected) {
  const totals = (await db.execute('SELECT (SELECT count(*) FROM documents) AS docs, (SELECT count(*) FROM file_chunks) AS chunks')).rows[0];
  if (Number(totals.docs) !== expected.filter(row => !row.name.endsWith('.chunks')).reduce((n, row) => n + row.count, 0)
    || Number(totals.chunks) !== expected.filter(row => row.name.endsWith('.chunks')).reduce((n, row) => n + row.count, 0)) throw new Error('Destination contains unexpected or missing records');
  const actual = [];
  for (const entry of expected) {
    const digests = [];
    if (entry.name.endsWith('.chunks')) {
      const bucket = entry.name.slice(0, -7); let offset = 0;
      for (;;) {
        const result = await db.execute({ sql: 'SELECT file_id,n,data,source FROM file_chunks WHERE bucket=? ORDER BY file_id,n LIMIT 4 OFFSET ?', args: [bucket, offset] });
        if (!result.rows.length) break;
        for (const row of result.rows) digests.push(chunkHash(bucket, row.file_id, Number(row.n), Buffer.from(row.data), row.source));
        offset += result.rows.length;
      }
    } else {
      const result = await db.execute({ sql: 'SELECT body FROM documents WHERE collection_name=?', args: [entry.name] });
      for (const row of result.rows) digests.push(hash(row.body));
    }
    const digest = totalHash(digests);
    if (digests.length !== entry.count || digest !== entry.digest) throw new Error(`Restored data verification failed: ${entry.name}`);
    actual.push({ name: entry.name, count: digests.length, digest });
  }
  return actual;
}

export async function restoreSqlite({ archive, keyFile, url, authToken, onProgress = () => {} }) {
  const inspection = await inspectBackup(archive, { keyFile });
  if (!inspection.decryptionVerified) throw new Error('An authenticated decryption check is required');
  const zip = await openBackupZip(archive), key = await readFile(keyFile);
  let db;
  try {
    const manifestPath = [...zip.entries.keys()].find(name => name.endsWith('/manifest.json'));
    const prefix = manifestPath.slice(0, -'manifest.json'.length), manifest = await zip.json(manifestPath);
    // Authenticate all encrypted index metadata before the first destination write.
    const indexes = new Map(manifest.collections.map(entry => [entry.name, metadata(entry, key)]));
    db = await openSqliteStore({ url, authToken });
    const counts = await db.execute('SELECT (SELECT count(*) FROM documents) + (SELECT count(*) FROM file_chunks) + (SELECT count(*) FROM migration_state) AS total');
    if (Number(counts.rows[0].total)) throw new Error('Destination must be empty; existing data will never be overwritten');
    await db.execute({ sql: 'INSERT INTO migration_state(key,value) VALUES (?,?)', args: ['restore_status', 'in_progress'] });
    const expected = [];
    for (const entry of manifest.collections) {
      let count = 0; const digests = [];
      for await (const row of frames(decrypted(zip, prefix, entry, key))) {
        if (entry.name.endsWith('.chunks')) {
          const bucket = entry.name.slice(0, -7), data = Buffer.from(row.data), source = encode({ ...row, data: undefined });
          const id = encode(row.files_id);
          await db.execute({ sql: 'INSERT INTO file_chunks(bucket,file_id,n,data,source) VALUES (?,?,?,?,?)', args: [bucket, id, row.n, data, source] });
          digests.push(chunkHash(bucket, id, row.n, data, source));
        } else {
          if (row._id === undefined) throw new Error('Backup document has no identity');
          await db.collection(entry.name).insertOne(row); digests.push(valueHash(row));
        }
        count++;
      }
      if (count !== entry.count) throw new Error(`Record count mismatch: ${entry.name}`);
      if (!entry.name.endsWith('.chunks')) {
        for (const index of indexes.get(entry.name).indexes || []) {
          if (index.name === '_id_') continue;
          // Do not silently discard a specialized index's semantics.
          if (index.partialFilterExpression || index.collation) throw new Error(`Unsupported source index options: ${entry.name}`);
          await db.collection(entry.name).createIndex(index.key, index);
        }
      }
      expected.push({ name: entry.name, count, digest: totalHash(digests) });
      onProgress({ collection: entry.name, count, complete: expected.length, total: manifest.collections.length });
    }
    const verified = await verifySqlite(db, expected);
    const report = { format: 'emtidad-sqlite-restore-v1', verifiedAt: new Date().toISOString(), backupCreated: manifest.created, collections: verified, documents: inspection.documents, binaryBytes: inspection.storage.filter(row => row.collection.endsWith('.chunks')).reduce((sum, row) => sum + row.bytes, 0) };
    await db.execute({ sql: 'INSERT INTO migration_state(key,value) VALUES (?,?)', args: ['verified_backup', JSON.stringify(report)] });
    await db.execute("UPDATE migration_state SET value='verified' WHERE key='restore_status'");
    return report;
  } finally { key.fill(0); db?.close(); await zip.close(); }
}

// Copy only an audited local database into an EMPTY hosted destination. Bounded
// batches avoid huge HTTP payloads; the verification marker is written LAST.
export async function publishSqlite({ sourceUrl, url, authToken, onProgress = () => {} }) {
  const source = await openSqliteStore({ url: sourceUrl }), target = await openSqliteStore({ url, authToken });
  try {
    const marker = (await source.execute("SELECT value FROM migration_state WHERE key='verified_backup'")).rows[0];
    const state = (await source.execute("SELECT value FROM migration_state WHERE key='restore_status'")).rows[0]?.value;
    if (!marker || state !== 'verified') throw new Error('Source has not been verified');
    const report = JSON.parse(marker.value); await verifySqlite(source, report.collections);
    const fingerprint = hash(marker.value);
    const total = Number((await target.execute('SELECT (SELECT count(*) FROM documents)+(SELECT count(*) FROM file_chunks)+(SELECT count(*) FROM migration_state) AS total')).rows[0].total);
    if (total) {
      const existing = (await target.execute("SELECT value FROM migration_state WHERE key='publish_source'")).rows[0]?.value;
      const status = (await target.execute("SELECT value FROM migration_state WHERE key='restore_status'")).rows[0]?.value;
      if (existing !== fingerprint || !['in_progress', 'verified'].includes(status)) throw new Error('Hosted destination contains unrelated data; refusing to overwrite');
      if (status === 'verified') { await verifySqlite(target, report.collections); return report; }
    } else await target.client.batch([
      { sql: "INSERT INTO migration_state(key,value) VALUES ('restore_status','in_progress')" },
      { sql: 'INSERT INTO migration_state(key,value) VALUES (?,?)', args: ['publish_source', fingerprint] },
    ], 'write');
    // Schema indexes are generated by this application's adapter, never arbitrary archived SQL.
    const indexes = await source.execute("SELECT sql FROM sqlite_master WHERE type='index' AND name LIKE 'doc_%'");
    for (const entry of report.collections) {
      let copied = 0;
      if (entry.name.endsWith('.chunks')) {
        const bucket = entry.name.slice(0, -7);
        for (;;) {
          const rows = (await source.execute({ sql: 'SELECT file_id,n,data,source FROM file_chunks WHERE bucket=? ORDER BY file_id,n LIMIT 2 OFFSET ?', args: [bucket, copied] })).rows;
          if (!rows.length) break;
          await target.client.batch(rows.map(row => ({ sql: 'INSERT OR IGNORE INTO file_chunks(bucket,file_id,n,data,source) VALUES (?,?,?,?,?)', args: [bucket, row.file_id, row.n, row.data, row.source] })), 'write');
          copied += rows.length;
          if (copied % 100 === 0) onProgress({ collection: entry.name, count: copied, total: entry.count });
        }
      } else {
        const rows = (await source.execute({ sql: 'SELECT document_key,body,revision FROM documents WHERE collection_name=?', args: [entry.name] })).rows;
        for (let offset = 0; offset < rows.length; offset += 40) {
          await target.client.batch(rows.slice(offset, offset + 40).map(row => ({ sql: 'INSERT OR IGNORE INTO documents(collection_name,document_key,body,revision) VALUES (?,?,?,?)', args: [entry.name, row.document_key, row.body, row.revision] })), 'write');
          copied += Math.min(40, rows.length - offset);
        }
      }
      onProgress({ collection: entry.name, count: copied });
    }
    for (const row of indexes.rows) await target.execute(row.sql.replace(/^CREATE (UNIQUE )?INDEX /, 'CREATE $1INDEX IF NOT EXISTS '));
    await verifySqlite(target, report.collections);
    await target.client.batch([
      { sql: 'INSERT INTO migration_state(key,value) VALUES (?,?)', args: ['verified_backup', marker.value] },
      { sql: "UPDATE migration_state SET value='verified' WHERE key='restore_status'" },
    ], 'write');
    return report;
  } finally { source.close(); target.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2), value = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
    const env = value('--env-file') ? parse(await readFile(value('--env-file'))) : process.env;
    const progress = data => console.log(JSON.stringify(data));
    const report = value('--publish-source')
      ? await publishSqlite({ sourceUrl: value('--publish-source'), url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN, onProgress: progress })
      : await restoreSqlite({ archive: value('--archive'), keyFile: value('--key-file'), url: value('--url'), onProgress: progress });
    if (value('--report')) await writeFile(value('--report'), JSON.stringify(report, null, 2), { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ verified: true, collections: report.collections.length, documents: report.documents }));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
