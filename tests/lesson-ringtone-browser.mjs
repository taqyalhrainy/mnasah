import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { startPlatformServer } from '../server/index.js';
import { memoryMongo } from './helpers/memory-mongo.mjs';

const start = Date.now() - 60000;
const users = [
  { id: 'teacher', role: 'teachers', name: 'Teacher', status: 'active' },
  { id: 'student', role: 'students', name: 'Student', status: 'active' },
];
const database = memoryMongo({
  users,
  sessions: users.map(user => ({ user_id: user.id, token: createHash('sha256').update(user.id).digest('hex'), expires: Date.now() + 3600000 })),
  slots: [{ id: 'slot', teacher_id: 'teacher', start, minutes: 60, subject: 'رياضيات' }],
  bookings: [{ id: 'booking', slot_id: 'slot', student_id: 'student', start, minutes: 60, status: 'confirmed', room: 'ring-browser-test' }],
});
const { httpServer, io } = await startPlatformServer({ database, port: 0 });
const base = `http://127.0.0.1:${httpServer.address().port}`;
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, permissions: ['camera', 'microphone'], serviceWorkers: 'block' });
  await context.addCookies(users.map(user => ({ name: `mansah_session_${user.role}`, value: user.id, url: base })));
  await context.addInitScript(() => {
    Object.defineProperty(Notification, 'permission', { value: 'denied' });
    window.ringTones = [];
    const startTone = OscillatorNode.prototype.start;
    OscillatorNode.prototype.start = function (time) {
      if ([415, 554, 494].includes(this.frequency.value)) window.ringTones.push(time);
      return startTone.call(this, time);
    };
  });
  for (const host of ['fonts.googleapis.com', 'fonts.gstatic.com', 'accounts.google.com']) await context.route(`https://${host}/**`, route => route.abort());
  const teacher = await context.newPage(), student = await context.newPage();
  await teacher.goto(base + '/teachers?view=rooms');
  await student.goto(base + '/students?view=rooms');
  await student.locator('details.account-menu > summary:visible').first().tap();
  await student.locator('details.account-menu > summary:visible').first().tap();
  await teacher.getByTitle('دخول غرفة الحصة', { exact: true }).tap();
  await student.bringToFront();
  const incoming = student.locator('.incoming-lesson-call');
  await incoming.waitFor();
  await student.waitForFunction(() => window.ringTones.length >= 12);
  assert.equal(await teacher.locator('.incoming-lesson-call').count(), 0);
  await incoming.waitFor({ state: 'detached', timeout: 17000 });
  assert.equal(await teacher.locator('.video-room').isVisible(), true, 'no answer leaves the caller in the lesson');
  const presence = await database.collection('bookings').findOne({ id: 'booking' });
  assert.ok(presence.teacher_present_until > Date.now());
  assert.ok(!presence.student_present_until);
  await student.evaluate(() => {
    const joinedAt = Date.now();
    window.dispatchEvent(new CustomEvent('booking:joined', { detail: { bookingId: 'booking', role: 'teacher', name: 'Teacher', subject: '', joinedAt, ringUntil: joinedAt + 15000 } }));
  });
  await incoming.getByRole('button', { name: 'انضم الآن' }).tap();
  await student.locator('.video-room').waitFor();
  assert.equal(await incoming.count(), 0);
  assert.equal(await teacher.locator('.incoming-lesson-call').count(), 0, 'no reverse ring when the caller is already present');
  console.log('Private lesson ringtone runs for 15 seconds, leaves an unanswered caller connected, and answers from the incoming alert.');
} finally { await browser.close(); await new Promise(resolve => io.close(() => httpServer.close(resolve))); }
