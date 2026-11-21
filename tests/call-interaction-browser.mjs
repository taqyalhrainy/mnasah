import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { startPlatformServer } from '../server/index.js';
import { memoryMongo } from './helpers/memory-mongo.mjs';

const { httpServer, io } = await startPlatformServer({ database: memoryMongo(), port: 0 });
const base = `http://127.0.0.1:${httpServer.address().port}`;
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, permissions: ['camera', 'microphone'] });
  // Exercise synchronized playback without depending on YouTube availability.
  await context.addInitScript(() => {
    window.YT = { Player: class {
      constructor(node, options) {
        this.options = options; this.time = 0; this.state = 2; this.changed = Date.now();
        const frame = document.createElement('iframe'); frame.title = 'YouTube test player'; frame.src = 'about:blank'; node.replaceWith(frame); this.frame = frame;
        window.youtubeTestPlayer = this; queueMicrotask(() => options.events.onReady());
      }
      getCurrentTime() { return this.time + (this.state === 1 ? (Date.now() - this.changed) / 1000 : 0); }
      getPlayerState() { return this.state; }
      seekTo(time) { this.time = time; this.changed = Date.now(); }
      playVideo() { this.time = this.getCurrentTime(); this.changed = Date.now(); this.state = 1; this.options.events.onStateChange({ data: 1 }); }
      pauseVideo() { this.time = this.getCurrentTime(); this.changed = Date.now(); this.state = 2; this.options.events.onStateChange({ data: 2 }); }
      destroy() { this.frame.remove(); window.youtubeTestPlayer = null; }
    } };
  });
  for (const host of ['fonts.googleapis.com', 'fonts.gstatic.com', 'accounts.google.com']) await context.route(`https://${host}/**`, route => route.abort());
  const teacher = await context.newPage(), student = await context.newPage(), errors = [];
  for (const page of [teacher, student]) { page.setDefaultTimeout(12000); page.on('pageerror', error => errors.push(error.message)); }
  const room = `drawing-${Date.now()}`;
  await teacher.goto(`${base}/video-test?room=${room}&role=teacher`, { waitUntil: 'domcontentloaded' });
  await student.goto(`${base}/video-test?room=${room}&role=student`, { waitUntil: 'domcontentloaded' });
  for (const page of [teacher, student]) await page.waitForFunction(() => [...document.querySelectorAll('.participant-tile video')].filter(video => video.srcObject).length === 2, null, { timeout: 25000 });
  assert.ok(await teacher.locator('.participant-tile[data-tile="local"] video').evaluate(el => new DOMMatrix(getComputedStyle(el).transform).a < 0), 'front preview is visibly mirrored');
  assert.equal(await teacher.locator('.participant-meta').first().isVisible(), true, 'names remain visible in camera view');
  await teacher.getByTitle('خيارات أكثر', { exact: true }).tap();
  await teacher.getByRole('button', { name: 'يوتيوب', exact: true }).tap();
  await teacher.getByLabel('رابط فيديو يوتيوب', { exact: true }).fill('https://youtu.be/abcdefghI_1');
  await teacher.getByRole('button', { name: 'عرض داخل المكالمة', exact: true }).tap();
  for (const page of [teacher, student]) await page.locator('.youtube-player iframe').waitFor();
  for (const page of [teacher, student]) assert.equal(await page.locator('.participant-meta').first().isVisible(), false, 'YouTube camera strip hides names');
  await teacher.waitForTimeout(900);
  await teacher.evaluate(() => window.youtubeTestPlayer.pauseVideo());
  await student.waitForFunction(() => window.youtubeTestPlayer?.getPlayerState() === 2);
  await student.waitForTimeout(900);
  await student.evaluate(() => window.youtubeTestPlayer.seekTo(72));
  await teacher.waitForFunction(() => Math.abs(window.youtubeTestPlayer?.getCurrentTime() - 72) < 1);
  await student.locator('.participant-tile').first().tap();
  assert.equal(await student.locator('.youtube-stage').isVisible(), false);
  assert.equal(await student.locator('.participant-meta').first().isVisible(), true, 'camera focus restores names');
  assert.equal(await student.evaluate(() => !!window.youtubeTestPlayer), true, 'changing camera focus preserves the shared player');
  await student.getByRole('button', { name: 'عرض فيديو يوتيوب', exact: true }).tap();
  assert.equal(await student.getByRole('button', { name: 'إنهاء العرض', exact: true }).count(), 0, 'student cannot end YouTube sharing');
  await teacher.getByRole('button', { name: 'إنهاء العرض', exact: true }).tap();
  for (const page of [teacher, student]) await page.locator('.youtube-stage').waitFor({ state: 'detached' });
  await teacher.getByTitle('اللوح المشترك', { exact: true }).tap();
  await student.locator('.whiteboard-canvas').waitFor();
  for (const page of [teacher, student]) assert.equal(await page.locator('.participant-meta').first().isVisible(), false, 'board camera strip hides names');
  for (const page of [teacher, student]) {
    await page.locator('[data-whiteboard-tool=draw]').tap();
    const box = await page.locator('.whiteboard-canvas').boundingBox();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + box.width * .4, y: box.y + box.height * .4, id: 1 }] });
    for (let i = 1; i <= 8; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: box.x + box.width * (.4 + i * .02), y: box.y + box.height * (.4 + i * .02), id: 1 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await cdp.detach();
  }
  for (const page of [teacher, student]) await page.waitForFunction(() => document.querySelectorAll('.whiteboard-canvas > path').length === 2);
  for (const page of [teacher, student]) {
    const box = await page.locator('.whiteboard-canvas').boundingBox();
    await page.touchscreen.tap(box.x + box.width * .3, box.y + box.height * .3);
  }
  for (const page of [teacher, student]) await page.waitForFunction(() => document.querySelectorAll('.whiteboard-canvas > .whiteboard-dot').length === 2);
  assert.ok(await student.locator('.whiteboard-canvas > .whiteboard-dot').first().evaluate(el => el.getBBox().width > 0));
  await student.getByRole('button', { name: 'تراجع عن آخر إضافة لك', exact: true }).tap();
  for (const page of [teacher, student]) await page.waitForFunction(() => document.querySelectorAll('.whiteboard-canvas > .whiteboard-dot').length === 1);
  const studentPenSwitch = teacher.getByRole('switch', { name: 'السماح للطالب باستخدام القلم', exact: true });
  assert.equal(await studentPenSwitch.getAttribute('aria-checked'), 'true');
  assert.equal(await student.getByRole('switch').count(), 0, 'only the teacher can change pen permission');
  await studentPenSwitch.tap();
  await student.waitForFunction(() => document.querySelector('[data-whiteboard-tool=draw]')?.disabled === true);
  const studentBoard = await student.locator('.whiteboard-canvas').boundingBox();
  await student.touchscreen.tap(studentBoard.x + studentBoard.width * .3, studentBoard.y + studentBoard.height * .3);
  assert.equal(await student.locator('.whiteboard-canvas > .whiteboard-dot').count(), 1, 'disabled student pen creates no mark');
  await teacher.screenshot({ path: 'DO_NOT_UPLOAD/student-pen-teacher.png' });
  await student.screenshot({ path: 'DO_NOT_UPLOAD/student-pen-student.png' });
  assert.equal(await teacher.locator('[data-whiteboard-tool=draw]').isEnabled(), true);
  const teacherBoard = await teacher.locator('.whiteboard-canvas').boundingBox();
  await teacher.touchscreen.tap(teacherBoard.x + teacherBoard.width * .3, teacherBoard.y + teacherBoard.height * .3);
  await student.waitForFunction(() => document.querySelectorAll('.whiteboard-canvas > .whiteboard-dot').length === 2);
  await studentPenSwitch.tap();
  await student.waitForFunction(() => document.querySelector('[data-whiteboard-tool=draw]')?.disabled === false);
  await student.locator('[data-whiteboard-tool=draw]').tap();
  await student.touchscreen.tap(studentBoard.x + studentBoard.width * .4, studentBoard.y + studentBoard.height * .4);
  await teacher.waitForFunction(() => document.querySelectorAll('.whiteboard-canvas > .whiteboard-dot').length === 3);
  const studentTouch = await context.newCDPSession(student);
  await studentTouch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: studentBoard.x + studentBoard.width * .5, y: studentBoard.y + studentBoard.height * .5, id: 1 }] });
  await studentTouch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: studentBoard.x + studentBoard.width * .6, y: studentBoard.y + studentBoard.height * .6, id: 1 }] });
  await teacher.waitForFunction(() => document.querySelectorAll('.whiteboard-canvas > path').length === 3);
  await studentPenSwitch.tap();
  await student.waitForFunction(() => document.querySelector('[data-whiteboard-tool=draw]')?.disabled === true);
  const stoppedPath = await teacher.locator('.whiteboard-canvas > path').last().getAttribute('d');
  await studentTouch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: studentBoard.x + studentBoard.width * .8, y: studentBoard.y + studentBoard.height * .8, id: 1 }] });
  await studentTouch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await student.waitForFunction(expected => document.querySelector('.whiteboard-canvas > path:last-child')?.getAttribute('d') === expected || [...document.querySelectorAll('.whiteboard-canvas > path')].at(-1)?.getAttribute('d') === expected, stoppedPath);
  assert.equal(await teacher.locator('.whiteboard-canvas > path').last().getAttribute('d'), stoppedPath, 'revoking permission stops a stroke already in progress');
  await studentTouch.detach();
  await studentPenSwitch.tap();
  const image = await teacher.evaluate(() => { const c = document.createElement('canvas'); c.width = 600; c.height = 900; const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 600, 900); x.fillStyle = '#4b2071'; x.fillRect(100, 100, 200, 200); return c.toDataURL('image/png').split(',')[1]; });
  await student.setViewportSize({ width: 430, height: 920 });
  await teacher.locator('[data-whiteboard-file-input]').setInputFiles({ name: 'lesson.png', mimeType: 'image/png', buffer: Buffer.from(image, 'base64') });
  for (const page of [teacher, student]) await page.locator('.document-zoom-percent').waitFor();
  for (const page of [teacher, student]) assert.equal(await page.locator('.participant-meta').first().isVisible(), false, 'file camera strip hides names');
  const filePen = teacher.locator('.document-annotation-tools').getByRole('switch');
  const studentFilePen = student.getByTitle('قلم', { exact: true });
  const markFile = async page => {
    const box = await page.locator('.document-page-canvas').boundingBox();
    await page.touchscreen.tap(box.x + box.width * .5, box.y + box.height * .5);
  };
  await studentFilePen.tap(); await markFile(student);
  for (const page of [teacher, student]) await page.waitForFunction(() => document.querySelectorAll('.document-page-canvas path').length === 1);
  await filePen.tap(); await studentFilePen.waitFor({ state: 'visible' });
  await student.waitForFunction(() => document.querySelector('.document-drawing-controls button[title="قلم"]')?.disabled === true);
  assert.equal(await student.getByTitle('هايلايتر', { exact: true }).isDisabled(), true);
  assert.equal(await student.getByTitle('تحريك الصفحة', { exact: true }).isEnabled(), true);
  assert.equal(await student.getByTitle('المؤشر الأحمر', { exact: true }).isEnabled(), true);
  await markFile(student);
  assert.equal(await student.locator('.document-page-canvas path').count(), 1, 'blocked file pen creates no marks');
  await teacher.getByTitle('قلم', { exact: true }).tap(); await markFile(teacher);
  await student.waitForFunction(() => document.querySelectorAll('.document-page-canvas path').length === 2);
  await filePen.tap(); await studentFilePen.tap(); await markFile(student);
  await teacher.waitForFunction(() => document.querySelectorAll('.document-page-canvas path').length === 3);
  const fileTouch = await context.newCDPSession(student), fileBox = await student.locator('.document-page-canvas').boundingBox();
  await fileTouch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: fileBox.x + fileBox.width * .4, y: fileBox.y + fileBox.height * .4, id: 1 }] });
  await fileTouch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: fileBox.x + fileBox.width * .5, y: fileBox.y + fileBox.height * .5, id: 1 }] });
  await teacher.waitForFunction(() => document.querySelectorAll('.document-page-canvas path').length === 4);
  await filePen.tap(); await student.waitForFunction(() => document.querySelector('.document-drawing-controls button[title="قلم"]')?.disabled === true);
  const stoppedFilePath = await teacher.locator('.document-page-canvas path').last().getAttribute('d');
  await fileTouch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: fileBox.x + fileBox.width * .7, y: fileBox.y + fileBox.height * .7, id: 1 }] });
  await fileTouch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await student.waitForFunction(expected => [...document.querySelectorAll('.document-page-canvas path')].at(-1)?.getAttribute('d') === expected, stoppedFilePath);
  assert.equal(await teacher.locator('.document-page-canvas path').last().getAttribute('d'), stoppedFilePath, 'permission revocation stops a file stroke in progress');
  await fileTouch.detach();
  await teacher.screenshot({ path: 'DO_NOT_UPLOAD/file-pen-mobile.png' });
  await filePen.tap();
  await teacher.getByTitle('تكبير الملف', { exact: true }).tap();
  await teacher.waitForFunction(() => document.querySelector('.document-zoom-percent')?.textContent === '125%');
  await student.waitForFunction(() => document.querySelector('.document-zoom-percent')?.textContent === '125%');
  await teacher.getByTitle('تكبير الملف', { exact: true }).tap();
  await teacher.waitForFunction(() => document.querySelector('.document-zoom-percent')?.textContent === '156%');
  await student.waitForFunction(() => document.querySelector('.document-zoom-percent')?.textContent === '156%');
  await student.getByTitle('تكبير الملف', { exact: true }).tap();
  assert.equal(await teacher.locator('.document-zoom-percent').innerText(), '156%');
  assert.equal(await student.locator('.document-zoom-percent').innerText(), '195%');
  await teacher.getByTitle('تحريك الصفحة', { exact: true }).tap();
  const area = await teacher.locator('.document-page').boundingBox();
  await teacher.mouse.move(area.x + area.width / 2, area.y + area.height / 2);
  await teacher.mouse.down();
  await teacher.mouse.move(area.x + area.width / 2 - 18, area.y + area.height / 2 - 25, { steps: 3 });
  await teacher.mouse.up();
  await student.waitForFunction(() => document.querySelector('.document-zoom-percent')?.textContent === '156%');
  const normalizedPan = page => page.locator('.document-page-canvas').evaluate(node => { const matrix = new DOMMatrix(getComputedStyle(node).transform); return { x: matrix.m41 / parseFloat(node.style.width), y: matrix.m42 / parseFloat(node.style.height) }; });
  const teacherPan = await normalizedPan(teacher);
  await student.waitForFunction(expected => { const node = document.querySelector('.document-page-canvas'); const matrix = new DOMMatrix(getComputedStyle(node).transform); return Math.abs(matrix.m41 / parseFloat(node.style.width) - expected.x) < .002 && Math.abs(matrix.m42 / parseFloat(node.style.height) - expected.y) < .002; }, teacherPan);
  const studentPan = await normalizedPan(student);
  assert.ok(Math.abs(teacherPan.x - studentPan.x) < .002 && Math.abs(teacherPan.y - studentPan.y) < .002, 'student follows the teacher page focus');
  await teacher.getByTitle('المؤشر الأحمر', { exact: true }).tap();
  const surface = await teacher.locator('.document-page-canvas').boundingBox();
  const annotations = await teacher.locator('.document-page-canvas path').count();
  await teacher.touchscreen.tap(surface.x + surface.width / 2, surface.y + surface.height / 2);
  await student.locator('.document-page-canvas .shared-pointer.remote').waitFor();
  const pointer = await student.locator('.document-page-canvas .shared-pointer.remote').boundingBox();
  assert.ok(pointer.width >= 15 && pointer.height >= 15, 'laser stays clear and round after zoom');
  assert.equal(await teacher.locator('.document-page-canvas path').count(), annotations, 'pointer adds no drawing');
  await teacher.getByTitle('عرض الصفحة كاملة', { exact: true }).first().tap();
  assert.equal(await teacher.locator('.document-zoom-percent').innerText(), '100%');
  await student.waitForFunction(() => document.querySelector('.document-zoom-percent')?.textContent === '100%');
  assert.equal(errors.length, 0, errors.join('\n'));
  console.log('Synchronized YouTube play/pause/seek and focus restore; both peers draw; file zoom and laser pointer remain correct.');
} finally { await browser.close(); await new Promise(resolve => io.close(() => httpServer.close(resolve))); }
