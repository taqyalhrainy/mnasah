import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chromium } from '@playwright/test';
import { startPlatformServer } from '../server/index.js';
import { memoryMongo } from './helpers/memory-mongo.mjs';

const start = Date.now() + 180000;
const database = memoryMongo({
  users: [
    { id: 'teacher', role: 'teachers', name: 'Teacher', status: 'active' },
    { id: 'student', role: 'students', name: 'Student', status: 'active' },
  ],
  sessions: [{ token: createHash('sha256').update('teacher').digest('hex'), user_id: 'teacher', expires: start + 3600000 }],
  slots: [{ id: 'slot', teacher_id: 'teacher', start, minutes: 60, status: 'open', subject: 'Math' }],
  bookings: [{ id: 'lesson', slot_id: 'slot', student_id: 'student', start, minutes: 60, status: 'confirmed', room: 'viewport-test' }],
});
const { httpServer, io } = await startPlatformServer({ database, port: 0 });
const base = `http://127.0.0.1:${httpServer.address().port}`;
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
try {
  const context = await browser.newContext({
    permissions: ['notifications', 'camera', 'microphone'], viewport: { width: 1904, height: 866 }, serviceWorkers: 'block',
  });
  await context.addCookies([{ name: 'mansah_session_teachers', value: 'teacher', url: base }]);
  const page = await context.newPage();
  await page.goto(`${base}/teachers?view=rooms`);
  await page.locator('.room-card-action .primary-button').click();
  await page.locator('.immersive-call-shell .call-toolbar').waitFor();
  const cdp = await context.newCDPSession(page);
  for (const { width, height, scale } of [
    { width: 1904, height: 866, scale: 1 },
    { width: 1904, height: 866, scale: 1.06 },
    { width: 390, height: 670, scale: 1.2 },
    { width: 740, height: 320, scale: 1 },
  ]) {
    await page.setViewportSize({ width, height });
    await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: scale });
    await page.waitForFunction(expected => Math.abs(visualViewport.scale - expected) < .01, scale);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const layout = await page.evaluate(() => {
      const toolbar = document.querySelector('.call-toolbar').getBoundingClientRect();
      const stage = document.querySelector('.call-stage').getBoundingClientRect();
      const { offsetTop, offsetLeft, height, width } = visualViewport;
      return { top: toolbar.top, bottom: toolbar.bottom, left: toolbar.left, right: toolbar.right,
        stageBottom: stage.bottom, viewportBottom: offsetTop + height, viewportLeft: offsetLeft, viewportRight: offsetLeft + width };
    });
    assert.ok(layout.bottom <= layout.viewportBottom && layout.stageBottom <= layout.top &&
      layout.left >= layout.viewportLeft && layout.right <= layout.viewportRight, JSON.stringify({ width, height, scale, ...layout }));
  }
  console.log('Call controls fit in the visible desktop and mobile-sized viewports, including zoom and resizing.');
} finally {
  await browser.close();
  await new Promise(resolve => io.close(() => httpServer.close(resolve)));
}
