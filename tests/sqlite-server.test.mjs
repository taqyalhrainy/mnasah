import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openSqliteStore } from '../server/sqlite-store.js';
import { startPlatformServer } from '../server/index.js';

test('SQLite API sessions, private receipts, approval, reservation and refund remain consistent', async t => {
  const db = await openSqliteStore({ url: ':memory:' }); t.after(() => db.close());
  const now = Date.now();
  for (const [role, id] of [['admin', 'owner'], ['teachers', 'teacher'], ['students', 'student']]) {
    await db.collection('users').insertOne({ id, role, status: 'active', name: id, email: `${id}@sqlite.test` });
    await db.collection('sessions').insertOne({ user_id: id, token: crypto.createHash('sha256').update(`${role}-token`).digest('hex'), expires: now + 3600000 });
  }
  await db.collection('wallet_accounts').createIndex({ user_id: 1 }, { unique: true });
  await db.collection('wallet_transactions').createIndex({ reference: 1 }, { unique: true, sparse: true });
  await db.collection('wallet_topups').createIndex({ proof_hash: 1 }, { unique: true });
  await db.collection('slots').insertOne({ id: 'slot', teacher_id: 'teacher', start: now + 48 * 3600000, available_until: now + 51 * 3600000, minutes: 60, price: 1000, subject: 'Math', subjects: ['Math'], offerings: [{ minutes: 60, price: 1000 }], status: 'open', created: now });
  const { httpServer, io } = await startPlatformServer({ database: db, port: 0 });
  t.after(() => new Promise(resolve => io.close(() => httpServer.close(resolve))));
  const base = `http://127.0.0.1:${httpServer.address().port}`;
  const headers = role => ({ cookie: `mansah_session_${role}=${role}-token`, origin: base });
  const request = async (role, route, body, status = 200) => {
    const response = await fetch(`${base}/api/${role}/${route}`, { headers: { ...headers(role), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) });
    const result = await response.json(); assert.equal(response.status, status, JSON.stringify(result)); return result;
  };
  const me = await fetch(`${base}/api/auth/me?portal=students`, { headers: headers('students') });
  assert.equal((await me.json()).user.id, 'student');
  await request('admin', 'wallet-topups/settings', { cliq_name: '', cliq_alias: 'SQLITETEST' });
  const receipt = Buffer.from([137,80,78,71,13,10,26,10,1,2,3]);
  const query = new URLSearchParams({ amount: '20', reference: 'SQL-1', name: 'receipt.png', size: String(receipt.length), type: 'image/png' });
  const upload = await fetch(`${base}/api/students/wallet/topups?${query}`, { method: 'POST', headers: { ...headers('students'), 'content-type': 'application/octet-stream' }, body: receipt });
  assert.equal(upload.status, 200); const topup = (await upload.json()).topup;
  const proof = await fetch(`${base}/api/admin/wallet/topups/${topup.id}/proof`, { headers: headers('admin') });
  assert.deepEqual(Buffer.from(await proof.arrayBuffer()), receipt);
  assert.equal((await fetch(`${base}/api/teachers/wallet/topups/${topup.id}/proof`, { headers: headers('teachers') })).status, 404);
  await request('admin', `wallet-topups/${topup.id}/approve`, {});
  await request('admin', `wallet-topups/${topup.id}/approve`, {}, 409);
  assert.equal((await request('students', 'wallet')).balance, 2000);
  const booking = await request('students', 'slots/slot', { subject: 'Math', minutes: 60, method: 'wallet' });
  assert.equal((await request('students', 'wallet')).balance, 1000);
  await request('students', `bookings/${booking.id}/cancel`, {});
  await request('students', `bookings/${booking.id}/cancel`, {}, 409);
  assert.equal((await request('students', 'wallet')).balance, 2000);
  assert.equal((await db.collection('slots').findOne({ id: 'slot' })).reservations.length, 0);
});
