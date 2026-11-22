import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http2 from 'node:http2';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import webpush from 'web-push';
import { memoryMongo } from './helpers/memory-mongo.mjs';

const keys = webpush.generateVAPIDKeys();
process.env.VAPID_PUBLIC_KEY = keys.publicKey;
process.env.VAPID_PRIVATE_KEY = keys.privateKey;
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.FCM_SERVICE_ACCOUNT_B64 = Buffer.from(JSON.stringify({
  project_id: 'lesson-call-test', client_email: 'firebase@lesson-call-test.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
})).toString('base64');
const { startPlatformServer } = await import('../server/index.js');
const { nativeCallSenders } = await import('../shared/native-lesson-calls.js');

test('native calls ring the absent booking participant and preserve the existing web notification', { timeout: 12000 }, async t => {
  const now = Date.now();
  const sessions = ['teacher', 'student', 'other'].map(user_id => ({
    user_id, token: crypto.createHash('sha256').update(user_id).digest('hex'), expires: now + 3600000,
  }));
  const database = memoryMongo({
    users: sessions.map(({ user_id: id }) => ({ id, name: id, role: id === 'teacher' ? 'teachers' : 'students', status: 'active' })),
    sessions,
    slots: [{ id: 'slot', teacher_id: 'teacher', start: now - 60000, minutes: 60 }],
    bookings: ['lesson1', 'lesson2'].map(id => ({ id, slot_id: 'slot', student_id: 'student', start: now - 60000, minutes: 60, status: 'confirmed', room: id })),
  });
  const originalFetch = globalThis.fetch, originalWebPush = webpush.sendNotification;
  const sentNative = [], sentWeb = [];
  globalThis.fetch = (url, options) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      assert.ok(options.body.get('assertion'));
      return Promise.resolve(Response.json({ access_token: 'test-access', expires_in: 3600 }));
    }
    if (url === 'https://fcm.googleapis.com/v1/projects/lesson-call-test/messages:send') {
      assert.equal(options.headers.Authorization, 'Bearer test-access');
      sentNative.push(JSON.parse(options.body).message);
      return Promise.resolve(Response.json({ name: 'push/test' }));
    }
    return originalFetch(url, options);
  };
  webpush.sendNotification = async (subscription, payload) => { sentWeb.push({ endpoint: subscription.endpoint, ...JSON.parse(payload) }); };
  const { httpServer, io } = await startPlatformServer({ database, port: 0 });
  t.after(async () => {
    globalThis.fetch = originalFetch;
    webpush.sendNotification = originalWebPush;
    await new Promise(resolve => io.close(() => httpServer.close(resolve)));
  });
  const base = `http://127.0.0.1:${httpServer.address().port}`;
  async function post(id, path, body, expected = 200) {
    const portal = id === 'teacher' ? 'teachers' : 'students';
    const response = await fetch(`${base}/api/${portal}/${path}`, {
      method: 'POST',
      headers: { cookie: `mansah_session_${portal}=${id}`, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  }
  const student = { platform: 'android', token: 'student-android-fcm-test-token' };
  const teacher = { platform: 'android', token: 'teacher-android-fcm-test-token' };
  await post('guest', 'native-calls/register', student, 401);
  await post('student', 'native-calls/register', { ...student, token: 'wrong' }, 400);
  assert.deepEqual(await post('student', 'native-calls/register', student), { enabled: true });
  await post('teacher', 'native-calls/register', teacher);
  await post('other', 'native-calls/register', { ...student, token: 'other-android-fcm-test-token' });
  assert.deepEqual(await post('student', 'native-calls/register', { platform: 'ios', token: 'e'.repeat(64), environment: 'production' }), { enabled: false });
  await post('student', 'push/subscribe', { subscription: {
    endpoint: 'https://fcm.googleapis.com/web-push-test', keys: { p256dh: keys.publicKey, auth: crypto.randomBytes(16).toString('base64url') },
  } });

  await post('teacher', 'bookings/lesson1/presence', { active: true, peerId: 'teacher-peer', joining: true });
  await post('teacher', 'bookings/lesson1/presence', { active: true, peerId: 'teacher-peer', joining: false });
  await post('student', 'bookings/lesson1/presence', { active: true, peerId: 'student-peer', joining: true });
  for (let i = 0; i < 30 && (!sentNative.length || !sentWeb.length); i++) await delay(15);
  assert.equal(sentNative.length, 1);
  assert.equal(sentNative[0].token, student.token);
  assert.equal(sentNative[0].data.bookingId, 'lesson1');
  assert.equal(sentNative[0].data.portal, 'students');
  assert.equal(sentNative[0].android.priority, 'HIGH');
  assert.ok(Number(sentNative[0].android.ttl.slice(0, -1)) <= 15);
  assert.equal(sentWeb.length, 1);
  assert.equal(sentWeb[0].url, 'students?view=rooms&lesson=lesson1&join=1');

  await database.collection('sessions').deleteOne({ user_id: 'student' });
  await post('teacher', 'bookings/lesson2/presence', { active: true, peerId: 'teacher-peer', joining: true });
  await delay(50);
  assert.equal(sentNative.length, 1, 'a device with a revoked session must not receive calls');
});

test('Apple sends a non-queued VoIP call on the registered APNs environment', async t => {
  const original = http2.connect;
  const sent = [];
  http2.connect = host => Object.assign(new EventEmitter(), {
    setTimeout() {},
    request(headers) {
      const stream = new EventEmitter();
      stream.setTimeout = () => {};
      stream.setEncoding = () => {};
      stream.end = payload => {
        sent.push({ host, headers, payload: JSON.parse(payload) });
        queueMicrotask(() => {
          stream.emit('response', { ':status': 200 });
          stream.emit('end');
        });
      };
      return stream;
    },
  });
  t.after(() => { http2.connect = original; });
  const key = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  const { ios } = nativeCallSenders({
    APNS_TEAM_ID: 'TESTTEAM01', APNS_KEY_ID: 'TESTKEY001', APNS_BUNDLE_ID: 'com.mansah.platform',
    APNS_KEY_B64: Buffer.from(key.export({ type: 'pkcs8', format: 'pem' })).toString('base64'),
  });
  const device = { environment: 'development', token: 'd'.repeat(64) };
  await ios(device, { kind: 'incoming-lesson', bookingId: 'lesson1', expiresAt: Date.now() + 15000 });
  await ios(device, { kind: 'incoming-lesson', bookingId: 'expired', expiresAt: Date.now() - 1 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].host, 'https://api.sandbox.push.apple.com');
  assert.equal(sent[0].headers[':path'], '/3/device/' + device.token);
  assert.equal(sent[0].headers['apns-push-type'], 'voip');
  assert.equal(sent[0].headers['apns-topic'], 'com.mansah.platform.voip');
  assert.equal(sent[0].headers['apns-expiration'], '0');
  assert.equal(sent[0].payload.bookingId, 'lesson1');
});
