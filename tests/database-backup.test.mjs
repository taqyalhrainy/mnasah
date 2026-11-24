import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { zipSync, strToU8 } from 'fflate';
import { inspectBackup } from '../scripts/database-backup.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function fixture(t, { mirror = true, corrupt = false, document = Buffer.from([5,0,0,0,0]), count = 1, unsafe = false } = {}) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'emtidad-backup-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const key = randomBytes(32), iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(document), cipher.final()]);
  const entry = { name: 'users', file: '000.bson.aes', count, bytes: encrypted.length, sha256: hash(document), encryptedSha256: hash(encrypted), iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex') };
  const manifest = { format: 'emtidad-encrypted-bson-v1', database: 'manasah', created: '2026-11-24', keyFile: 'C:\\private\\backup.key', complete: true, collections: [entry] };
  const files = { 'backup/manifest.json': strToU8(JSON.stringify(manifest)), 'backup/000.bson.aes': encrypted, 'backup-restore.cjs': strToU8('throw new Error("Archived code must never execute");') };
  if (mirror) { files['mirror/backup/manifest.json'] = files['backup/manifest.json']; files['mirror/backup/000.bson.aes'] = encrypted; }
  if (unsafe) files['../outside.txt'] = strToU8('unsafe path');
  if (corrupt) files['backup/000.bson.aes'] = Buffer.from(encrypted).fill(127);
  const archive = path.join(folder, 'backup.zip'), keyFile = path.join(folder, 'backup.key');
  await writeFile(archive, zipSync(files)); await writeFile(keyFile, key);
  return { archive, keyFile, folder };
}

test('read-only inspection verifies both encrypted copies without a key and preserves the original archive', async t => {
  const { archive } = await fixture(t), before = hash(await readFile(archive));
  const report = await inspectBackup(archive);
  assert.equal(report.copies.length, 2); assert.equal(report.uniqueBytes, 5); assert.equal(report.documents, 1);
  assert.equal(report.decryptionVerified, false); assert.equal(report.keyFileName, 'backup.key');
  assert.equal(hash(await readFile(archive)), before);
});
test('the matching raw key authenticates and verifies decrypted BSON counts and hashes', async t => {
  const { archive, keyFile } = await fixture(t);
  const report = await inspectBackup(archive, { keyFile });
  assert.equal(report.decryptionVerified, true); assert.ok(report.copies.every(copy => copy.decryptedVerified));
});
test('wrong keys and damaged encrypted bytes fail verification rather than producing a successful restore report', async t => {
  const fixtureA = await fixture(t);
  await writeFile(fixtureA.keyFile, randomBytes(32));
  await assert.rejects(inspectBackup(fixtureA.archive, { keyFile: fixtureA.keyFile }));
  const fixtureB = await fixture(t, { corrupt: true });
  await assert.rejects(inspectBackup(fixtureB.archive), /checksum mismatch/);
});
test('authenticated but truncated BSON and mismatched record counts are rejected', async t => {
  const a = await fixture(t, { document: Buffer.from([10,0,0,0,0]) });
  await assert.rejects(inspectBackup(a.archive, { keyFile: a.keyFile }), /Truncated BSON/);
  const b = await fixture(t, { count: 2 });
  await assert.rejects(inspectBackup(b.archive, { keyFile: b.keyFile }), /Decrypted collection mismatch/);
});
test('unsafe ZIP paths are rejected and archived helper scripts are never executed', async t => {
  const { archive } = await fixture(t, { unsafe: true });
  await assert.rejects(inspectBackup(archive), /Unsafe/);
});
