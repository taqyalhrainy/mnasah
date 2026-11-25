import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { BSON } from 'mongodb';
import { zipSync, strToU8 } from 'fflate';
import { restoreSqlite, publishSqlite, verifySqlite } from '../scripts/restore-sqlite.mjs';
import { openSqliteStore } from '../server/sqlite-store.js';

test('authenticated migration preserves balances, identities and media; publish is verifiable and never overwrites unrelated data', async t => {
  const dir = await mkdtemp(path.join(process.env.EMTIDAD_TEST_TEMP || os.tmpdir(), 'emtidad-restore-'));
  t.after(async () => {
    if (process.env.EMTIDAD_TEST_TEMP) return;
    assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep + 'emtidad-restore-'));
    await rm(dir, { recursive: true, force: true }).catch(error => { if (process.platform !== 'win32' || error.code !== 'EBUSY') throw error; t.diagnostic('Run npm run test:migration for parent-process cleanup on Windows.'); });
  });
  const key = randomBytes(32), payload = randomBytes(1200), oid = new BSON.ObjectId();
  const input = {
    users: [{ _id: new BSON.ObjectId(), id: 'student', name: 'طالب تجريبي', password: 'stored-password-hash', verification: { approved: true } }],
    wallet_accounts: [{ _id: new BSON.ObjectId(), user_id: 'student', balance: 12345 }],
    'chat_files.files': [{ _id: oid, length: payload.length, chunkSize: 255 * 1024, filename: 'lesson.pdf', uploadDate: new Date(0) }],
    'chat_files.chunks': [{ _id: new BSON.ObjectId(), files_id: oid, n: 0, data: new BSON.Binary(payload) }],
  };
  const seal = bytes => { const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv); const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]); return { encrypted, iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex') }; };
  const files = {}, entries = [];
  for (const [name, rows] of Object.entries(input)) {
    const plain = Buffer.concat(rows.map(row => BSON.serialize(row))), sealed = seal(plain), meta = seal(BSON.serialize({ options: {}, indexes: [] }));
    const file = `${String(entries.length).padStart(3, '0')}.bson.aes`;
    const hash = data => createHash('sha256').update(data).digest('hex');
    entries.push({ name, file, count: rows.length, bytes: plain.length, sha256: hash(plain), encryptedSha256: hash(sealed.encrypted), iv: sealed.iv, tag: sealed.tag, metadata: meta.encrypted.toString('base64'), metadataIv: meta.iv, metadataTag: meta.tag });
    files[`backup/${file}`] = sealed.encrypted;
  }
  files['backup/manifest.json'] = strToU8(JSON.stringify({ format: 'emtidad-encrypted-bson-v1', complete: true, database: 'manasah', created: '2026-11-24', collections: entries }));
  files['restore.cjs'] = strToU8('throw new Error("untrusted helper must not execute")');
  const archive = path.join(dir, 'backup.zip'), keyFile = path.join(dir, 'backup.key');
  await writeFile(archive, zipSync(files)); await writeFile(keyFile, key);
  const url = pathToFileURL(path.join(dir, 'source.sqlite')).href, targetUrl = pathToFileURL(path.join(dir, 'target.sqlite')).href;
  const wrongKey = path.join(dir, 'wrong.key'); await writeFile(wrongKey, randomBytes(32));
  const missing = path.join(dir, 'not-created.sqlite');
  await assert.rejects(restoreSqlite({ archive, keyFile: wrongKey, url: pathToFileURL(missing).href }));
  await assert.rejects(access(missing));
  const report = await restoreSqlite({ archive, keyFile, url }); assert.equal(report.documents, 4);
  await assert.rejects(restoreSqlite({ archive, keyFile, url }), /empty/);
  await publishSqlite({ sourceUrl: url, url: targetUrl });
  await publishSqlite({ sourceUrl: url, url: targetUrl });
  const target = await openSqliteStore({ url: targetUrl });
  try {
    assert.equal((await target.collection('wallet_accounts').findOne({ user_id: 'student' })).balance, 12345);
    assert.equal((await target.collection('users').findOne({ id: 'student' })).password, 'stored-password-hash');
    const parts = []; for await (const part of target.fileBytes('chat_files').read(oid)) parts.push(part);
    assert.deepEqual(Buffer.concat(parts), payload);
    await target.execute("UPDATE file_chunks SET data=x'00'");
    await assert.rejects(verifySqlite(target, report.collections), /verification failed/);
  } finally { target.close(); }
  const unrelated = await openSqliteStore({ url: pathToFileURL(path.join(dir, 'unrelated.sqlite')).href });
  await unrelated.collection('users').insertOne({ id: 'existing' }); unrelated.close();
  await assert.rejects(publishSqlite({ sourceUrl: url, url: pathToFileURL(path.join(dir, 'unrelated.sqlite')).href }), /unrelated/);
});
