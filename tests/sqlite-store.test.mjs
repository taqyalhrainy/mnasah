import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { BSON } from 'mongodb';
import { openSqliteStore } from '../server/sqlite-store.js';

async function stores(t) {
  const dir = await mkdtemp(path.join(process.env.EMTIDAD_TEST_TEMP || os.tmpdir(), 'emtidad-sqlite-'));
  const url = pathToFileURL(path.join(dir, 'test.sqlite')).href;
  const a = await openSqliteStore({ url }), b = await openSqliteStore({ url });
  t.after(async () => {
    a.close(); b.close();
    if (process.env.EMTIDAD_TEST_TEMP) return; // runner removes its root after process exit
    assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep + 'emtidad-sqlite-'));
    await rm(dir, { recursive: true, force: true }).catch(error => { if (process.platform !== 'win32' || error.code !== 'EBUSY') throw error; t.diagnostic('Run npm run test:migration for parent-process cleanup on Windows.'); });
  });
  return [a, b];
}

test('SQLite predicates, nested updates, sparse uniqueness, projections and BSON identities', async t => {
  const [db] = await stores(t), rows = db.collection('records');
  await rows.createIndex({ reference: 1 }, { unique: true, sparse: true });
  const oid = new BSON.ObjectId();
  await rows.insertMany([{ _id: oid, id: 'one', balance: 1000, reservations: [{ start: 10, end: 20, booking_id: 'old' }], created: new Date(0) }, { id: 'two' }]);
  assert.ok((await rows.findOne({ _id: oid })).created instanceof Date);
  assert.equal(await rows.countDocuments({ missing: null }), 2);
  assert.equal(await rows.countDocuments({ missing: { $ne: null } }), 0);
  assert.equal(await rows.countDocuments({ missing: { $ne: true } }), 2);
  assert.equal(await rows.countDocuments({ reservations: { $elemMatch: { start: { $lt: 15 }, end: { $gt: 15 } } } }), 1);
  assert.equal(await rows.countDocuments({ $nor: [{ reservations: { $elemMatch: { start: { $lt: 15 }, end: { $gt: 15 } } } }] }), 1);
  await rows.updateOne({ id: 'one' }, { $set: { 'paypal.order-1.credited': true }, $inc: { balance: -100 }, $max: { read_at: 20 }, $pull: { reservations: { booking_id: 'old' } } });
  assert.deepEqual(await rows.findOne({ 'paypal.order-1.credited': true }, { projection: { _id: 0, balance: 1, reservations: 1 } }), { balance: 900, reservations: [] });
  await rows.updateMany({ id: { $in: ['one', 'two'] } }, { $set: { reference: 'collision' } }).then(() => assert.fail('unique index must reject duplicates'), error => assert.equal(error.code, 11000));
  await rows.updateOne({ id: 'one' }, { $unset: { 'paypal.order-1.credited': '' } });
  assert.equal(await rows.countDocuments({ 'paypal.order-1.credited': { $exists: true } }), 0);
  await assert.rejects(() => rows.findOne({ balance: { $unknown: 1 } }), /Unsupported/);
  const noChange = await rows.updateOne({ id: 'one' }, { $set: { balance: 900 } });
  assert.equal(noChange.matchedCount, 1); assert.equal(noChange.modifiedCount, 0);
});

test('independent SQLite connections cannot overspend, duplicate upserts or double reserve', async t => {
  const [a, b] = await stores(t);
  await a.collection('wallet').createIndex({ user_id: 1 }, { unique: true });
  const init = () => ({ $setOnInsert: { balance: 1000 } });
  await Promise.all(Array.from({ length: 15 }, (_, i) => (i % 2 ? a : b).collection('wallet').updateOne({ user_id: 'student' }, init(), { upsert: true })));
  assert.equal(await a.collection('wallet').countDocuments(), 1);
  const debits = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).collection('wallet').updateOne({ user_id: 'student', balance: { $gte: 150 } }, { $inc: { balance: -150 } })));
  assert.equal(debits.reduce((n, row) => n + row.modifiedCount, 0), 6);
  assert.equal((await a.collection('wallet').findOne({ user_id: 'student' })).balance, 100);
  await a.collection('slots').insertOne({ id: 'slot', reservations: [] });
  const filter = { id: 'slot', $nor: [{ reservations: { $elemMatch: { start: { $lt: 20 }, end: { $gt: 10 } } } }] };
  const reserved = await Promise.all([a, b].map((db, i) => db.collection('slots').updateOne(filter, { $push: { reservations: { start: 10, end: 20, booking_id: String(i) } } })));
  assert.equal(reserved.reduce((n, row) => n + row.modifiedCount, 0), 1);
  await b.collection('slots').updateOne({ id: 'slot' }, { $push: { reservations: { start: 20, end: 30, booking_id: 'next' } } });
  assert.equal((await a.collection('slots').findOne({ id: 'slot' })).reservations.length, 2);
});

test('SQLite binary files survive reconnect, byte ranges and deduplicated references', async t => {
  const [a, b] = await stores(t), payload = randomBytes(700000);
  const bytes = a.fileBytes('chat_files');
  await bytes.write('file', 'document.pdf', [payload.subarray(0, 3), payload.subarray(3)]);
  await b.collection('chat_files.files').insertOne({ _id: 'alias', metadata: { storageId: 'file' }, length: payload.length });
  const collect = async stream => { const parts = []; for await (const part of stream) parts.push(part); return Buffer.concat(parts); };
  assert.deepEqual(await collect(b.fileBytes('chat_files').read('alias')), payload);
  assert.deepEqual(await collect(bytes.read('file', { start: 250000, end: 550000 })), payload.subarray(250000, 550001));
  await bytes.remove('file'); assert.deepEqual(await collect(bytes.read('alias')), payload);
  await bytes.remove('alias'); await bytes.remove('file');
  await assert.rejects(() => collect(bytes.read('file')), /File not found/);
  async function* failed() { yield payload; throw new Error('upload interrupted'); }
  await assert.rejects(() => bytes.write('partial', 'bad.pdf', failed()), /interrupted/);
  assert.equal(Number((await a.execute("SELECT count(*) AS total FROM file_chunks")).rows[0].total), 0);
});

test('SQLite conversation relationships preserve teacher/student boundaries', async t => {
  const [db] = await stores(t);
  await db.collection('slots').insertMany([{ id: 's1', teacher_id: 't1' }, { id: 's2', teacher_id: 't2' }]);
  await db.collection('bookings').insertMany([{ slot_id: 's1', student_id: 'u1' }, { slot_id: 's1', student_id: 'u1' }, { slot_id: 's2', student_id: 'u2' }]);
  assert.deepEqual(await db.relationships({ id: 't1', role: 'teachers' }), [{ teacher_id: 't1', student_id: 'u1' }]);
  assert.deepEqual(await db.relationships({ id: 'u2', role: 'students' }), [{ teacher_id: 't2', student_id: 'u2' }]);
});
