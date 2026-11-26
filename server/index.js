import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import { openSqliteStore } from './sqlite-store.js';
import { DATABASE_MIGRATION_HOLD, migrationUnavailable } from './database-migration-maintenance.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import webpush from 'web-push';
import { handleChat, ensureChat } from '../shared/chat.js';
import { mongoChatStore } from './chat-store.js';
import { paymentDay, paymentMidnight, paymentRange, paymentSummary } from '../shared/payments.js';
import { cancellationQuote } from '../shared/cancellation.js';
import { serveChatAttachment } from './chat-attachments.js';
import { serveVerificationFile, verificationBytes } from './verification-files.js';
import { serveWalletTopup, walletProofBytes } from './wallet-topups.js';
import { ensurePaypalIndexes, paypalSettings, paypalReviews, publicPaypalOrder, processPaypalIpn, resolvePaypalReview, servePaypalWallet } from './paypal-wallet.js';
import { ensureCardIndexes, cardSettings, publicCardOrder, processCardCallback, serveCardWallet } from './card-wallet.js';
import { attachmentHeaders } from '../shared/chat-attachments.js';
import { parseCustomPackages, serializeCustomPackages } from '../shared/custom-packages.js';
import { parseVerification, registrationProfile } from '../shared/verification.js';
import { normalizePhone } from '../shared/phone.js';
import { paymentSettings, publicTopup } from '../shared/wallet-topups.js';
import { GOOGLE_WEB_CLIENT_ID } from '../shared/google.js';
import { educationCatalog, educationGroups } from '../shared/jordan-catalog.js';
import { validCatalogOrder } from '../shared/catalog-order.js';
import { validPushSubscription, deliverDevicePush, notifyPlatformOwners } from '../shared/device-push.js';
import { nativeCallDevice, nativeCallSenders, ringNativeLessonDevices } from '../shared/native-lesson-calls.js';
import { portalRequestAllowed, portalRoleAllowed, publicOwnerPage } from '../shared/portal-access.js';
import { slotAvailability, bookingStarts } from '../shared/slot-availability.js';
import { serveLessonFile } from './lesson-files.js';
import { freeTrialStatus, claimFreeTrial, releaseFreeTrial, FREE_TRIAL_MINUTES } from './free-trial.js';
import { createVideoIceProvider } from './video-ice.js';
import { attachClassroomRelay } from './classroom-relay.js';
import { createGroupCalls } from './group-calls.js';
const videoIce = createVideoIceProvider();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const app = express();
let databaseMigrationHold = DATABASE_MIGRATION_HOLD;
// Block callbacks as well as ordinary APIs before any authentication/database work.
app.use((req, res, next) => {
  if (databaseMigrationHold && req.path !== '/health') return migrationUnavailable(res);
  next();
});
const httpServer = createServer(app);
const io = new Server(httpServer, { cors: { origin: CLIENT_ORIGIN_ALLOWED, credentials: true } });
function CLIENT_ORIGIN_ALLOWED(origin, callback) {
  callback(null, !origin || validChatOrigin(origin));
}
const PORT = Number(process.env.PORT || 8787);
let portalModeOverride;
const portalMode = () => portalModeOverride || process.env.PORTAL_MODE || 'all';
const TURSO_DATABASE_URL = process.env.TURSO_DATABASE_URL || '';
const TURSO_AUTH_TOKEN = process.env.TURSO_AUTH_TOKEN || '';
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || '';
const OWNER_SETUP_TOKEN = process.env.OWNER_SETUP_TOKEN || 'local-testing-owner-token';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || GOOGLE_WEB_CLIENT_ID;
const vonagePhoneReady = Boolean(process.env.VONAGE_API_KEY && process.env.VONAGE_API_SECRET);
const twilioPhoneReady = Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER);
const passwordResetCodeReady = Boolean((process.env.RESEND_API_KEY && process.env.PASSWORD_RESET_FROM) || vonagePhoneReady || twilioPhoneReady);
const VAPID_PUBLIC_KEY = String(process.env.VAPID_PUBLIC_KEY || '').trim();
const VAPID_PRIVATE_KEY = String(process.env.VAPID_PRIVATE_KEY || '').trim();
const VAPID_SUBJECT = String(process.env.VAPID_SUBJECT || 'mailto:support@emtidad-alelm.onrender.com').trim();
const pushReady = Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
const nativeCallPush = nativeCallSenders();
if (pushReady) webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
function validChatOrigin(origin, req) {
  if (!origin) return true;
  try {
    const url = new URL(origin);
    if (req && url.host === req.headers.host) return true;
    return CLIENT_ORIGIN.split(',').map(value => value.trim()).includes(origin)
      || origin === 'https://mnasah.onrender.com' || origin === 'https://emtidad-alelm.onrender.com' || origin === 'https://taqyalhrainy.github.io'
      || (process.env.NODE_ENV !== 'production' && ['localhost', '127.0.0.1'].includes(url.hostname));
  } catch { return false; }
}

if (!TURSO_DATABASE_URL) {
  console.warn('TURSO_DATABASE_URL is not set. Database access remains unavailable.');
}

// Own the callback before redirects, JSON parsing, origin checks and portal auth.
// PayPal posts urlencoded raw bytes without cookies or a browser Origin header.
app.all('/api/payments/paypal/ipn', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!portalRequestAllowed(req.path, undefined, portalMode())) return res.sendStatus(404);
  if (req.method !== 'POST') return res.sendStatus(405);
  if (!req.is('application/x-www-form-urlencoded')) return res.sendStatus(415);
  next();
}, express.raw({ type: 'application/x-www-form-urlencoded', limit: '64kb', inflate: false }), async (req, res, next) => {
  try {
    await connect();
    await processPaypalIpn(req.body, { db, walletAccount, audit });
    res.status(200).send('OK');
  } catch (error) { next(error); }
});

app.all('/api/payments/card/callback', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!portalRequestAllowed(req.path, undefined, portalMode())) return res.sendStatus(404);
  if (req.method !== 'POST') return res.sendStatus(405);
  if (!req.is('application/json')) return res.sendStatus(415);
  next();
}, express.raw({ type: 'application/json', limit: '64kb', inflate: false }), async (req, res, next) => {
  try { await connect(); await processCardCallback(req.body, req.get('signature'), { db, walletAccount, audit }); res.sendStatus(200); } catch (error) { next(error); }
});
// Browser return does not authenticate or credit payment; the wallet queries
// the stored transaction or waits for the signed server callback.
app.all('/api/payments/card/return', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!portalRequestAllowed(req.path, undefined, portalMode())) return res.sendStatus(404);
  if (!['GET', 'POST'].includes(req.method)) return res.sendStatus(405);
  const order = typeof req.query.order === 'string' && /^[a-f0-9-]{36}$/.test(req.query.order) ? req.query.order : '';
  res.redirect(303, `/students?view=wallet&card=return&order=${order}`);
});

app.use((req, res, next) => {
  const forwardedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  if (forwardedHost === 'mnasah.onrender.com') {
    return res.redirect(301, `https://emtidad-alelm.onrender.com${req.originalUrl}`);
  }
  next();
});

app.use(express.json({ limit: '64kb' }));
app.use((req, res, next) => {
  const role = req.query.portal || req.body?.role;
  if (publicOwnerPage(req.path, String(req.headers.host || '').split(':')[0])) return res.status(404).send('Not found');
  if (!portalRequestAllowed(req.path, role, portalMode())) return res.status(404).json({ error: 'هذا الرابط غير متاح.' });
  if (portalMode() === 'owner' && req.path === '/') return res.redirect(302, '/owner');
  next();
});
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && validChatOrigin(origin, req)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.get('/health', (_req, res) => res.json({ ok: true, databaseMigrationHold }));
app.get('/api/public/config', (_req, res) => res.json({
  portalMode: portalMode(),
  googleClientId: GOOGLE_CLIENT_ID,
  vapidPublicKey: pushReady ? VAPID_PUBLIC_KEY : '',
  passwordResetCodeReady,
}));

let db;
let client;
let attachmentBytes;
const groupCalls = createGroupCalls({ io, database: () => db, connect, videoIce, attachmentStore: () => attachmentBytes, isAllowed: () => portalMode() !== 'owner', originAllowed: req => validChatOrigin(req.headers.origin, req) });
app.use('/call', (_req, res, next) => { res.setHeader('X-Robots-Tag', 'noindex, nofollow'); res.setHeader('Referrer-Policy', 'no-referrer'); next(); });
app.use(groupCalls.serve);
let topupProofBytes;
let connecting;
async function connect() {
  if (databaseMigrationHold) fail(503, 'Database migration maintenance is enabled.');
  if (connecting) return connecting;
  if (db) return db;
  if (!TURSO_DATABASE_URL) fail(503, 'قاعدة البيانات الجديدة غير مضبوطة على الخادم.');
  connecting = (async () => {
    const candidate = await openSqliteStore({ url: TURSO_DATABASE_URL, authToken: TURSO_AUTH_TOKEN });
    client = candidate;
    const restored = await candidate.execute("SELECT value FROM migration_state WHERE key='restore_status'");
    if (restored.rows[0]?.value !== 'verified') { candidate.close(); fail(503, 'قاعدة البيانات قيد الاستعادة والتحقق.'); }
    db = candidate;
    try { await initializeDatabase(); return db; }
    catch (error) { db = undefined; candidate.close(); throw error; }
  })();
  try { return await connecting; } finally { connecting = undefined; }
}

async function initializeDatabase() {
  await Promise.all([
    db.collection('users').createIndex({ email: 1 }, { unique: true }),
    db.collection('users').createIndex({ role: 1 }),
    db.collection('sessions').createIndex({ token: 1 }, { unique: true }),
    db.collection('sessions').createIndex({ expires: 1 }, { expireAfterSeconds: 0 }),
    db.collection('password_resets').createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 }),
    db.collection('password_resets').createIndex({ user_id: 1, created: -1 }),
    db.collection('slots').createIndex({ teacher_id: 1, start: 1 }),
    db.collection('slots').createIndex({ start: 1 }),
    db.collection('bookings').createIndex({ slot_id: 1 }),
    db.collection('bookings').createIndex({ student_id: 1 }),
    db.collection('bookings').createIndex({ student_id: 1, start: 1 }),
    db.collection('ratings').createIndex({ booking_id: 1, student_id: 1 }, { unique: true }),
    db.collection('ratings').createIndex({ teacher_id: 1, created: -1 }),
    db.collection('lesson_reports').createIndex({ id: 1 }, { unique: true }),
    db.collection('lesson_reports').createIndex({ status: 1, created: -1 }),
    db.collection('lesson_reports').createIndex({ booking_id: 1, reporter_id: 1, status: 1 }),
    db.collection('messages').createIndex({ booking_id: 1, created: 1 }),
    db.collection('lesson_files').createIndex({ id: 1 }, { unique: true }),
    db.collection('lesson_files').createIndex({ booking_id: 1, created: -1 }),
    db.collection('conversations').createIndex({ id: 1 }, { unique: true }),
    db.collection('conversations').createIndex({ teacher_id: 1, student_id: 1 }, { unique: true }),
    db.collection('conversations').createIndex({ student_id: 1 }),
    db.collection('chat_members').createIndex({ thread_id: 1, user_id: 1 }, { unique: true }),
    db.collection('chat_settings').createIndex({ user_id: 1 }, { unique: true }),
    db.collection('direct_messages').createIndex({ id: 1 }, { unique: true }),
    db.collection('direct_messages').createIndex({ thread_id: 1, created: -1, id: -1 }),
    db.collection('chat_reactions').createIndex({ message_id: 1, user_id: 1, emoji: 1 }, { unique: true }),
    db.collection('chat_attachments').createIndex({ id: 1 }, { unique: true }),
    db.collection('chat_attachments').createIndex({ author_id: 1, created: 1 }),
    db.collection('chat_attachments').createIndex({ expires_at: 1 }),
    db.collection('verification_files').createIndex({ id: 1 }, { unique: true }),
    db.collection('verification_files').createIndex({ user_id: 1, kind: 1 }),
    db.collection('catalog').createIndex({ kind: 1, position: 1 }),
    db.collection('wallet_accounts').createIndex({ user_id: 1 }, { unique: true }),
    db.collection('wallet_transactions').createIndex({ reference: 1 }, { unique: true, sparse: true }),
    db.collection('wallet_topups').createIndex({ proof_hash: 1 }, { unique: true }),
    db.collection('wallet_topups').createIndex({ status: 1, created: -1 }),
    ensurePaypalIndexes(db),
    ensureCardIndexes(db),
    db.collection('lesson_packages').createIndex({ teacher_id: 1, status: 1 }),
    db.collection('package_purchases').createIndex({ student_id: 1, created: -1 }),
    db.collection('package_purchases').createIndex({ teacher_id: 1, status: 1 }),
    db.collection('push_subscriptions').createIndex({ endpoint: 1 }, { unique: true }),
    db.collection('push_subscriptions').createIndex({ user_id: 1, updated: -1 }),
    ...(nativeCallPush.android || nativeCallPush.ios ? [
      db.collection('native_call_devices').createIndex({ platform: 1, token: 1 }, { unique: true }),
      db.collection('native_call_devices').createIndex({ user_id: 1 }),
      db.collection('native_call_devices').createIndex({ updated_at: 1 }, { expireAfterSeconds: 365 * 86400 }),
    ] : []),
    db.collection('admin_notifications').createIndex({ created: -1 }),
    db.collection('admin_notifications').createIndex({ read_at: 1, created: -1 }),
  ]);
  await seedCatalog();
  return db;
}

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}
function field(value, max = 200, min = 1) {
  if (typeof value !== 'string' || value.trim().length < min || value.trim().length > max) fail(400, 'تحقق من الحقول المطلوبة وطول النص.');
  return value.trim();
}
const allowedDurations = [30, 45, 60, 90, 120];
function slotSubjects(body) {
  const values = Array.isArray(body.subjects) ? body.subjects : [body.subject];
  const subjects = [...new Set(values.map(value => field(value, 100)).filter(Boolean))];
  if (!subjects.length || subjects.length > 20) fail(400, 'اختر مادة واحدة على الأقل.');
  return subjects;
}
function slotOfferings(body) {
  const values = Array.isArray(body.offerings) && body.offerings.length ? body.offerings : [{ minutes: body.minutes, price: body.price }];
  const offerings = [...new Map(values.map(item => ({ minutes: Number(item?.minutes), price: Number(item?.price) })).map(item => [item.minutes, item])).values()].sort((left, right) => left.minutes - right.minutes);
  if (!offerings.length || offerings.length > allowedDurations.length || offerings.some(item => !allowedDurations.includes(item.minutes) || !Number.isInteger(item.price) || item.price < 0 || item.price > 100000)) fail(400, 'تحقق من مدد الحصة وأسعارها.');
  return offerings;
}
const storedSubjects = slot => Array.isArray(slot.subjects) && slot.subjects.length ? slot.subjects : [slot.subject].filter(Boolean);
const storedOfferings = slot => Array.isArray(slot.offerings) && slot.offerings.length ? slot.offerings : [{ minutes: slot.minutes, price: slot.price }];
const clockPattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
function weeklySchedule(body, required = true) {
  const rows = Array.isArray(body.weekly_schedule) ? body.weekly_schedule : [];
  if ((required && !rows.length) || rows.length > 7) fail(400, 'اختر يوماً واحداً على الأقل وحدد الفترة المتاحة للباقة.');
  const schedule = rows.map(row => ({ weekday: Number(row?.weekday), from: String(row?.from || ''), to: String(row?.to || '') }));
  if (schedule.some(row => !Number.isInteger(row.weekday) || row.weekday < 0 || row.weekday > 6 || !clockPattern.test(row.from) || !clockPattern.test(row.to) || row.from === row.to) || new Set(schedule.map(row => row.weekday)).size !== schedule.length) fail(400, 'تحقق من أيام الباقة وفترات التوفر.');
  return schedule.sort((left, right) => left.weekday - right.weekday);
}
const storedWeeklySchedule = row => weeklySchedule({ weekly_schedule: Array.isArray(row?.weekly_schedule) ? row.weekly_schedule : [] }, false);
const minutesOfDay = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
const civilAdd = (day, amount) => { const value = new Date(`${day}T12:00:00Z`); value.setUTCDate(value.getUTCDate() + amount); return value.toISOString().slice(0, 10); };
const civilWeekday = day => new Date(`${day}T12:00:00Z`).getUTCDay();
function packageWindow(day, row) {
  const start = paymentMidnight(day) + minutesOfDay(row.from) * 60000;
  let end = paymentMidnight(day) + minutesOfDay(row.to) * 60000;
  if (end <= start) end += 86400000;
  return { start, end };
}
async function catalogSubjectSet() {
  const rows = await categories();
  return new Set(rows.flatMap(row => Array.isArray(row.subjects) ? row.subjects : []));
}
function assertCatalogSubjects(subjects, allowed) {
  if (!subjects.length || subjects.some(subject => !allowed.has(subject))) fail(400, 'اختر المواد من القائمة التي أضافتها الإدارة فقط.');
}
function lessonPackageInput(body) {
  const lessonCount = Number(body.lesson_count), minutes = Number(body.minutes), price = Number(body.price), validityDays = Number(body.validity_days);
  const subjects = slotSubjects(body);
  if (!Number.isInteger(lessonCount) || lessonCount < 2 || lessonCount > 60) fail(400, 'عدد حصص الباقة يجب أن يكون بين حصتين و60 حصة.');
  if (!allowedDurations.includes(minutes)) fail(400, 'اختر مدة صحيحة للحصة.');
  if (!Number.isInteger(price) || price < 100 || price > 1000000) fail(400, 'تحقق من سعر الباقة.');
  if (!Number.isInteger(validityDays) || validityDays < 7 || validityDays > 365) fail(400, 'صلاحية الباقة يجب أن تكون بين 7 و365 يوماً.');
  return { name: field(body.name, 100), description: field(body.description || '', 500, 0), subjects, lesson_count: lessonCount, minutes, price, validity_days: validityDays, weekly_schedule: weeklySchedule(body) };
}
const storedSelectedSchedule = row => weeklySchedule({ weekly_schedule: Array.isArray(row?.selected_schedule) ? row.selected_schedule : [] }, false);
const publicLessonPackage = row => ({ id: row.id, teacher_id: row.teacher_id, teacher_name: row.teacher_name || '', name: row.name, description: row.description || '', subjects: row.subjects || [], lesson_count: Number(row.lesson_count), minutes: Number(row.minutes), price: Number(row.price), validity_days: Number(row.validity_days), weekly_schedule: storedWeeklySchedule(row), reserved_schedule: storedSelectedSchedule({ selected_schedule: row.reserved_schedule }), status: row.status || 'active', sold_count: Number(row.sold_count || 0), active_students: Number(row.active_students || 0), teacher_rating: row.teacher_rating ?? null, teacher_rating_count: Number(row.teacher_rating_count || 0), created: Number(row.created || 0), updated: Number(row.updated || 0) });
const publicPackagePurchase = row => ({ id: row.id, package_id: row.package_id, teacher_id: row.teacher_id, teacher_name: row.teacher_name || '', package_name: row.package_name || '', subjects: row.subjects || [], lesson_count: Number(row.lesson_count), remaining_lessons: Number(row.remaining_lessons), minutes: Number(row.minutes), price: Number(row.price), weekly_schedule: storedWeeklySchedule(row), selected_schedule: storedSelectedSchedule(row), status: row.status === 'completed' ? 'completed' : Number(row.expires_at) <= Date.now() ? 'expired' : row.status === 'scheduled' ? 'scheduled' : Number(row.remaining_lessons) <= 0 ? 'exhausted' : row.status || 'active', expires_at: Number(row.expires_at), created: Number(row.created || 0) });

function selectedPackageSchedule(body, offer) {
  const rows = Array.isArray(body.selections) ? body.selections : [];
  if (!rows.length || rows.length > 7) fail(400, 'اختر يوماً واحداً على الأقل من أيام الباقة قبل الشراء.');
  const available = storedWeeklySchedule(offer);
  const minutes = Number(offer.minutes);
  const selected = rows.map(value => ({ weekday: Number(value?.weekday), from: String(value?.from || ''), to: String(value?.to || '') }));
  if (new Set(selected.map(row => row.weekday)).size !== selected.length) fail(400, 'لا يمكن اختيار اليوم نفسه أكثر من مرة.');
  for (const row of selected) {
    if (!clockPattern.test(row.from) || !clockPattern.test(row.to)) fail(400, 'تحقق من وقت البداية والنهاية لأيام الباقة.');
    const source = available.find(item => item.weekday === row.weekday);
    if (!source) fail(400, 'أحد الأيام المختارة ليس ضمن الأيام التي أتاحها الأستاذ.');
    const sourceStart = minutesOfDay(source.from);
    let sourceEnd = minutesOfDay(source.to);
    if (sourceEnd <= sourceStart) sourceEnd += 1440;
    let start = minutesOfDay(row.from);
    if (start < sourceStart && sourceEnd > 1440) start += 1440;
    let end = minutesOfDay(row.to);
    while (end <= start) end += 1440;
    if (start % 15 || end % 15 || end - start !== minutes || start < sourceStart || end > sourceEnd) fail(400, `اختر فترة مدتها ${minutes} دقيقة ضمن وقت الأستاذ وبفواصل ربع ساعة.`);
  }
  return selected.sort((left, right) => left.weekday - right.weekday);
}

function selectedStartForDay(day, sourceRow, selectedRow) {
  const sourceStart = minutesOfDay(sourceRow.from);
  let sourceEnd = minutesOfDay(sourceRow.to);
  if (sourceEnd <= sourceStart) sourceEnd += 1440;
  let selectedStart = minutesOfDay(selectedRow.from);
  if (selectedStart < sourceStart && sourceEnd > 1440) selectedStart += 1440;
  return paymentMidnight(day) + selectedStart * 60000;
}

function plannedPackageStarts(offer, selected, expiresAt, earliest = Date.now() + 60000) {
  const schedule = storedWeeklySchedule(offer);
  const today = paymentDay();
  const result = [];
  const maximumDays = Math.min(Number(offer.validity_days) + 7, 372);
  for (let offset = 0; offset < maximumDays && result.length < Number(offer.lesson_count); offset++) {
    const day = civilAdd(today, offset);
    const weekday = civilWeekday(day);
    const selectedRow = selected.find(row => row.weekday === weekday);
    const sourceRow = schedule.find(row => row.weekday === weekday);
    if (!selectedRow || !sourceRow) continue;
    const start = selectedStartForDay(day, sourceRow, selectedRow);
    if (start >= earliest && start + Number(offer.minutes) * 60000 <= expiresAt) result.push(start);
  }
  return result.sort((left, right) => left - right).slice(0, Number(offer.lesson_count));
}
async function restorePackageLesson(booking) {
  if (!booking?.package_purchase_id) return false;
  const purchase = await db.collection('package_purchases').findOne({ id: booking.package_purchase_id, student_id: booking.student_id });
  if (!purchase || Number(purchase.remaining_lessons) >= Number(purchase.lesson_count)) return false;
  const status = Number(purchase.expires_at) > Date.now() ? 'active' : 'expired';
  await db.collection('package_purchases').updateOne({ id: purchase.id, remaining_lessons: purchase.remaining_lessons }, { $inc: { remaining_lessons: 1 }, $set: { status, updated: Date.now() } });
  return true;
}
const packageCancellationQuote = () => ({ tier: 'package_credit', hoursBefore: 0, refund: 0, teacherCompensation: 0, platformFee: 0, refundPercent: 0, packageCredit: true });
const slotHasAvailability = slot => slotAvailability(slot).available;
async function occupiedPackageRanges(teacherId, studentId) {
  const teacherSlots = await db.collection('slots').find({ teacher_id: teacherId }, { projection: { _id: 0, id: 1, start: 1, minutes: 1 } }).toArray();
  const slotMap = new Map(teacherSlots.map(slot => [slot.id, slot]));
  const teacherBookings = teacherSlots.length ? await db.collection('bookings').find({ slot_id: { $in: teacherSlots.map(slot => slot.id) }, status: 'confirmed' }, { projection: { _id: 0 } }).toArray() : [];
  const studentBookings = await db.collection('bookings').find({ student_id: studentId, status: 'confirmed' }, { projection: { _id: 0 } }).toArray();
  const toRange = booking => {
    const slot = slotMap.get(booking.slot_id) || {};
    const start = Number(booking.start || slot.start || 0);
    const minutes = Number(booking.minutes || slot.minutes || 0);
    return { id: booking.id, start, end: start + minutes * 60000 };
  };
  return [...new Map([...teacherBookings, ...studentBookings].map(booking => [booking.id, toRange(booking)])).values()];
}
async function packageAvailability(purchase, days = 35) {
  const schedule = storedWeeklySchedule(purchase);
  if (!schedule.length) return [];
  const occupied = await occupiedPackageRanges(purchase.teacher_id, purchase.student_id);
  const today = paymentDay();
  const now = Date.now() + 60000;
  const step = 15 * 60000;
  const result = [];
  for (let offset = 0; offset < days; offset++) {
    const day = civilAdd(today, offset);
    const row = schedule.find(item => item.weekday === civilWeekday(day));
    if (!row) continue;
    const window = packageWindow(day, row);
    const starts = [];
    const first = Math.max(window.start, Math.ceil(now / step) * step);
    for (let start = first; start + purchase.minutes * 60000 <= window.end && start + purchase.minutes * 60000 <= purchase.expires_at; start += step) {
      const end = start + purchase.minutes * 60000;
      if (!occupied.some(range => start < range.end && end > range.start)) starts.push(start);
    }
    if (starts.length) result.push({ day, weekday: row.weekday, starts });
  }
  return result;
}
const random = () => crypto.randomBytes(32).toString('hex');
const digest = value => crypto.createHash('sha256').update(String(value)).digest('hex');
function passwordHash(value, salt = random()) {
  return `${salt}:${crypto.pbkdf2Sync(value, salt, 100000, 32, 'sha256').toString('hex')}`;
}
function equal(a = '', b = '') {
  try { return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b)); } catch { return false; }
}
const sessionCookie = role => ['admin', 'teachers', 'students'].includes(role) ? `mansah_session_${role}` : 'mansah_session';
function cookie(req, name) {
  const raw = req.headers.cookie || '';
  return raw.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`))?.[1] || '';
}
const teacherCommission = teacher => teacher?.commission_exempt ? 0 : Math.max(0, Math.min(90, Number(process.env.PLATFORM_COMMISSION_PERCENT ?? 10)));
function publicUser(u) {
  return u ? { id: u.id, commission_exempt: Boolean(u.commission_exempt), free_trial_enabled: u.free_trial_enabled === true, email: u.email, name: u.name, role: u.role, status: u.status, subject: u.subject || '', bio: u.bio || '', academic_level: u.academic_level || '', phone: u.phone || '', avatar_url: u.role === 'teachers' ? `/api/media/avatar/${u.id}` : '', custom_packages: parseCustomPackages(u.custom_packages), verification: parseVerification(u.verification), auth_provider: u.auth_provider || 'password', email_verified: Boolean(u.email_verified), mustChangePassword: Boolean(u.must_change_password) } : null;
}
async function restoreExpiredSuspension(user) {
  if (user?.status !== 'suspended' || !Number(user.suspended_until || 0) || Number(user.suspended_until) > Date.now()) return user;
  await db.collection('users').updateOne({ id: user.id, status: 'suspended' }, { $set: { status: 'active' }, $unset: { suspended_until: '', suspension_reason: '' } });
  return { ...user, status: 'active', suspended_until: 0, suspension_reason: '' };
}

async function teacherRatingMap(teacherIds) {
  const ids = [...new Set((teacherIds || []).filter(Boolean))];
  if (!ids.length) return new Map();
  const rows = await db.collection('ratings').find({ teacher_id: { $in: ids } }, { projection: { _id: 0, teacher_id: 1, student_id: 1, rating: 1, created: 1 } }).sort({ created: 1 }).toArray();
  const latestByStudent = new Map();
  for (const row of rows) latestByStudent.set(`${row.teacher_id}:${row.student_id}`, row);
  const grouped = new Map(ids.map(id => [id, []]));
  for (const row of latestByStudent.values()) grouped.get(row.teacher_id)?.push(Number(row.rating));
  return new Map(ids.map(id => {
    const values = grouped.get(id) || [];
    const count = values.length;
    return [id, { teacher_rating_count: count, teacher_rating: count ? Math.round(values.reduce((sum, value) => sum + value, 0) / count * 10) / 10 : null }];
  }));
}
async function googleIdentity(credential) {
  if (!GOOGLE_CLIENT_ID) fail(503, 'تسجيل Google غير مفعّل على الخادم بعد.');
  const response = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(field(credential, 5000))}`);
  const profile = await response.json().catch(() => ({}));
  if (!response.ok || profile.aud !== GOOGLE_CLIENT_ID || profile.email_verified !== 'true' || !profile.email) fail(401, 'تعذر التحقق من حساب Google.');
  return { email: String(profile.email).toLowerCase(), name: String(profile.name || '').trim(), sub: String(profile.sub || '') };
}
const normalizeJordanPhone = value => {
  const international = normalizePhone(value);
  return international.startsWith('+962') ? `0${international.slice(4)}` : international;
};
function normalizeSupportPhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (/^07[789]\d{7}$/.test(digits)) return `962${digits.slice(1)}`;
  if (/^9627[789]\d{7}$/.test(digits)) return digits;
  return '962795764229';
}
const maskedPhone = phone => `${phone.slice(0, 3)}****${phone.slice(-2)}`;
const vonageAuthorization = () => `Basic ${Buffer.from(`${process.env.VONAGE_API_KEY}:${process.env.VONAGE_API_SECRET}`).toString('base64')}`;
async function startVonageVerification(phone) {
  const destination = `962${phone.slice(1)}`;
  const response = await fetch('https://api.nexmo.com/v2/verify', {
    method: 'POST',
    headers: { Authorization: vonageAuthorization(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      brand: 'Emtidad Al-Elm',
      code_length: 6,
      locale: 'ar-xa',
      channel_timeout: 120,
      workflow: [{ channel: 'sms', to: destination }],
    }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.request_id) {
    console.error('Vonage Verify start failed', response.status, result.title || result.detail || result.type || 'unknown');
    fail(503, 'تعذر إرسال رمز التحقق إلى الهاتف. حاول مجدداً أو تواصل مع الدعم الفني.');
  }
  return String(result.request_id);
}
async function checkVonageVerification(requestId, code) {
  const response = await fetch(`https://api.nexmo.com/v2/verify/${encodeURIComponent(requestId)}`, {
    method: 'POST',
    headers: { Authorization: vonageAuthorization(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.status !== 'completed') {
    if ([400, 404, 409, 422].includes(response.status)) fail(400, 'رمز التحقق غير صحيح أو منتهي. اطلب رمزاً جديداً.');
    console.error('Vonage Verify check failed', response.status, result.title || result.detail || result.type || 'unknown');
    fail(503, 'تعذر التحقق من الرمز حالياً. حاول مجدداً.');
  }
}
async function deliverPasswordReset(user, code) {
  if (user.email && process.env.RESEND_API_KEY && process.env.PASSWORD_RESET_FROM) {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: process.env.PASSWORD_RESET_FROM,
        to: [user.email],
        subject: 'رمز استعادة كلمة المرور - امتداد العلم',
        html: `<div dir="rtl" style="font-family:Arial,sans-serif"><h2>استعادة كلمة المرور</h2><p>رمز التحقق الخاص بك:</p><p style="font-size:32px;font-weight:700;letter-spacing:8px">${code}</p><p>ينتهي الرمز خلال 10 دقائق. لا تشاركه مع أي شخص.</p></div>`,
      }),
    });
    if (!response.ok) throw new Error('تعذر إرسال رمز الاستعادة إلى البريد الإلكتروني.');
    return { channel: 'email', destination: user.email.replace(/^(.{2}).*(@.*)$/, '$1***$2') };
  }
  const phone = normalizeJordanPhone(user.phone);
  if (phone && vonagePhoneReady) {
    const providerRequestId = await startVonageVerification(phone);
    return { channel: 'phone', destination: maskedPhone(phone), provider: 'vonage', providerRequestId };
  }
  if (phone && twilioPhoneReady) {
    const destination = `+962${phone.slice(1)}`;
    const form = new URLSearchParams({ To: destination, From: process.env.TWILIO_FROM_NUMBER, Body: `رمز استعادة كلمة المرور في امتداد العلم: ${code}. صالح لمدة 10 دقائق.` });
    const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(process.env.TWILIO_ACCOUNT_SID)}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${process.env.TWILIO_ACCOUNT_SID}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
    });
    if (!response.ok) throw new Error('تعذر إرسال رمز الاستعادة إلى رقم الهاتف.');
    return { channel: 'phone', destination: maskedPhone(phone), provider: 'twilio' };
  }
  if (process.env.NODE_ENV !== 'production') return { channel: 'development', destination: 'local', debugCode: code };
  fail(503, 'خدمة استعادة كلمة المرور غير مفعلة على الخادم بعد. راجع الدعم الفني.');
}
function setSession(res, role, token, expires) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure; SameSite=None' : '; SameSite=Lax';
  res.setHeader('Set-Cookie', `${sessionCookie(role)}=${token}; Path=/; HttpOnly${secure}; Max-Age=${Math.max(0, Math.floor((expires - Date.now()) / 1000))}; Expires=${new Date(expires).toUTCString()}`);
}
function clearSession(res, role) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure; SameSite=None' : '; SameSite=Lax';
  res.setHeader('Set-Cookie', `${sessionCookie(role)}=; Path=/; HttpOnly${secure}; Max-Age=0`);
}
async function getUser(req, role) {
  const database = await connect();
  const token = cookie(req, sessionCookie(role)) || cookie(req, 'mansah_session');
  if (!token) return null;
  const session = await database.collection('sessions').findOne({ token: digest(token), expires: { $gt: Date.now() } });
  if (!session) return null;
  const user = await database.collection('users').findOne({ id: session.user_id });
  if (!user || !portalRoleAllowed(user.role, portalMode())) return null;
  if (user?.status === 'suspended' && Number(user.suspended_until || 0) > 0 && Number(user.suspended_until) <= Date.now()) {
    await database.collection('users').updateOne({ id: user.id, status: 'suspended', suspended_until: { $lte: Date.now() } }, { $set: { status: 'active' }, $unset: { suspended_until: '', suspension_reason: '' } });
    return { ...user, status: 'active', suspended_until: 0, suspension_reason: '' };
  }
  return user;
}
io.use(async (socket, next) => {
  if (databaseMigrationHold) return next(new Error('Database migration maintenance'));
  try {
    if (!validChatOrigin(socket.handshake.headers.origin, socket.request)) return next(new Error('Unauthorized'));
    if (socket.handshake.auth?.groupToken) return next(await groupCalls.authorizeSocket(socket) ? undefined : new Error('Unauthorized'));
    const portal = socket.handshake.auth?.portal;
    if (!['students', 'teachers'].includes(portal)) return next(new Error('Unauthorized'));
    const user = await getUser(socket.request, portal);
    if (!user || user.role !== portal || user.status !== 'active' || user.must_change_password) return next(new Error('Unauthorized'));
    socket.data.userId = user.id;
    next();
  } catch { next(new Error('Unauthorized')); }
});
attachClassroomRelay(io, () => db);
io.on('connection', socket => {
  if (socket.data.groupMember) return;
  socket.join(`chat:${socket.data.userId}`);
  // HTTP remains the authority for writes; sockets only signal clients to refresh.
  const expiry = setTimeout(() => socket.disconnect(true), 3600000);
  socket.on('disconnect', () => clearTimeout(expiry));
});
async function audit(actor, action, target) {
  const created = Date.now();
  await db.collection('audit').insertOne({ id: crypto.randomUUID(), actor, action, target, created });
  const actorUser = actor ? await db.collection('users').findOne({ id: actor }, { projection: { _id: 0, name: 1, role: 1 } }) : null;
  if (!actorUser || actorUser.role === 'admin') return;
  const definitions = {
    'account:created': ['حساب جديد', `أنشأ ${actorUser.name} حساباً جديداً`, 'users'],
    'verification:submitted': ['طلب توثيق جديد', `أرسل ${actorUser.name} طلب توثيق للمراجعة`, 'users'],
    'profile:phone-changed': ['تغيير رقم هاتف', `حدّث ${actorUser.name} رقم التواصل في حسابه`, 'users'],
    'user:self-password-reset': ['استعادة حساب', `استعاد ${actorUser.name} كلمة مرور حسابه`, 'users'],
    'user:google-password-reset': ['استعادة حساب عبر Google', `استعاد ${actorUser.name} حسابه عبر Google`, 'users'],
    'package:create': ['باقة جديدة', `نشر ${actorUser.name} باقة تعليمية جديدة`, 'payments'],
    'package:purchase': ['شراء باقة', `اشترى ${actorUser.name} باقة جديدة`, 'payments'],
    'package:schedule': ['جدولة باقة', `ثبّت ${actorUser.name} مواعيد باقته`, 'bookings'],
    'slot:create': ['موعد جديد', `نشر ${actorUser.name} موعداً جديداً`, 'bookings'],
    'booking:create': ['حجز جديد', `أكّد ${actorUser.name} حجز حصة جديدة`, 'bookings'],
    'booking:cancel': ['إلغاء حجز', `ألغى ${actorUser.name} حجز حصة`, 'bookings'],
    'booking:report': ['شكوى جديدة', `أرسل ${actorUser.name} شكوى عن حصة`, 'reports'],
    'booking:teacher-no-show': ['غياب أستاذ', `سُجّل غياب أستاذ عن حصة`, 'reports'],
    'wallet:topup-request': ['طلب شحن محفظة', `أرسل ${actorUser.name} طلب شحن جديداً للمراجعة`, 'topups'],
    'wallet:paypal-topup': ['شحن محفظة عبر PayPal', `تم شحن محفظة ${actorUser.name} عبر PayPal`, 'topups'],
    'wallet:card-topup': ['شحن محفظة بالبطاقة', `تم شحن محفظة ${actorUser.name} بالبطاقة البنكية`, 'topups'],
    'wallet:card-refund': ['استرداد دفعة بطاقة', `تم تسجيل استرداد دفعة بطاقة لمحفظة ${actorUser.name}`, 'topups'],
    'wallet:paypal-refund': ['استرداد PayPal', `تم تسجيل استرداد أو عكس دفعة PayPal لمحفظة ${actorUser.name}`, 'topups'],
    'wallet:paypal-review': ['مراجعة PayPal مطلوبة', `تم تجميد الصرف والشحن عبر PayPal لمحفظة ${actorUser.name} لحين مطابقة الدفعات والاستردادات`, 'topups'],
    'wallet:paypal-review-resolved': ['تمت مطابقة دفعات PayPal', 'تم تصحيح الرصيد وتوثيق المطابقة وإغلاق مراجعة PayPal', 'topups'],
  };
  const details = definitions[action];
  if (!details) return;
  const notice = { id: crypto.randomUUID(), type: action, title: details[0], body: details[1], view: details[2], actor, target, read_at: 0, created };
  await db.collection('admin_notifications').insertOne(notice);
  void notifyPlatformOwners(db, sendDevicePush, notice).catch(() => console.warn('Owner push delivery unavailable; notification remains in the dashboard.'));
}

async function sendDevicePush(userId, payload, endpoint) {
  if (!pushReady || !userId) return { sent: 0 };
  return deliverDevicePush(db, (...args) => webpush.sendNotification(...args), userId, payload, endpoint);
}

const starterCatalog = educationCatalog;
async function installCoreCatalog() {
  await db.collection('catalog').deleteMany({ kind: { $in: ['group', 'category'] } });
  const created = Date.now();
  await db.collection('catalog').insertMany([
    ...educationGroups.map((item, position) => ({ ...item, kind: 'group', parent_id: '', position, created })),
    ...starterCatalog.map((item, position) => ({ ...item, parent_id: item.parentId, level_subjects: item.levelSubjects, kind: 'category', position, created })),
  ]);
}
async function seedCatalog() {
  const migrationKey = 'structured-curricula-2026-v2';
  const migrated = await db.collection('platform_settings').findOne({ key: migrationKey });
  if (!migrated) {
    if (!await db.collection('catalog').countDocuments({ kind: 'category' })) await installCoreCatalog();
    else {
      for (const [position, group] of educationGroups.entries()) await db.collection('catalog').updateOne({ id: group.id, kind: 'group' }, { $setOnInsert: { ...group, kind: 'group', parent_id: '', position, created: Date.now() } }, { upsert: true });
      for (const item of starterCatalog) await db.collection('catalog').updateOne({ id: item.id, kind: 'category' }, { $set: { parent_id: item.parentId }, $setOnInsert: { level_subjects: item.levelSubjects } });
      await db.collection('catalog').updateMany({ kind: 'category', $or: [{ parent_id: { $exists: false } }, { parent_id: '' }] }, { $set: { parent_id: 'curriculum-other' } });
    }
    await db.collection('platform_settings').updateOne({ key: migrationKey }, { $set: { key: migrationKey, value: { installed_at: Date.now() } } }, { upsert: true });
    return;
  }
  if (!await db.collection('catalog').countDocuments({ kind: 'category' })) await installCoreCatalog();
}
async function categories() {
  const rows = await db.collection('catalog').find({ kind: 'category' }, { projection: { _id: 0 } }).sort({ position: 1, id: 1 }).toArray();
  return rows.map(row => ({ ...row, parentId: row.parentId || row.parent_id || 'curriculum-other', levelSubjects: row.levelSubjects || row.level_subjects || Object.fromEntries((row.levels || []).map(level => [level, row.subjects || []])) }));
}
async function catalogGroups() {
  return db.collection('catalog').find({ kind: 'group' }, { projection: { _id: 0, parent_id: 0, kind: 0 } }).sort({ position: 1, id: 1 }).toArray();
}
async function handleCatalog(user, write, body) {
  if (write) {
    if (user.role !== 'admin') fail(403, 'تعديل التصنيفات متاح للإدارة فقط.');
    const rows = await categories();
    if (['install-core-curricula', 'install-jordan-curriculum'].includes(body.action)) {
      await installCoreCatalog();
      await audit(user.id, 'catalog:install-core-curricula', 'categories');
    } else if (body.action === 'reorder-groups') {
      const groups = await catalogGroups();
      if (!validCatalogOrder(body.ids, groups)) fail(409, 'تغيرت التصنيفات. حدث الصفحة وأعد المحاولة.');
      await Promise.all(body.ids.map((id, position) => db.collection('catalog').updateOne({ id, kind: 'group' }, { $set: { position } })));
      await audit(user.id, 'catalog:reorder', 'groups');
    } else if (body.action === 'reorder') {
      const scope = body.parentId ? rows.filter(row => row.parentId === body.parentId) : rows;
      if (!validCatalogOrder(body.ids, scope)) fail(409, 'تغيرت التصنيفات. حدث الصفحة وأعد المحاولة.');
      await Promise.all(body.ids.map((id, index) => db.collection('catalog').updateOne({ id, kind: 'category' }, { $set: { position: index } })));
      await audit(user.id, 'catalog:reorder', 'categories');
    } else if (body.action === 'save-group') {
      const item = { name: field(body.name, 100), description: field(body.description || '', 300, 0), icon: field(body.icon || '✨', 500, 0) };
      if (body.id) await db.collection('catalog').updateOne({ id: body.id, kind: 'group' }, { $set: item });
      else {
        const groups = await catalogGroups();
        await db.collection('catalog').insertOne({ ...item, id: crypto.randomUUID(), kind: 'group', parent_id: '', position: Math.max(-1, ...groups.map(group => Number(group.position) || 0)) + 1, created: Date.now() });
      }
      await audit(user.id, 'catalog:save-group', body.id || 'new');
    } else if (body.action === 'delete-group') {
      const id = field(body.id, 100);
      await db.collection('catalog').deleteMany({ $or: [{ id, kind: 'group' }, { parent_id: id, kind: 'category' }] });
      await audit(user.id, 'catalog:delete-group', id);
    } else if (body.action === 'delete') {
      await db.collection('catalog').deleteOne({ id: body.id, kind: 'category' });
      await audit(user.id, 'catalog:delete', body.id);
    } else if (body.action === 'save') {
      const list = value => {
        if (!Array.isArray(value) || value.length > 100) fail(400, 'تحقق من المستويات والمواد.');
        return [...new Set(value.map(item => field(item, 100)))];
      };
      const levels = list(body.levels);
      const directSubjects = list(body.subjects);
      const rawLevelSubjects = body.levelSubjects && typeof body.levelSubjects === 'object' && !Array.isArray(body.levelSubjects) ? body.levelSubjects : {};
      const levelSubjects = Object.fromEntries(levels.map(level => [level, list(rawLevelSubjects[level] || directSubjects)]));
      const subjects = levels.length ? [...new Set(Object.values(levelSubjects).flat())] : directSubjects;
      const fallbackGroup = (await catalogGroups())[0]?.id || 'curriculum-other';
      const parentId = field(body.parentId || fallbackGroup, 100);
      if (!await db.collection('catalog').findOne({ id: parentId, kind: 'group' })) fail(400, 'اختر منهاجاً صحيحاً لهذه المرحلة.');
      const item = { parentId, parent_id: parentId, name: field(body.name, 100), description: field(body.description || '', 300, 0), icon: field(body.icon || '', 500, 0), levels, subjects, levelSubjects, level_subjects: levelSubjects };
      if (body.id) await db.collection('catalog').updateOne({ id: body.id, kind: 'category' }, { $set: item });
      else await db.collection('catalog').insertOne({ ...item, id: crypto.randomUUID(), kind: 'category', position: Math.max(-1, ...rows.map(row => Number(row.position) || 0)) + 1, created: Date.now() });
    } else fail(400, 'عملية غير صحيحة.');
  }
  return { groups: await catalogGroups(), categories: await categories() };
}

async function bookingRows(filter = {}, limit = 500) {
  const bookings = await db.collection('bookings').find(filter, { projection: { _id: 0 } }).sort({ created: -1 }).limit(limit).toArray();
  return enrichBookings(bookings);
}
async function releaseCompletedPackageIfFinished(packagePurchaseId, now = Date.now()) {
  if (!packagePurchaseId) return false;
  const packageBookings = await db.collection('bookings').find({ package_purchase_id: packagePurchaseId }, { projection: { _id: 0, status: 1 } }).toArray();
  if (!packageBookings.length || !packageBookings.every(item => ['completed', 'cancelled'].includes(item.status))) return false;
  await db.collection('bookings').updateMany({ package_purchase_id: packagePurchaseId, status: 'completed' }, { $set: { payout_status: 'released', payout_released_at: now }, $unset: { payout_hold_reason: '' } });
  await db.collection('package_purchases').updateOne({ id: packagePurchaseId }, { $set: { status: 'completed', completed_at: now, updated: now } });
  return true;
}
async function finalizeEndedBookings(filter = {}) {
  const now = Date.now();
  const candidates = await db.collection('bookings').find({ ...filter, status: 'confirmed', start: { $lte: now } }, { projection: { _id: 0 } }).limit(500).toArray();
  for (const booking of candidates) {
    const graceEnd = Number(booking.start || 0) + Number(booking.minutes || 0) * 60000 + 5 * 60000;
    if (!Number(booking.start) || !Number(booking.minutes) || graceEnd > now) continue;
    const teacherJoined = Number(booking.teacher_joined_at || 0) > 0;
    const studentJoined = Number(booking.student_joined_at || 0) > 0;
    const bothJoined = teacherJoined && studentJoined;
    const packageStudentAbsent = Boolean((booking.package_purchase_id || booking.is_free_trial) && teacherJoined && !studentJoined);
    if (!bothJoined && !packageStudentAbsent) continue;
    await db.collection('bookings').updateOne(
      { id: booking.id, status: 'confirmed' },
      { $set: { status: 'completed', completed_at: now, attendance_result: packageStudentAbsent ? 'student_absent' : 'attended', payout_status: booking.package_purchase_id ? 'held' : booking.payout_status === 'held' ? 'held' : 'released', room: random() } },
    );
    if (booking.package_purchase_id) await releaseCompletedPackageIfFinished(booking.package_purchase_id, now);
  }
}
async function ensureAutomaticNoShowReports(bookings) {
  const now = Date.now();
  const missing = bookings.filter(row => row.status === 'confirmed' && Number(row.start) + 10 * 60000 <= now && !Number(row.teacher_joined_at || 0) && Number(row.student_joined_at || 0) > 0);
  for (const row of missing) {
    const reportId = `auto-no-show:${row.id}`;
    const result = await db.collection('lesson_reports').updateOne(
      { id: reportId },
      { $setOnInsert: { id: reportId, booking_id: row.id, reporter_id: row.student_id, teacher_id: row.teacher_id, category: 'teacher_absent', note: 'تجاوز الأستاذ 10 دقائق من بداية الحصة دون الدخول.', status: 'pending', automatic: true, created: now, evidence: { lesson_start: Number(row.start), teacher_joined_at: 0, student_joined_at: Number(row.student_joined_at || 0) } } },
      { upsert: true },
    );
    if (result.upsertedCount) {
      if (row.is_free_trial) {
        await db.collection('bookings').updateOne({ id: row.id, status: 'confirmed' }, { $set: { status: 'cancelled', cancelled_at: now, cancelled_by: 'system', cancellation_reason: 'teacher_absent', payout_status: 'forfeited', room: random() } });
        await releaseFreeTrial(db, row);
      } else if (row.package_purchase_id) {
        const refund = Math.max(0, Number(row.price || 0));
        const transactionId = `package-teacher-absence:${row.id}`;
        const transaction = await db.collection('wallet_transactions').updateOne({ id: transactionId }, { $setOnInsert: { id: transactionId, user_id: row.student_id, type: 'package_teacher_absence_refund', amount: refund, reference: `booking:${row.id}`, created: now } }, { upsert: true });
        if (transaction.upsertedCount && refund) {
          await walletAccount(row.student_id);
          await db.collection('wallet_accounts').updateOne({ user_id: row.student_id }, { $inc: { balance: refund }, $set: { updated: now } });
          await db.collection('package_purchases').updateOne({ id: row.package_purchase_id }, { $inc: { refunded_amount: refund }, $set: { updated: now } });
        }
        await db.collection('bookings').updateOne({ id: row.id, status: 'confirmed' }, { $set: { status: 'cancelled', cancelled_at: now, cancelled_by: 'system', cancellation_reason: 'teacher_absent', refund_amount: refund, payout_status: 'forfeited', payout_hold_reason: `report:${reportId}`, room: random() } });
        await releaseCompletedPackageIfFinished(row.package_purchase_id, now);
      } else await db.collection('bookings').updateOne({ id: row.id, status: 'confirmed' }, { $set: { payout_status: 'held', payout_hold_reason: `report:${reportId}` } });
    }
  }
}
async function enrichBookings(bookings) {
  const slotIds = [...new Set(bookings.map(b => b.slot_id))];
  const slots = await db.collection('slots').find({ id: { $in: slotIds } }, { projection: { _id: 0 } }).toArray();
  const slotMap = new Map(slots.map(s => [s.id, s]));
  const userIds = [...new Set(slots.flatMap(s => [s.teacher_id]).concat(bookings.map(b => b.student_id)))];
  const users = await db.collection('users').find({ id: { $in: userIds } }, { projection: { _id: 0, id: 1, name: 1, phone: 1, verification: 1, bio: 1, subject: 1, commission_exempt: 1 } }).toArray();
  const userMap = new Map(users.map(u => [u.id, u]));
  const ratings = await db.collection('ratings').find({ booking_id: { $in: bookings.map(row => row.id) } }, { projection: { _id: 0, booking_id: 1, rating: 1 } }).toArray();
  const ratingMap = new Map(ratings.map(row => [row.booking_id, Number(row.rating)]));
  return bookings.map(b => {
    const s = slotMap.get(b.slot_id) || {};
    const teacher = userMap.get(s.teacher_id) || {};
    const student = userMap.get(b.student_id) || {};
    const { room: _room, ...safeBooking } = b;
    const teacherPhone = teacher.phone || parseVerification(teacher.verification).phone || '';
    const studentPhone = student.phone || parseVerification(student.verification).phone || '';
    return { ...s, ...safeBooking, start: Number(b.start || s.start || 0), minutes: Number(b.minutes || s.minutes || 0), price: Number(b.price ?? s.price ?? 0), subject: b.subject || s.subject || '', commission_percent: b.commission_percent ?? teacherCommission(teacher), teacher_id: s.teacher_id, teacher_name: teacher.name || '', teacher_phone: teacherPhone, student_name: student.name || '', student_phone: studentPhone, bio: teacher.bio || '', teacher_subjects: teacher.subject || '', student_rating: ratingMap.get(b.id) || 0 };
  });
}
function bookingPresence(row, now = Date.now()) {
  return {
    bookingId: row.id,
    teacher_present_until: Number(row.teacher_present_until || 0),
    student_present_until: Number(row.student_present_until || 0),
    teacherPeerId: Number(row.teacher_present_until || 0) > now ? row.teacher_peer_id || null : null,
    studentPeerId: Number(row.student_present_until || 0) > now ? row.student_peer_id || null : null,
    teacher_last_seen_at: Number(row.teacher_last_seen_at || 0),
    student_last_seen_at: Number(row.student_last_seen_at || 0),
    updatedAt: now,
  };
}
async function walletBalance(userId) {
  return Number((await walletAccount(userId))?.balance || 0);
}
async function walletAccount(userId) {
  let account = await db.collection('wallet_accounts').findOne({ user_id: userId });
  if (!account) {
    const transactions = await db.collection('wallet_transactions').find({ user_id: userId }).toArray();
    const balance = transactions.reduce((sum, row) => sum + Number(row.amount || 0), 0);
    await db.collection('wallet_accounts').updateOne({ user_id: userId }, { $setOnInsert: { user_id: userId, balance, updated: Date.now() } }, { upsert: true });
    account = await db.collection('wallet_accounts').findOne({ user_id: userId });
  }
  return account;
}

app.all('/api/auth/:action', async (req, res, next) => {
  try {
    await connect();
    const action = req.params.action;
    const body = req.body || {};
    const requestedRole = req.query.portal || body.role;
    if (action === 'me') {
      let account = await getUser(req, requestedRole);
      if (account && requestedRole && account.role !== requestedRole) account = null;
      if (!account && req.query.discover === '1' && requestedRole !== 'admin' && portalMode() !== 'owner') {
        for (const role of ['students', 'teachers']) {
          const candidate = await getUser(req, role);
          if (candidate?.role === role) { account = candidate; break; }
        }
      }
      if (account) {
        const token = cookie(req, sessionCookie(account.role)) || cookie(req, 'mansah_session');
        if (token) {
          const expires = Date.now() + (account.role === 'admin' ? 7 : 365) * 86400000;
          try {
            const renewed = await db.collection('sessions').updateOne({ token: digest(token), user_id: account.id, expires: { $gt: Date.now() } }, { $set: { expires } });
            if (renewed.modifiedCount) setSession(res, account.role, token, expires);
          } catch (error) {
            // The existing session was already authenticated and is unexpired.
            // An Atlas storage limit must not turn renewal into a login outage.
            if (!/over your space quota|Writes are blocked on your cluster/i.test(error.message || '')) throw error;
            console.warn('Session renewal deferred: database storage quota');
          }
        }
      }
      const visible = publicUser(account);
      if (account?.role === 'teachers') Object.assign(visible, (await teacherRatingMap([account.id])).get(account.id));
      return res.json({ user: visible });
    }
    if (action === 'logout') {
      const token = cookie(req, sessionCookie(requestedRole));
      if (token) await db.collection('sessions').deleteOne({ token: digest(token) });
      clearSession(res, requestedRole);
      return res.json({ user: null });
    }
    if (action === 'forgot-password') {
      const role = body.role;
      if (!['admin', 'teachers', 'students'].includes(role)) fail(400, 'القسم غير صحيح.');
      const identifier = field(body.identifier || body.email || body.phone, 254).toLowerCase();
      const phone = normalizeJordanPhone(identifier);
      const user = await db.collection('users').findOne({ role, ...(phone ? { phone: { $in: [phone, `+962${phone.slice(1)}`, `962${phone.slice(1)}`] } } : { email: identifier }) });
      const generic = { ok: true, message: 'إذا كانت البيانات مرتبطة بحساب، سيصلك رمز الاستعادة الآن.' };
      if (!user) return res.json(generic);
      const recent = await db.collection('password_resets').countDocuments({ user_id: user.id, created: { $gt: Date.now() - 15 * 60000 } });
      if (recent >= 3) fail(429, 'تم إرسال عدة رموز مؤخراً. انتظر 15 دقيقة ثم حاول مجدداً.');
      const code = String(crypto.randomInt(100000, 1000000));
      const resetId = crypto.randomUUID();
      const delivery = await deliverPasswordReset(user, code);
      await db.collection('password_resets').insertOne({ id: resetId, user_id: user.id, role, provider: delivery.provider || 'local', provider_request_id: delivery.providerRequestId || '', code_hash: delivery.provider === 'vonage' ? '' : digest(`${resetId}:${code}:${process.env.PASSWORD_RESET_SECRET || OWNER_SETUP_TOKEN}`), attempts: 0, created: Date.now(), expires_at: new Date(Date.now() + 10 * 60000), used_at: 0 });
      return res.json({ ...generic, resetId, channel: delivery.channel, destination: delivery.destination, ...(delivery.debugCode ? { debugCode: delivery.debugCode } : {}) });
    }
    if (action === 'reset-password') {
      const role = body.role;
      if (!['admin', 'teachers', 'students'].includes(role)) fail(400, 'القسم غير صحيح.');
      const resetId = field(body.resetId, 100), code = field(body.code, 6, 6), password = field(body.password, 128, 12);
      if (!/^\d{6}$/.test(code)) fail(400, 'رمز التحقق يجب أن يتكون من 6 أرقام.');
      const reset = await db.collection('password_resets').findOne({ id: resetId, role, used_at: 0 });
      if (!reset || new Date(reset.expires_at).getTime() <= Date.now()) fail(400, 'رمز الاستعادة منتهي أو غير صالح. اطلب رمزاً جديداً.');
      if (Number(reset.attempts || 0) >= 5) fail(429, 'تم تجاوز عدد المحاولات. اطلب رمزاً جديداً.');
      if (reset.provider === 'vonage') {
        try { await checkVonageVerification(reset.provider_request_id, code); }
        catch (error) {
          await db.collection('password_resets').updateOne({ id: resetId }, { $inc: { attempts: 1 } });
          throw error;
        }
      } else {
        const expected = digest(`${resetId}:${code}:${process.env.PASSWORD_RESET_SECRET || OWNER_SETUP_TOKEN}`);
        if (!equal(expected, reset.code_hash)) {
          await db.collection('password_resets').updateOne({ id: resetId }, { $inc: { attempts: 1 } });
          fail(400, 'رمز التحقق غير صحيح.');
        }
      }
      await db.collection('users').updateOne({ id: reset.user_id, role }, { $set: { password: passwordHash(password), must_change_password: 0, password_changed_at: Date.now() }, $unset: { temporary_password_expires: '' } });
      await db.collection('password_resets').updateOne({ id: resetId, used_at: 0 }, { $set: { used_at: Date.now() } });
      await db.collection('sessions').deleteMany({ user_id: reset.user_id });
      await audit(reset.user_id, 'user:self-password-reset', reset.user_id);
      return res.json({ ok: true });
    }
    if (action === 'google-reset-password') {
      const role = body.role;
      if (!['admin', 'teachers', 'students'].includes(role)) fail(400, 'القسم غير صحيح.');
      const google = await googleIdentity(body.credential);
      const password = field(body.password, 128, 12);
      const user = await db.collection('users').findOne({ email: google.email, role });
      if (!user) fail(404, 'لا يوجد حساب في هذا القسم مرتبط ببريد Google الذي اخترته.');
      const changedAt = Date.now();
      await db.collection('users').updateOne({ id: user.id, role }, {
        $set: {
          password: passwordHash(password),
          must_change_password: 0,
          password_changed_at: changedAt,
          email_verified: 1,
          google_sub: google.sub,
          auth_provider: 'google',
        },
        $unset: { temporary_password_expires: '' },
      });
      await db.collection('password_resets').updateMany({ user_id: user.id, used_at: 0 }, { $set: { used_at: changedAt } });
      await db.collection('sessions').deleteMany({ user_id: user.id });
      await audit(user.id, 'user:google-password-reset', user.id);
      return res.json({ ok: true });
    }
    if (!['login', 'register', 'setup', 'google'].includes(action)) fail(404, 'الطلب غير موجود.');
    const google = action === 'google' ? await googleIdentity(body.credential) : null;
    const email = google?.email || field(body.email, 254).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'البريد الإلكتروني غير صحيح.');
    const password = action === 'google' ? '' : field(body.password, 128, 12);
    const role = body.role;
    if (!['admin', 'teachers', 'students'].includes(role)) fail(400, 'القسم غير صحيح.');
    let user;
    let accountCreated = false;
    if (action === 'login') {
      user = await db.collection('users').findOne({ email });
      const hash = passwordHash(password, user?.password?.split(':')[0] || 'missing-account-salt');
      if (!user || user.role !== role || !equal(hash, user.password)) fail(401, 'بيانات الدخول غير صحيحة لهذا القسم.');
      user = await restoreExpiredSuspension(user);
      if (user.status === 'suspended') fail(403, 'الحساب موقوف. راجع الإدارة.');
    } else if (action === 'google') {
      user = await db.collection('users').findOne({ email });
      if (user && user.role !== role) fail(409, 'هذا البريد مرتبط بقسم مختلف.');
      if (!user) {
        if (body.loginOnly === true) fail(404, 'لا يوجد حساب مرتبط بهذا البريد في هذا القسم. أنشئ حساباً جديداً أولاً.');
        if (role === 'admin') fail(403, 'تسجيل Google غير متاح للإدارة.');
        const verification = registrationProfile(body, role);
        verification.phone = normalizeJordanPhone(verification.phone);
        user = { id: crypto.randomUUID(), email, name: [verification.first_name, verification.father_name, verification.family_name].join(' '), role, status: role === 'teachers' ? 'pending' : 'active', password: passwordHash(random()), subject: '', bio: role === 'teachers' ? verification.professional_bio : '', phone: verification.phone, verification, auth_provider: 'google', email_verified: 1, google_sub: google.sub, created: Date.now(), must_change_password: 0 };
        if (user.role === 'students') user.free_trial_granted_at = Date.now();
        try { await db.collection('users').insertOne(user); } catch { fail(409, 'البريد مستخدم مسبقاً.'); }
        accountCreated = true;
      } else {
        await db.collection('users').updateOne({ id: user.id }, { $set: { auth_provider: 'google', email_verified: 1, google_sub: google.sub } });
        user = { ...user, auth_provider: 'google', email_verified: 1, google_sub: google.sub };
      }
      user = await restoreExpiredSuspension(user);
      if (user.status === 'suspended') fail(403, 'الحساب موقوف. راجع الإدارة.');
    } else {
      if (action === 'setup') {
        if (String(body.token || '') !== OWNER_SETUP_TOKEN || role !== 'admin') fail(403, 'رابط تهيئة الإدارة غير صالح.');
        if (await db.collection('users').findOne({ role: 'admin' })) fail(409, 'تم إنشاء حساب الإدارة مسبقاً. سجل الدخول.');
      } else if (role === 'admin') fail(403, 'إنشاء حساب إدارة غير متاح للعامة.');
      const verification = role === 'admin' ? {} : registrationProfile(body, role);
      user = { id: role === 'admin' ? 'platform-owner' : crypto.randomUUID(), email, name: role === 'admin' ? field(body.name, 100) : [verification.first_name, verification.father_name, verification.family_name].join(' '), role, status: role === 'teachers' ? 'pending' : 'active', password: passwordHash(password), subject: '', bio: role === 'teachers' ? verification.professional_bio : '', phone: verification.phone || '', verification, auth_provider: 'password', email_verified: 0, created: Date.now(), must_change_password: 0 };
      if (user.role === 'students') user.free_trial_granted_at = Date.now();
        try { await db.collection('users').insertOne(user); } catch { fail(409, 'البريد مستخدم مسبقاً أو حساب الإدارة موجود.'); }
      accountCreated = true;
    }
    if (accountCreated) await audit(user.id, 'account:created', user.id);
    const token = random();
    const expires = Date.now() + (role === 'admin' ? 7 : 365) * 86400000;
    await db.collection('sessions').deleteMany({ expires: { $lt: Date.now() } });
    await db.collection('sessions').insertOne({ token: digest(token), user_id: user.id, expires });
    setSession(res, role, token, expires);
    res.json({ user: publicUser(user) });
  } catch (error) { next(error); }
});

app.get('/api/media/avatar/:userId', async (req, res, next) => {
  try {
    await connect(); const teacher = await db.collection('users').findOne({ id: req.params.userId, role: 'teachers', status: 'active' }, { projection: { id: 1 } });
    if (!teacher) fail(404, 'الصورة غير موجودة.');
    const file = await db.collection('verification_files').findOne({ user_id: teacher.id, kind: 'avatar' }, { projection: { _id: 0 } }); if (!file) fail(404, 'الصورة غير موجودة.');
    res.set(attachmentHeaders({ ...file, preview_type: file.content_type }, true)); const stream = verificationBytes(db).read(file.id); res.once('close', () => stream.destroy()); stream.on('error', () => res.destroy()); stream.pipe(res);
  } catch (error) { next(error); }
});

app.all('/api/:portal/*path', async (req, res, next) => {
  try {
    await connect();
    const portal = req.params.portal;
    const path = Array.isArray(req.params.path) ? req.params.path.join('/') : req.params.path;
    const write = req.method !== 'GET';
    const body = req.body || {};
    const user = await getUser(req, portal);
    if (!user) fail(401, 'يلزم تسجيل الدخول.');
    if (portal !== user.role) fail(403, 'هذا القسم غير متاح لحسابك.');
    if (user.status === 'suspended') fail(403, 'الحساب موقوف.');

    if (await servePaypalWallet(req, res, { db, user, path, validOrigin: validChatOrigin(req.headers.origin) })) return;
    if (await serveCardWallet(req, res, { db, user, path, validOrigin: validChatOrigin(req.headers.origin), walletAccount, audit })) return;

    if (path === 'video/ice' && !write && ['teachers', 'students'].includes(user.role)) {
      res.setHeader('Cache-Control', 'private, no-store');
      return res.json(await videoIce());
    }

    if (await serveVerificationFile(req, res, { db, user, path })) return;
    if (/^bookings\/[^/]+\/files/.test(path) && write && !validChatOrigin(req.headers.origin, req)) fail(403, 'مصدر الطلب غير صالح.');
    if (await serveLessonFile(req, res, { db, user, path, ...(attachmentBytes ? { bytes: attachmentBytes } : {}) })) return;
    if (await serveWalletTopup(req, res, { db, user, path, ...(topupProofBytes ? { bytes: topupProofBytes } : {}), onSubmitted: topup => audit(user.id, 'wallet:topup-request', topup.id) })) return;
    if (path === 'verification/status' && !write && user.role === 'teachers') return res.json({ user: publicUser(user), files: await db.collection('verification_files').find({ user_id: user.id }, { projection: { _id: 0, declared_type: 0 } }).toArray() });
    if (path === 'verification/submit' && write && user.role === 'teachers') {
      const files = await db.collection('verification_files').find({ user_id: user.id }, { projection: { _id: 0 } }).toArray();
      if (!files.some(file => file.kind === 'intro_video') || !files.some(file => file.kind === 'credential')) fail(400, 'أكمل فيديو التحقق والمستند الداعم قبل إرسال الطلب.');
      const verification = { ...parseVerification(user.verification), verification_status: 'submitted', submitted_at: Date.now(), reviewed_at: 0, rejection_reason: '' };
      await db.collection('users').updateOne({ id: user.id }, { $set: { verification } });
      await audit(user.id, 'verification:submitted', user.id);
      return res.json({ user: publicUser({ ...user, verification }) });
    }

    if (path === 'profile') {
      if (write) {
        const requestedPhone = body.phone === undefined ? user.phone || '' : normalizeJordanPhone(body.phone);
        if (body.phone !== undefined && !requestedPhone) fail(400, 'أدخل رقم هاتف صحيحاً مع رمز الدولة.');
        const currentPhone = normalizeJordanPhone(user.phone || '');
        const phoneChanged = body.phone !== undefined && requestedPhone !== currentPhone;
        let verification = parseVerification(user.verification);
        if (phoneChanged) {
          verification = { ...verification, phone: requestedPhone };
          delete verification.phone_verified_at;
          delete verification.phone_verification_status;
        }
        const profile = { name: field(body.name, 100), subject: field(body.subject || '', 4000, 0), bio: field(body.bio || '', 2000, 0), academic_level: field(body.academic_level || '', 100, 0), phone: requestedPhone, verification };
        if (body.custom_packages !== undefined) profile.custom_packages = serializeCustomPackages(body.custom_packages);
        await db.collection('users').updateOne({ id: user.id }, { $set: profile });
        if (phoneChanged) await audit(user.id, 'profile:phone-changed', user.id);
      }
      const account = await db.collection('users').findOne({ id: user.id });
      const visible = publicUser(account);
      if (account?.role === 'teachers') Object.assign(visible, (await teacherRatingMap([account.id])).get(account.id));
      return res.json({ user: visible });
    }
    if (path === 'password' && write) {
      const old = field(body.current, 128, 12), nextPass = field(body.password, 128, 12);
      if (!equal(passwordHash(old, user.password.split(':')[0]), user.password)) fail(400, 'كلمة المرور الحالية غير صحيحة.');
      await db.collection('users').updateOne({ id: user.id }, { $set: { password: passwordHash(nextPass), must_change_password: 0 }, $unset: { temporary_password_expires: '' } });
      await db.collection('sessions').deleteMany({ user_id: user.id });
      return res.json({ ok: true });
    }
    if (user.status !== 'active') fail(403, 'هذا الحساب بانتظار موافقة الإدارة.');
    if (path === 'native-calls/register' && req.method === 'POST') {
      if (!req.headers.origin || !validChatOrigin(req.headers.origin, req) || !req.is('application/json') || !['students', 'teachers'].includes(user.role)) fail(403, 'مصدر الطلب غير صالح.');
      const device = nativeCallDevice(body);
      if (!device) fail(400, 'اشتراك المكالمات غير صالح.');
      if (!nativeCallPush[device.platform]) return res.json({ enabled: false });
      const token = cookie(req, sessionCookie(portal)) || cookie(req, 'mansah_session');
      await db.collection('native_call_devices').updateOne(
        { platform: device.platform, token: device.token },
        { $set: { ...device, user_id: user.id, session_token: digest(token), updated_at: new Date() } },
        { upsert: true },
      );
      return res.json({ enabled: true });
    }
    if (path === 'free-trial') {
      if (user.role === 'students' && !write) return res.json(await freeTrialStatus(db, user.id));
      if (user.role !== 'teachers') fail(403, 'هذا الخيار متاح للأساتذة فقط.');
      if (write) {
        if (!validChatOrigin(req.headers.origin, req) || typeof body.enabled !== 'boolean') fail(400, 'اختر تفعيل الحصة المجانية أو إيقافها.');
        await db.collection('users').updateOne({ id: user.id, role: 'teachers' }, { $set: { free_trial_enabled: body.enabled } });
        io.emit('availability:changed', {});
      }
      return res.json({ user: publicUser(await db.collection('users').findOne({ id: user.id })) });
    }
    if (path.startsWith('push/') && write && (!validChatOrigin(req.headers.origin, req) || !req.is('application/json'))) fail(403, 'مصدر الطلب غير صالح.');
    if (path === 'push/subscribe' && write) {
      if (!pushReady) fail(503, 'تعذر تفعيل تنبيهات الهاتف مؤقتًا. أعد المحاولة.');
      if (!validChatOrigin(req.headers.origin, req)) fail(403, 'مصدر الطلب غير صالح.');
      const subscription = body.subscription;
      const endpoint = field(subscription?.endpoint || '', 2000);
      const p256dh = field(subscription?.keys?.p256dh || '', 500);
      const auth = field(subscription?.keys?.auth || '', 500);
      if (!validPushSubscription(subscription)) fail(400, 'اشتراك الإشعارات غير صالح.');
      await db.collection('push_subscriptions').updateOne({ endpoint }, { $set: { endpoint, user_id: user.id, portal: user.role, vapid_key: VAPID_PUBLIC_KEY, subscription: { endpoint, expirationTime: subscription.expirationTime || null, keys: { p256dh, auth } }, updated: Date.now() } }, { upsert: true });
      return res.json({ ok: true });
    }
    if (path === 'push/status' && write) {
      const endpoint = field(body.endpoint || '', 2000);
      const subscription = await db.collection('push_subscriptions').findOne({ endpoint, user_id: user.id });
      return res.json({ enabled: pushReady && Boolean(subscription && (!subscription.vapid_key || subscription.vapid_key === VAPID_PUBLIC_KEY)) });
    }
    if (path === 'push/test' && write) {
      if (!validChatOrigin(req.headers.origin, req)) fail(403, 'مصدر الطلب غير صالح.');
      const endpoint = field(body.endpoint || '', 2000);
      const result = await sendDevicePush(user.id, { title: 'التنبيهات جاهزة', body: 'تم تفعيل تنبيهات امتداد العلم على هذا الجهاز.', tag: `test-${user.id}`, url: user.role === 'admin' ? '/owner?view=bookings' : `/${user.role}` }, endpoint);
      if (!result.sent) fail(503, 'تعذر إرسال الإشعار التجريبي. أعد تفعيل التنبيهات وحاول مجددًا.');
      return res.json({ ok: true });
    }
    if (path === 'push/unsubscribe' && write) {
      await db.collection('push_subscriptions').deleteMany({ user_id: user.id, ...(body.endpoint ? { endpoint: field(body.endpoint, 2000) } : {}) });
      return res.json({ ok: true });
    }
    if (path.startsWith('chat/')) {
      if (!validChatOrigin(req.headers.origin, req)) fail(403, 'مصدر الطلب غير صالح.');
      if (await serveChatAttachment(req, res, { db, user, path, ...(attachmentBytes ? { bytes: attachmentBytes } : {}) })) return;
      const result = await handleChat({ store: mongoChatStore(db), user, path, write, body, query: req.query });
      for (const userId of result.notify) {
        if (path.endsWith('/typing')) io.to(`chat:${userId}`).emit('chat:typing', { threadId: path.split('/')[2], authorId: user.id, active: body.active === true });
        else io.to(`chat:${userId}`).emit('chat:changed', { threadId: path === 'chat/settings' ? null : result.threadId || path.split('/')[2] || null });
      }
      if (path.endsWith('/messages') && write) void Promise.all(result.notify.filter(userId => userId !== user.id).map(userId => sendDevicePush(userId, { title: user.name, body: field(body.body || 'أرسل لك رسالة جديدة', 180, 0) || 'أرسل لك ملفاً جديداً', tag: result.threadId || 'chat', url: `${user.role === 'teachers' ? 'students' : 'teachers'}?view=messages` })));
      return res.json(result.data);
    }
    if (path === 'catalog') return res.json(await handleCatalog(user, write, body));
    if (/^teachers\/[^/]+\/profile$/.test(path) && !write && user.role === 'students') {
      const teacherId = path.split('/')[1];
      const teacher = await db.collection('users').findOne({ id: teacherId, role: 'teachers', status: 'active' }, { projection: { _id: 0, password: 0 } });
      if (!teacher) fail(404, 'ملف الأستاذ غير موجود.');
      const rating = (await teacherRatingMap([teacherId])).get(teacherId) || { teacher_rating: null, teacher_rating_count: 0 };
      const reviews = await db.collection('ratings').find({ teacher_id: teacherId, review: { $exists: true, $ne: '' } }, { projection: { _id: 0, rating: 1, review: 1, student_id: 1, created: 1 } }).sort({ created: -1 }).limit(30).toArray();
      const students = await db.collection('users').find({ id: { $in: [...new Set(reviews.map(review => review.student_id))] } }, { projection: { _id: 0, id: 1, name: 1 } }).toArray();
      const names = new Map(students.map(student => [student.id, student.name]));
      const hasBooking = Boolean(await db.collection('slots').findOne({ teacher_id: teacherId, id: { $in: (await db.collection('bookings').find({ student_id: user.id }, { projection: { slot_id: 1 } }).toArray()).map(row => row.slot_id) } }));
      return res.json({ teacher: { ...publicUser(teacher), ...rating, phone: hasBooking ? teacher.phone || '' : '' }, reviews: reviews.map(review => ({ rating: Number(review.rating), review: review.review, created: Number(review.created), student_name: (names.get(review.student_id) || 'طالب').split(' ')[0] })) });
    }
    if (path === 'reports' && user.role === 'admin' && !write) {
      const reports = await db.collection('lesson_reports').find({}, { projection: { _id: 0 } }).sort({ created: -1 }).limit(500).toArray();
      const bookingDocs = await db.collection('bookings').find({ id: { $in: reports.map(report => report.booking_id) } }, { projection: { _id: 0 } }).toArray();
      const enriched = await enrichBookings(bookingDocs);
      const bookingMap = new Map(enriched.map(booking => [booking.id, booking]));
      return res.json({ reports: reports.map(report => ({ ...report, booking: bookingMap.get(report.booking_id) || null })) });
    }
    if (/^reports\/[^/]+\/resolve$/.test(path) && user.role === 'admin' && write) {
      const reportId = path.split('/')[1];
      const report = await db.collection('lesson_reports').findOne({ id: reportId, status: 'pending' });
      if (!report) fail(404, 'الشكوى غير موجودة أو تمت مراجعتها مسبقاً.');
      const resolution = body.resolution === 'upheld' ? 'upheld' : body.resolution === 'dismissed' ? 'dismissed' : '';
      if (!resolution) fail(400, 'اختر نتيجة صحيحة لمراجعة الشكوى.');
      const action = ['none', 'warning', 'suspend_7d', 'suspend_30d', 'ban'].includes(body.action) ? body.action : 'none';
      const booking = await db.collection('bookings').findOne({ id: report.booking_id });
      if (!booking) fail(404, 'الحصة المرتبطة بالشكوى غير موجودة.');
      const now = Date.now();
      await db.collection('lesson_reports').updateOne({ id: reportId, status: 'pending' }, { $set: { status: resolution, action, owner_note: field(body.note || '', 2000, 0), resolved_at: now, resolved_by: user.id } });
      await db.collection('bookings').updateOne({ id: booking.id }, { $set: { payout_status: resolution === 'dismissed' ? 'released' : 'forfeited', payout_reviewed_at: now } });
      if (resolution === 'upheld') {
        const teacherId = (await db.collection('slots').findOne({ id: booking.slot_id }))?.teacher_id;
        if (teacherId && action !== 'none') {
          const update = action === 'warning'
            ? { $inc: { moderation_warnings: 1 }, $set: { last_warning_at: now } }
            : { $set: { status: 'suspended', suspended_until: action === 'ban' ? 0 : now + (action === 'suspend_30d' ? 30 : 7) * 86400000, suspension_reason: `شكوى حصة مثبتة: ${reportId}` } };
          await db.collection('users').updateOne({ id: teacherId, role: 'teachers' }, update);
          await db.collection('sessions').deleteMany({ user_id: teacherId });
        }
      }
      await audit(user.id, `report:${resolution}:${action}`, reportId);
      return res.json({ ok: true });
    }
    if (path === 'payments' && !write && ['admin', 'teachers'].includes(user.role)) {
      await finalizeEndedBookings();
      const range = paymentRange(req.query);
      const slots = await db.collection('slots').find({ start: { $gte: range.from, $lt: range.until }, ...(user.role === 'teachers' ? { teacher_id: user.id } : {}) }, { projection: { id: 1 } }).toArray();
      const bookings = await db.collection('bookings').find({ slot_id: { $in: slots.map(slot => slot.id) }, $or: [{ status: 'completed' }, { status: 'cancelled', teacher_compensation: { $gt: 0 } }] }, { projection: { _id: 0 } }).toArray();
      const pendingPackages = await db.collection('package_purchases').find({ status: { $in: ['active', 'scheduled', 'exhausted'] }, expires_at: { $gt: Date.now() }, ...(user.role === 'teachers' ? { teacher_id: user.id } : {}) }, { projection: { _id: 0, teacher_id: 1, teacher_name: 1, package_name: 1, price: 1, refunded_amount: 1, lesson_count: 1, remaining_lessons: 1, created: 1 } }).toArray();
      const report = paymentSummary(await enrichBookings(bookings), range, user.role === 'teachers' ? teacherCommission(user) : process.env.PLATFORM_COMMISSION_PERCENT || 10);
      if (user.role === 'admin') {
        const accounts = await db.collection('users').find({ role: 'teachers', status: { $ne: 'suspended' } }, { projection: { _id: 0, id: 1, name: 1 } }).sort({ name: 1 }).toArray();
        const completedByTeacher = new Map(report.teachers.map(item => [item.id, item]));
        const pendingByTeacher = new Map();
        for (const item of pendingPackages) pendingByTeacher.set(item.teacher_id, (pendingByTeacher.get(item.teacher_id) || 0) + Math.max(0, Number(item.price || 0) - Number(item.refunded_amount || 0)));
        const empty = { gross: 0, fee: 0, net: 0, held: 0, forfeited: 0, collected: 0, uncollected: 0, minutes: 0, lessons: 0, averageHourly: 0 };
        report.teachers = accounts.map(account => ({ ...empty, ...(completedByTeacher.get(account.id) || {}), id: account.id, name: account.name, packagePending: pendingByTeacher.get(account.id) || 0 }));
      }
      return res.json({ ...report, packagePending: pendingPackages.reduce((sum, item) => sum + Math.max(0, Number(item.price || 0) - Number(item.refunded_amount || 0)), 0), pendingPackages });
    }
    if (path === 'users' && user.role === 'admin' && !write) {
      const rows = await db.collection('users').find({}, { projection: { _id: 0 } }).sort({ created: -1 }).limit(1000).toArray();
      const files = await db.collection('verification_files').find({ user_id: { $in: rows.map(row => row.id) } }, { projection: { _id: 0, declared_type: 0 } }).toArray();
      return res.json({ users: rows.map(row => ({ ...publicUser(row), verification_files: files.filter(file => file.user_id === row.id) })) });
    }
    if (/^users\/[^/]+$/.test(path) && user.role === 'admin' && write) {
      const id = path.split('/')[1];
      const target = await db.collection('users').findOne({ id, role: { $ne: 'admin' } });
      if (!target) fail(404, 'الحساب غير موجود.');
      if (body.action === 'delete') {
        const slots = await db.collection('slots').find({ teacher_id: id }, { projection: { id: 1 } }).toArray();
        const slotIds = slots.map(row => row.id);
        const bookings = await db.collection('bookings').find({ $or: [{ student_id: id }, { slot_id: { $in: slotIds } }] }, { projection: { id: 1 } }).toArray();
        const bookingIds = bookings.map(row => row.id);
        const conversations = await db.collection('conversations').find({ $or: [{ teacher_id: id }, { student_id: id }] }, { projection: { id: 1 } }).toArray();
        const threadIds = conversations.map(row => row.id);
        const directMessages = await db.collection('direct_messages').find({ $or: [{ thread_id: { $in: threadIds } }, { author_id: id }] }, { projection: { id: 1 } }).toArray();
        const messageIds = directMessages.map(row => row.id);
        const attachments = await db.collection('chat_attachments').find({ $or: [{ thread_id: { $in: threadIds } }, { author_id: id }] }, { projection: { id: 1 } }).toArray();
        const verificationFiles = await db.collection('verification_files').find({ user_id: id }, { projection: { id: 1 } }).toArray();
        const topups = await db.collection('wallet_topups').find({ user_id: id }, { projection: { id: 1 } }).toArray();
        await Promise.all(verificationFiles.map(file => verificationBytes(db).remove(file.id)));
        if (attachmentBytes) await Promise.all(attachments.map(file => attachmentBytes.remove(file.id)));
        if (topupProofBytes) await Promise.all(topups.map(file => topupProofBytes.remove(file.id)));
        await db.collection('chat_reactions').deleteMany({ $or: [{ user_id: id }, { message_id: { $in: messageIds } }] });
        await db.collection('chat_attachments').deleteMany({ $or: [{ thread_id: { $in: threadIds } }, { author_id: id }] });
        await db.collection('direct_messages').deleteMany({ $or: [{ thread_id: { $in: threadIds } }, { author_id: id }] });
        await db.collection('chat_members').deleteMany({ $or: [{ thread_id: { $in: threadIds } }, { user_id: id }] });
        await db.collection('conversations').deleteMany({ id: { $in: threadIds } });
        await db.collection('chat_settings').deleteMany({ user_id: id });
        await db.collection('messages').deleteMany({ $or: [{ booking_id: { $in: bookingIds } }, { author_id: id }] });
        await db.collection('ratings').deleteMany({ $or: [{ booking_id: { $in: bookingIds } }, { student_id: id }, { teacher_id: id }] });
        await db.collection('lesson_reports').deleteMany({ $or: [{ booking_id: { $in: bookingIds } }, { reporter_id: id }] });
        await db.collection('bookings').deleteMany({ id: { $in: bookingIds } });
        await db.collection('slots').deleteMany({ teacher_id: id });
        await db.collection('lesson_packages').deleteMany({ teacher_id: id });
        await db.collection('package_purchases').deleteMany({ $or: [{ student_id: id }, { teacher_id: id }] });
        await db.collection('wallet_transactions').deleteMany({ user_id: id });
        await db.collection('wallet_accounts').deleteMany({ user_id: id });
        await db.collection('wallet_topups').deleteMany({ user_id: id });
        await db.collection('verification_files').deleteMany({ user_id: id });
        await db.collection('password_resets').deleteMany({ user_id: id });
        await db.collection('sessions').deleteMany({ user_id: id });
        await db.collection('users').deleteOne({ id });
        await audit(user.id, 'user:deleted', id);
        return res.json({ ok: true });
      }
      if (Object.hasOwn(body, 'commission_exempt')) {
        if (target.role !== 'teachers' || typeof body.commission_exempt !== 'boolean') fail(400, 'اختر حالة إعفاء صحيحة لأستاذ.');
        const slots = await db.collection('slots').find({ teacher_id: id }, { projection: { id: 1 } }).toArray();
        // Preserve the agreed rate of existing bookings when the exemption changes.
        await db.collection('bookings').updateMany({ slot_id: { $in: slots.map(slot => slot.id) }, commission_percent: { $exists: false } }, { $set: { commission_percent: teacherCommission(target) } });
        await db.collection('package_purchases').updateMany({ teacher_id: id, commission_percent: { $exists: false } }, { $set: { commission_percent: teacherCommission(target) } });
        await db.collection('users').updateOne({ id }, { $set: { commission_exempt: body.commission_exempt } });
        await audit(user.id, 'teacher:commission', id);
        return res.json({ ok: true });
      }
      if (!['active', 'suspended'].includes(body.status)) fail(400, 'حالة غير صالحة.');
      const verification = parseVerification(target.verification);
      if (body.status === 'active' && target.role === 'teachers' && verification.verification_status !== 'submitted') fail(409, 'طلب الأستاذ غير مكتمل أو لم يُرسل للمراجعة بعد.');
      const update = { status: body.status };
      if (body.status === 'active' && target.role === 'teachers') update.verification = { ...verification, verification_status: 'approved', reviewed_at: Date.now(), reviewed_by: user.id };
      await db.collection('users').updateOne({ id }, { $set: update });
      await db.collection('sessions').deleteMany({ user_id: id });
      await audit(user.id, `user:${body.status}`, id);
      return res.json({ ok: true });
    }
    if (/^users\/[^/]+\/reset-password$/.test(path) && user.role === 'admin' && write) {
      if (!equal(passwordHash(field(body.adminPassword, 128, 12), user.password.split(':')[0]), user.password)) fail(403, 'كلمة مرور الأدمن غير صحيحة.');
      const id = path.split('/')[1];
      const temporaryPassword = random().slice(0, 24);
      const expires = Date.now() + 86400000;
      await db.collection('users').updateOne({ id, role: { $in: ['teachers', 'students'] } }, { $set: { password: passwordHash(temporaryPassword), must_change_password: 1, temporary_password_expires: expires } });
      await db.collection('sessions').deleteMany({ user_id: id });
      await audit(user.id, 'user:password-reset', id);
      return res.json({ temporaryPassword, expires });
    }
    if (path === 'notifications' && user.role === 'admin') {
      if (write) {
        const id = body.id ? field(body.id, 100) : '';
        const view = body.view ? field(body.view, 50) : '';
        if (id) await db.collection('admin_notifications').updateOne({ id }, { $set: { read_at: Date.now() } });
        else {
          const unreadRows = await db.collection('admin_notifications').find({ read_at: 0, ...(view ? { view } : {}) }, { projection: { _id: 0, id: 1 } }).limit(500).toArray();
          await Promise.all(unreadRows.map(item => db.collection('admin_notifications').updateOne({ id: item.id }, { $set: { read_at: Date.now() } })));
        }
      }
      const notifications = await db.collection('admin_notifications').find({}, { projection: { _id: 0 } }).sort({ created: -1 }).limit(80).toArray();
      const unreadRows = await db.collection('admin_notifications').find({ read_at: 0 }, { projection: { _id: 0, view: 1 } }).limit(500).toArray();
      const unreadByView = unreadRows.reduce((result, item) => ({ ...result, [item.view || 'bookings']: Number(result[item.view || 'bookings'] || 0) + 1 }), {});
      return res.json({ notifications, unread: unreadRows.length, unreadByView });
    }
    if (path === 'audit' && user.role === 'admin' && !write) return res.json({ events: await db.collection('audit').find({}, { projection: { _id: 0 } }).sort({ created: -1 }).limit(100).toArray() });
    if (path === 'wallet' && user.role === 'students' && !write) {
      const settings = paymentSettings((await db.collection('platform_settings').findOne({ key: 'payments' }))?.value);
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ balance: await walletBalance(user.id), payment: { ...settings, ready: Boolean(settings.cliq_alias), paypal: paypalSettings(), card: cardSettings() }, card_orders: (await db.collection('card_orders').find({ user_id: user.id }).sort({ created: -1 }).limit(100).toArray()).map(publicCardOrder), paypal_orders: (await db.collection('paypal_orders').find({ user_id: user.id }).sort({ created: -1 }).limit(100).toArray()).map(publicPaypalOrder), topups: (await db.collection('wallet_topups').find({ user_id: user.id }, { projection: { _id: 0, proof_hash: 0 } }).sort({ created: -1 }).limit(100).toArray()).map(publicTopup), transactions: await db.collection('wallet_transactions').find({ user_id: user.id }, { projection: { _id: 0 } }).sort({ created: -1 }).limit(100).toArray() });
    }
    if (/^wallet\/paypal-review\/[^/]+$/.test(path) && user.role === 'admin') {
      if (req.method !== 'POST') fail(405, 'طريقة الطلب غير متاحة.');
      if (!validChatOrigin(req.headers.origin)) fail(403, 'مصدر الطلب غير صالح.');
      return res.json(await resolvePaypalReview(db, path.split('/')[2], body, user.id, audit));
    }
    if (path === 'wallet-topups' && user.role === 'admin' && !write) {
      const rows = await db.collection('wallet_topups').find({}, { projection: { _id: 0, proof_hash: 0 } }).sort({ created: -1 }).limit(500).toArray();
      const users = await db.collection('users').find({ role: 'students' }, { projection: { id: 1, name: 1, email: 1 } }).sort({ name: 1 }).limit(2000).toArray();
      const accounts = await db.collection('wallet_accounts').find({ user_id: { $in: users.map(row => row.id) } }, { projection: { _id: 0 } }).toArray();
      const accountMap = new Map(accounts.map(row => [row.user_id, row]));
      const names = new Map(users.map(row => [row.id, row]));
      const settings = paymentSettings((await db.collection('platform_settings').findOne({ key: 'payments' }))?.value);
      return res.json({ settings, paypal_reviews: await paypalReviews(db), topups: rows.map(row => publicTopup({ ...row, user_name: names.get(row.user_id)?.name, user_email: names.get(row.user_id)?.email })), accounts: users.map(row => ({ user_id: row.id, user_name: row.name, user_email: row.email, balance: Number(accountMap.get(row.id)?.balance || 0), updated: Number(accountMap.get(row.id)?.updated || 0) })) });
    }
    if (path === 'support' && ['students', 'teachers'].includes(user.role) && !write) {
      const settings = paymentSettings((await db.collection('platform_settings').findOne({ key: 'payments' }))?.value);
      return res.json({ whatsapp: settings.support_whatsapp || '0795764229' });
    }
    if (path === 'availability-preferences' && user.role === 'teachers') {
      if (!write) return res.json({ offerings: storedOfferings({ offerings: user.availability_offerings || [{ minutes: 60, price: 1000 }] }) });
      const offerings = slotOfferings({ offerings: body.offerings });
      await db.collection('users').updateOne({ id: user.id }, { $set: { availability_offerings: offerings, updated: Date.now() } });
      return res.json({ offerings });
    }
    if (path === 'wallet-adjustments' && user.role === 'admin' && write) {
      const studentId = field(body.user_id, 100);
      const amount = Math.round(Number(body.amount));
      const reason = field(body.reason, 300);
      if (!Number.isSafeInteger(amount) || amount === 0 || Math.abs(amount) > 1000000) fail(400, 'أدخل مبلغ تعديل صحيحاً.');
      const student = await db.collection('users').findOne({ id: studentId, role: 'students' }, { projection: { id: 1 } });
      if (!student) fail(404, 'حساب الطالب غير موجود.');
      await walletAccount(studentId);
      const reference = `admin-adjustment:${crypto.randomUUID()}`;
      const filter = amount < 0 ? { user_id: studentId, balance: { $gte: Math.abs(amount) } } : { user_id: studentId };
      const adjusted = await db.collection('wallet_accounts').updateOne(filter, { $inc: { balance: amount }, $set: { updated: Date.now() } });
      if (!adjusted.modifiedCount) fail(409, 'لا يمكن أن يصبح رصيد الطالب سالباً.');
      try {
        await db.collection('wallet_transactions').insertOne({ id: crypto.randomUUID(), user_id: studentId, type: 'admin_adjustment', amount, reference, note: reason, created: Date.now() });
      } catch (error) {
        await db.collection('wallet_accounts').updateOne({ user_id: studentId }, { $inc: { balance: -amount }, $set: { updated: Date.now() } });
        throw error;
      }
      await audit(user.id, 'wallet:adjustment', `${studentId}:${amount}:${reason}`);
      return res.json({ ok: true, balance: await walletBalance(studentId) });
    }
    if (path === 'wallet-topups/settings' && user.role === 'admin' && write) {
      const value = { cliq_alias: field(body.cliq_alias, 100), cliq_name: field(body.cliq_name || '', 100, 0), support_whatsapp: field(body.support_whatsapp || '', 30, 0).replace(/[^0-9+]/g, '') };
      await db.collection('platform_settings').updateOne({ key: 'payments' }, { $set: { key: 'payments', value } }, { upsert: true });
      await audit(user.id, 'wallet:settings', 'payments');
      return res.json({ settings: value });
    }
    if (/^wallet-topups\/[^/]+\/(approve|reject)$/.test(path) && user.role === 'admin' && write) {
      const [, id, action] = path.split('/');
      const update = action === 'approve' ? { status: 'approved', reviewed_at: Date.now(), reviewed_by: user.id, rejection_reason: '' } : { status: 'rejected', reviewed_at: Date.now(), reviewed_by: user.id, rejection_reason: field(body.reason, 300) };
      const result = await db.collection('wallet_topups').updateOne({ id, status: 'pending' }, { $set: update });
      if (!result.modifiedCount) fail(409, 'تمت مراجعة طلب الشحن مسبقاً.');
      const topup = await db.collection('wallet_topups').findOne({ id });
      if (action === 'approve') {
        await walletAccount(topup.user_id);
        await db.collection('wallet_accounts').updateOne({ user_id: topup.user_id }, { $inc: { balance: topup.amount }, $set: { updated: Date.now() } });
        try { await db.collection('wallet_transactions').insertOne({ id: crypto.randomUUID(), user_id: topup.user_id, type: 'cliq_topup', amount: topup.amount, reference: `wallet-topup:${id}`, created: Date.now() }); }
        catch (error) { await db.collection('wallet_accounts').updateOne({ user_id: topup.user_id }, { $inc: { balance: -topup.amount }, $set: { updated: Date.now() } }); await db.collection('wallet_topups').updateOne({ id, reviewed_by: user.id }, { $set: { status: 'pending', reviewed_at: 0, reviewed_by: '' } }); throw error; }
      }
      await audit(user.id, `wallet:topup-${action}`, id);
      return res.json({ ok: true });
    }
    if (path === 'lesson-packages' && !write) {
      const allowedSubjects = await catalogSubjectSet();
      if (user.role === 'teachers') {
        const packages = await db.collection('lesson_packages').find({ teacher_id: user.id }, { projection: { _id: 0 } }).sort({ created: -1 }).limit(100).toArray();
        const purchases = await db.collection('package_purchases').find({ teacher_id: user.id }, { projection: { _id: 0, package_id: 1, student_id: 1, remaining_lessons: 1, expires_at: 1 } }).toArray();
        return res.json({ packages: packages.map(item => publicLessonPackage({ ...item, subjects: (item.subjects || []).filter(subject => allowedSubjects.has(subject)), sold_count: purchases.filter(row => row.package_id === item.id).length, active_students: new Set(purchases.filter(row => row.package_id === item.id && row.remaining_lessons > 0 && row.expires_at > Date.now()).map(row => row.student_id)).size })) });
      }
      if (user.role !== 'students') fail(403, 'الباقات متاحة للأساتذة والطلاب فقط.');
      const packages = await db.collection('lesson_packages').find({ status: 'active' }, { projection: { _id: 0 } }).sort({ created: -1 }).limit(200).toArray();
      const teacherIds = [...new Set(packages.map(item => item.teacher_id))];
      const teachers = await db.collection('users').find({ id: { $in: teacherIds }, role: 'teachers', status: 'active' }, { projection: { _id: 0, id: 1, name: 1 } }).toArray();
      const teacherMap = new Map(teachers.map(item => [item.id, item.name]));
      const ratings = await teacherRatingMap(teacherIds);
      const purchases = await db.collection('package_purchases').find({ student_id: user.id }, { projection: { _id: 0 } }).sort({ created: -1 }).limit(200).toArray();
      const reservations = await db.collection('package_purchases').find({ teacher_id: { $in: teacherIds }, status: { $in: ['scheduled', 'active'] }, expires_at: { $gt: Date.now() } }, { projection: { _id: 0, teacher_id: 1, selected_schedule: 1 } }).toArray();
      const reservedByTeacher = new Map(teacherIds.map(id => [id, reservations.filter(row => row.teacher_id === id).flatMap(storedSelectedSchedule)]));
      return res.json({ offers: packages.filter(item => teacherMap.has(item.teacher_id)).map(item => publicLessonPackage({ ...item, subjects: (item.subjects || []).filter(subject => allowedSubjects.has(subject)), teacher_name: teacherMap.get(item.teacher_id), reserved_schedule: reservedByTeacher.get(item.teacher_id) || [], ...ratings.get(item.teacher_id) })).filter(item => item.subjects.length), purchases: purchases.map(item => publicPackagePurchase({ ...item, subjects: (item.subjects || []).filter(subject => allowedSubjects.has(subject)) })) });
    }
    if (path === 'lesson-packages' && write && user.role === 'teachers') {
      const values = lessonPackageInput(body), now = Date.now();
      assertCatalogSubjects(values.subjects, await catalogSubjectSet());
      if (body.id) {
        const id = field(body.id, 80);
        const updated = await db.collection('lesson_packages').updateOne({ id, teacher_id: user.id }, { $set: { ...values, updated: now } });
        if (!updated.modifiedCount) fail(404, 'الباقة غير موجودة.');
        await audit(user.id, 'package:update', id);
        return res.json({ package: publicLessonPackage(await db.collection('lesson_packages').findOne({ id }, { projection: { _id: 0 } })) });
      }
      const item = { id: crypto.randomUUID(), teacher_id: user.id, ...values, status: 'active', created: now, updated: now };
      await db.collection('lesson_packages').insertOne(item);
      await audit(user.id, 'package:create', item.id);
      return res.json({ package: publicLessonPackage(item) });
    }
    if (/^lesson-packages\/[^/]+\/(archive|activate)$/.test(path) && write && user.role === 'teachers') {
      const [, id, action] = path.split('/');
      const status = action === 'activate' ? 'active' : 'archived';
      const updated = await db.collection('lesson_packages').updateOne({ id, teacher_id: user.id }, { $set: { status, updated: Date.now() } });
      if (!updated.modifiedCount) fail(404, 'الباقة غير موجودة.');
      await audit(user.id, `package:${action}`, id);
      return res.json({ ok: true });
    }
    if (/^package-purchases\/[^/]+\/availability$/.test(path) && !write && user.role === 'students') {
      const purchaseId = path.split('/')[1];
      const purchase = await db.collection('package_purchases').findOne({ id: purchaseId, student_id: user.id, status: 'active', remaining_lessons: { $gt: 0 }, expires_at: { $gt: Date.now() } }, { projection: { _id: 0 } });
      if (!purchase) fail(404, 'الباقة غير موجودة أو لم يعد فيها حصص متاحة.');
      return res.json({ purchase: publicPackagePurchase(purchase), days: await packageAvailability(purchase) });
    }
    if (/^package-purchases\/[^/]+\/book$/.test(path) && write && user.role === 'students') {
      const purchaseId = path.split('/')[1];
      const purchase = await db.collection('package_purchases').findOne({ id: purchaseId, student_id: user.id, status: 'active', remaining_lessons: { $gt: 0 }, expires_at: { $gt: Date.now() } }, { projection: { _id: 0 } });
      if (!purchase) fail(409, 'الباقة غير موجودة أو لم يعد فيها حصص متاحة.');
      const allowedSubjects = await catalogSubjectSet();
      const requestedSubject = typeof body.subject === 'string' ? field(body.subject, 100) : '';
      const subjects = (purchase.subjects || []).filter(subject => allowedSubjects.has(subject));
      const subject = requestedSubject && subjects.includes(requestedSubject) ? requestedSubject : subjects.length === 1 ? subjects[0] : '';
      const lessonTopic = field(body.lesson_topic ?? '', 240, 0);
      if (!subject) fail(400, 'اختر المادة التي تريد حجزها من مواد الباقة.');
      const lessonDuration = Number(purchase.minutes) * 60000;
      const lessonPrice = Math.round(Number(purchase.price) / Number(purchase.lesson_count));
      const requestedCount = body.recurring === true ? Number(purchase.remaining_lessons) : 1;
      const remainingAfterSchedule = Number(purchase.remaining_lessons) - requestedCount;
      const occupied = await occupiedPackageRanges(purchase.teacher_id, purchase.student_id);
      const selectedSchedule = Array.isArray(body.selections) && body.selections.length ? selectedPackageSchedule(body, purchase) : [];
      let starts = [];
      if (selectedSchedule.length) {
        starts = plannedPackageStarts({ ...purchase, lesson_count: 60, validity_days: Math.max(7, Math.ceil((Number(purchase.expires_at) - Date.now()) / 86400000)) }, selectedSchedule, Number(purchase.expires_at));
        starts = starts.filter(candidate => !occupied.some(range => candidate < range.end && candidate + lessonDuration > range.start)).slice(0, requestedCount);
      } else {
        const start = Number(body.start);
        const availableDays = await packageAvailability(purchase);
        if (!Number.isSafeInteger(start) || !availableDays.some(day => day.starts.includes(start))) fail(409, 'هذا الوقت لم يعد متاحاً. اختر وقتاً آخر من جدول الباقة.');
        for (let candidate = start; starts.length < requestedCount && candidate + lessonDuration <= Number(purchase.expires_at); candidate += 7 * 86400000) {
          const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Amman', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(candidate));
          const row = storedWeeklySchedule(purchase).find(item => item.weekday === civilWeekday(day));
          if (!row) continue;
          const window = packageWindow(day, row);
          const end = candidate + lessonDuration;
          if (candidate < window.start || end > window.end || occupied.some(range => candidate < range.end && end > range.start)) continue;
          starts.push(candidate);
          occupied.push({ id: `planned:${candidate}`, start: candidate, end });
        }
      }
      if (starts.length < requestedCount) fail(409, `لا توجد مواعيد أسبوعية كافية لإكمال الباقة. المتاح حالياً ${starts.length} من ${requestedCount} حصص؛ اختر وقتاً آخر أو اطلب من الأستاذ توسيع أيام الباقة.`);
      const consumed = await db.collection('package_purchases').updateOne({ id: purchase.id, student_id: user.id, status: 'active', remaining_lessons: Number(purchase.remaining_lessons) }, { $set: { remaining_lessons: remainingAfterSchedule, status: remainingAfterSchedule > 0 ? 'active' : body.recurring === true ? 'scheduled' : 'exhausted', ...(body.recurring === true ? { selected_schedule: selectedSchedule, scheduled_starts: starts, scheduled_at: Date.now() } : {}), updated: Date.now() } });
      if (!consumed.modifiedCount) fail(409, 'تم جدولة هذه الباقة للتو من جهاز آخر.');
      const bookingIds = [];
      try {
        const now = Date.now();
        const slots = starts.map((lessonStart, index) => { const id = crypto.randomUUID(); bookingIds.push(id); return { id: `package:${id}`, teacher_id: purchase.teacher_id, start: lessonStart, available_until: lessonStart + lessonDuration, minutes: Number(purchase.minutes), price: lessonPrice, subject, subjects: [subject], offerings: [{ minutes: Number(purchase.minutes), price: lessonPrice }], status: 'booked', package_purchase_id: purchase.id, package_sequence: index + 1, created: now }; });
        const bookings = slots.map((slot, index) => ({ id: bookingIds[index], slot_id: slot.id, student_id: user.id, start: slot.start, minutes: Number(purchase.minutes), price: lessonPrice, subject, lesson_topic: lessonTopic, status: 'confirmed', room: random(), paid: 1, payment_ref: `package:${purchase.id}`, commission_percent: purchase.commission_percent ?? 10, package_purchase_id: purchase.id, package_sequence: index + 1, payout_status: 'held', payout_hold_reason: `package:${purchase.id}`, notes: '', resource: '', created: now }));
        await db.collection('slots').insertMany(slots);
        await db.collection('bookings').insertMany(bookings);
      } catch (error) {
        await db.collection('package_purchases').updateOne({ id: purchase.id }, { $set: { remaining_lessons: Number(purchase.remaining_lessons), status: 'active', updated: Date.now() }, $unset: { selected_schedule: '', scheduled_starts: '', scheduled_at: '' } });
        await db.collection('bookings').deleteMany({ id: { $in: bookingIds } });
        await db.collection('slots').deleteMany({ id: { $in: bookingIds.map(id => `package:${id}`) } });
        throw error;
      }
      await ensureChat(mongoChatStore(db), purchase.teacher_id, user.id);
      io.to(`chat:${purchase.teacher_id}`).emit('chat:changed', {});
      const teacherAccount = await db.collection('users').findOne({ id: purchase.teacher_id }, { projection: { _id: 0, phone: 1, verification: 1 } });
      const bookingNotice = { id: bookingIds[0], subject, start: starts[0], minutes: Number(purchase.minutes), teacher_name: purchase.teacher_name || '', student_name: user.name, teacher_phone: teacherAccount?.phone || parseVerification(teacherAccount?.verification).phone || '', student_phone: user.phone || parseVerification(user.verification).phone || '', lesson_count: starts.length };
      io.to(`chat:${purchase.teacher_id}`).emit('booking:created', { ...bookingNotice, audience: 'teacher' });
      io.to(`chat:${user.id}`).emit('booking:created', { ...bookingNotice, audience: 'student' });
      void sendDevicePush(purchase.teacher_id, { title: 'تمت جدولة باقة جديدة', body: `حجز ${user.name} ${starts.length} حصص أسبوعية لمادة ${subject}`, tag: `package-${purchase.id}`, url: 'teachers' });
      void sendDevicePush(user.id, { title: 'تمت جدولة باقتك', body: `تم تثبيت ${starts.length} حصص أسبوعية بنجاح`, tag: `package-${purchase.id}`, url: 'students' });
      await audit(user.id, 'package:schedule', purchase.id);
      return res.json({ ok: true, id: bookingIds[0], ids: bookingIds, starts });
    }
    if (/^lesson-packages\/[^/]+\/purchase$/.test(path) && write && user.role === 'students') {
      const packageId = path.split('/')[1];
      const offer = await db.collection('lesson_packages').findOne({ id: packageId, status: 'active' }, { projection: { _id: 0 } });
      if (!offer) fail(409, 'هذه الباقة لم تعد متاحة للشراء.');
      const allowedSubjects = await catalogSubjectSet();
      const offerSubjects = (offer.subjects || []).filter(subject => allowedSubjects.has(subject));
      if (!offerSubjects.length) fail(409, 'مواد هذه الباقة لم تعد متاحة في قائمة الإدارة.');
      const requestedSubject = typeof body.subject === 'string' ? field(body.subject, 100) : '';
      const subject = requestedSubject && offerSubjects.includes(requestedSubject) ? requestedSubject : offerSubjects.length === 1 ? offerSubjects[0] : '';
      const lessonTopic = field(body.lesson_topic ?? '', 240, 0);
      if (!subject) fail(400, 'اختر المادة التي تريد دراستها ضمن الباقة.');
      const selectedSchedule = selectedPackageSchedule(body, offer);
      const teacher = await db.collection('users').findOne({ id: offer.teacher_id, role: 'teachers', status: 'active' }, { projection: { _id: 0, id: 1, name: 1, phone: 1, verification: 1 } });
      if (!teacher) fail(409, 'الأستاذ غير متاح حالياً.');
      const now = Date.now();
      const expiresAt = now + Number(offer.validity_days) * 86400000;
      const starts = plannedPackageStarts(offer, selectedSchedule, expiresAt, now + 60000);
      if (starts.length < Number(offer.lesson_count)) fail(409, `الأيام المختارة لا تكفي لجدولة ${offer.lesson_count} حصة خلال صلاحية الباقة. اختر أياماً إضافية.`);
      const occupied = await occupiedPackageRanges(offer.teacher_id, user.id);
      const lessonDuration = Number(offer.minutes) * 60000;
      if (starts.some(start => occupied.some(range => start < range.end && start + lessonDuration > range.start))) fail(409, 'أحد الأوقات المختارة حُجز للتو. افتح تفاصيل الباقة واختر وقتاً آخر.');
      await walletAccount(user.id);
      const debit = await db.collection('wallet_accounts').updateOne({ user_id: user.id, paypal_review: { $ne: true }, balance: { $gte: offer.price } }, { $inc: { balance: -offer.price }, $set: { updated: Date.now() } });
      if (!debit.modifiedCount) {
        if ((await walletAccount(user.id)).paypal_review) fail(409, 'المحفظة قيد المراجعة. يرجى التواصل مع الإدارة قبل الشحن.');
        fail(402, 'رصيد محفظتك غير كافٍ. اشحن محفظتك لإكمال شراء الباقة.');
      }
      const purchase = { id: crypto.randomUUID(), package_id: offer.id, teacher_id: offer.teacher_id, teacher_name: teacher.name, student_id: user.id, package_name: offer.name, subjects: [subject], lesson_count: offer.lesson_count, remaining_lessons: 0, minutes: offer.minutes, price: offer.price, commission_percent: teacherCommission(teacher), weekly_schedule: storedWeeklySchedule(offer), selected_schedule: selectedSchedule, scheduled_starts: starts, scheduled_at: now, status: 'scheduled', expires_at: expiresAt, created: now, updated: now };
      const bookingIds = starts.map(() => crypto.randomUUID());
      const lessonPrice = Math.round(Number(offer.price) / Number(offer.lesson_count));
      try {
        await db.collection('package_purchases').insertOne(purchase);
        await db.collection('wallet_transactions').insertOne({ id: crypto.randomUUID(), user_id: user.id, type: 'package_purchase', amount: -offer.price, reference: `package-purchase:${purchase.id}`, created: now });
        const slots = starts.map((start, index) => ({ id: `package:${bookingIds[index]}`, teacher_id: offer.teacher_id, start, available_until: start + lessonDuration, minutes: Number(offer.minutes), price: lessonPrice, subject, subjects: [subject], offerings: [{ minutes: Number(offer.minutes), price: lessonPrice }], status: 'booked', package_purchase_id: purchase.id, package_sequence: index + 1, created: now }));
        const bookings = slots.map((slot, index) => ({ id: bookingIds[index], slot_id: slot.id, student_id: user.id, start: slot.start, minutes: Number(offer.minutes), price: lessonPrice, subject, lesson_topic: lessonTopic, status: 'confirmed', room: random(), paid: 1, payment_ref: `package:${purchase.id}`, commission_percent: purchase.commission_percent ?? 10, package_purchase_id: purchase.id, package_sequence: index + 1, payout_status: 'held', payout_hold_reason: `package:${purchase.id}`, notes: '', resource: '', created: now }));
        await db.collection('slots').insertMany(slots);
        await db.collection('bookings').insertMany(bookings);
      } catch (error) {
        await db.collection('wallet_accounts').updateOne({ user_id: user.id }, { $inc: { balance: offer.price }, $set: { updated: Date.now() } });
        await db.collection('package_purchases').deleteOne({ id: purchase.id });
        await db.collection('wallet_transactions').deleteMany({ reference: `package-purchase:${purchase.id}` });
        await db.collection('bookings').deleteMany({ id: { $in: bookingIds } });
        await db.collection('slots').deleteMany({ id: { $in: bookingIds.map(id => `package:${id}`) } });
        throw error;
      }
      await ensureChat(mongoChatStore(db), offer.teacher_id, user.id);
      io.to(`chat:${offer.teacher_id}`).emit('chat:changed', {});
      const teacherPhone = teacher.phone || parseVerification(teacher.verification).phone || '';
      const studentPhone = user.phone || parseVerification(user.verification).phone || '';
      const bookingNotice = { id: bookingIds[0], subject, start: starts[0], minutes: Number(offer.minutes), teacher_name: teacher.name || '', student_name: user.name, teacher_phone: teacherPhone, student_phone: studentPhone, lesson_count: starts.length };
      io.to(`chat:${offer.teacher_id}`).emit('booking:created', { ...bookingNotice, audience: 'teacher' });
      io.to(`chat:${user.id}`).emit('booking:created', { ...bookingNotice, audience: 'student' });
      void sendDevicePush(offer.teacher_id, { title: 'تم حجز باقة جديدة', body: `حجز ${user.name} ${starts.length} حصة لمادة ${subject}`, tag: `package-${purchase.id}`, url: 'teachers' });
      void sendDevicePush(user.id, { title: 'تم تثبيت باقتك', body: `تم حجز ${starts.length} حصة مع ${teacher.name}`, tag: `package-${purchase.id}`, url: 'students' });
      await audit(user.id, 'package:purchase', purchase.id);
      return res.json({ purchase: publicPackagePurchase(purchase) });
    }
    if (['overview', 'home', 'booked', 'available', 'history', 'reminders', 'rooms'].includes(path) && !write) {
      await finalizeEndedBookings();
      const bookings = await bookingRows(user.role === 'admin' ? {} : user.role === 'teachers' ? {} : { student_id: user.id });
      await ensureAutomaticNoShowReports(bookings);
      const owned = user.role === 'teachers' ? bookings.filter(b => b.teacher_id === user.id) : bookings;
      const slots = user.role === 'teachers' ? await db.collection('slots').find({ teacher_id: user.id }, { projection: { _id: 0 } }).sort({ start: -1 }).limit(500).toArray() : undefined;
      return res.json({ bookings: owned, ...(slots ? { slots } : {}) });
    }
    const editSlotId = write && /^slots\/([^/]+)\/edit$/.exec(path)?.[1];
    if (path === 'slots' || editSlotId) {
      if (!write) {
        if (user.role === 'teachers') return res.json({ slots: await db.collection('slots').find({ teacher_id: user.id }, { projection: { _id: 0 } }).sort({ start: -1 }).limit(500).toArray() });
        const slots = await db.collection('slots').find({ status: 'open', available_until: { $gt: Date.now() } }, { projection: { _id: 0 } }).sort({ start: 1 }).limit(500).toArray();
        const allowedSubjects = await catalogSubjectSet();
        const teachers = await db.collection('users').find({ id: { $in: [...new Set(slots.map(s => s.teacher_id))] }, status: 'active' }, { projection: { _id: 0 } }).toArray();
        const teacherMap = new Map(teachers.map(t => [t.id, t]));
        const ratings = await teacherRatingMap(slots.map(slot => slot.teacher_id));
        const occupied = await db.collection('bookings').find({ slot_id: { $in: slots.map(slot => slot.id) }, status: 'confirmed' }, { projection: { _id: 0, slot_id: 1, start: 1, minutes: 1 } }).toArray();
        const available = slots.filter(s => teacherMap.has(s.teacher_id)).map(s => { const subjects = storedSubjects(s).filter(subject => allowedSubjects.has(subject)); return ({ ...s, subject: subjects.length === 1 ? subjects[0] : 'كل المواد المختارة', subjects, booked_ranges: occupied.filter(row => row.slot_id === s.id).map(row => ({ start: Number(row.start || s.start), end: Number(row.start || s.start) + Number(row.minutes || s.minutes) * 60000 })), teacher_free_trial_enabled: teacherMap.get(s.teacher_id).free_trial_enabled === true, teacher_name: teacherMap.get(s.teacher_id).name, bio: teacherMap.get(s.teacher_id).bio || '', teacher_subjects: teacherMap.get(s.teacher_id).subject || '', ...ratings.get(s.teacher_id) }); }).filter(slot => slot.subjects.length);
        return res.json({ slots: available.filter(slot => slotHasAvailability(slot) || slot.teacher_free_trial_enabled && bookingStarts(slot, FREE_TRIAL_MINUTES).length > 0) });
      }
      if (user.role !== 'teachers') fail(403, 'إضافة المواعيد متاحة للأساتذة فقط.');
      const editing = editSlotId ? await db.collection('slots').findOne({ id: editSlotId, teacher_id: user.id, status: 'open' }) : null;
      if (editSlotId && !editing) fail(404, 'الموعد غير موجود أو غير قابل للتعديل.');
      const start = Number(body.start), subjects = slotSubjects(body), offerings = slotOfferings(body);
      assertCatalogSubjects(subjects, await catalogSubjectSet());
      const defaultOffering = offerings[0], maxMinutes = Math.max(...offerings.map(item => item.minutes));
      const suppliedUntil = Number(body.available_until || body.availableUntil || 0);
      const hasAvailabilityWindow = body.available_until !== undefined || body.availableUntil !== undefined;
      const until = hasAvailabilityWindow ? suppliedUntil : start + maxMinutes * 60000;
      const now = Date.now();
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(until) || until <= start || start > now + 31536000000 || (start < now - 60000 && (!editing || start !== editing.start)) || until <= now) fail(400, 'تحقق من الموعد والفترة المتاحة.');
      if (offerings.length === 1 && until - start < defaultOffering.minutes * 60000) fail(400, 'الفترة المتاحة يجب أن تتسع لمدة الحصة التي اخترتها.');
      const existing = await db.collection('slots').find({ teacher_id: user.id, status: { $ne: 'cancelled' }, start: { $lt: until } }, { projection: { _id: 0 } }).toArray();
      const ownBookings = editing ? await db.collection('bookings').find({ slot_id: editing.id, status: 'confirmed' }, { projection: { _id: 0, id: 1, start: 1, minutes: 1 } }).toArray() : [];
      if (ownBookings.some(booking => (!booking.start && start !== editing.start) || Number(booking.start || editing.start) < start || Number(booking.start || editing.start) + Number(booking.minutes || editing.minutes) * 60000 > until)) fail(409, 'لا يمكن تقليص الفترة بما يؤثر على حصة محجوزة.');
      const ownBookingIds = new Set(ownBookings.map(booking => booking.id));
      const occupied = (await occupiedPackageRanges(user.id, '')).filter(range => !ownBookingIds.has(range.id) && range.start < until && range.end > start);
      if (occupied.length || existing.some(slot => slot.id !== editSlotId && Number(slot.available_until || slot.start + slot.minutes * 60000) > start && slotHasAvailability(slot))) fail(409, 'الموعد يتعارض مع موعد آخر.');
      if (editing) {
        const changes = { start, available_until: until, minutes: defaultOffering.minutes, price: defaultOffering.price, subject: subjects.length === 1 ? subjects[0] : 'كل المواد المختارة', subjects, offerings, updated: now };
        // This atomic guard also protects a booking reserved while the editor was open.
        const saved = await db.collection('slots').updateOne({ id: editing.id, teacher_id: user.id, status: 'open', $nor: [{ reservations: { $elemMatch: { start: { $lt: start } } } }, { reservations: { $elemMatch: { end: { $gt: until } } } }] }, { $set: changes });
        if (!saved.matchedCount && !saved.modifiedCount) fail(409, 'تغيّر الموعد أثناء التعديل. حدّث الصفحة وحاول مجدداً.');
        io.emit('availability:changed', { id: editing.id });
        await audit(user.id, 'slot:update', editing.id);
        return res.json({ ok: true, slot: { ...editing, ...changes } });
      }
      const slotId = crypto.randomUUID();
      const slot = { id: slotId, teacher_id: user.id, start, minutes: defaultOffering.minutes, price: defaultOffering.price, subject: subjects.length === 1 ? subjects[0] : 'كل المواد المختارة', subjects, offerings, available_until: until, status: 'open', created: Date.now() };
      await db.collection('slots').insertOne(slot);
      io.emit('availability:changed', { id: slotId });
      await audit(user.id, 'slot:create', slotId);
      return res.json({ ok: true, slot });
    }
    if (path.startsWith('slots/') && write) {
      const id = path.split('/')[1];
      if (user.role === 'teachers') {
        const ownedSlot = await db.collection('slots').findOne({ id, teacher_id: user.id });
        if (!ownedSlot) fail(404, 'الموعد غير موجود.');
        if (ownedSlot.status === 'cancelled') return res.json({ ok: true });
        if (await db.collection('bookings').findOne({ slot_id: id, status: 'confirmed' })) fail(409, 'لا يمكن حذف فترة فيها حجز مؤكد. ألغِ الحصة أولاً.');
        const result = await db.collection('slots').updateOne({ id, teacher_id: user.id, status: 'open' }, { $set: { status: 'cancelled' } });
        if (!result.modifiedCount) fail(409, 'تعذر حذف الموعد لأنه غير متاح.');
        io.emit('availability:changed', { id });
        return res.json({ ok: true });
      }
      if (user.role !== 'students') fail(403, 'الحجز متاح للطلاب فقط.');
      const slot = await db.collection('slots').findOne({ id, status: 'open', available_until: { $gt: Date.now() } });
      if (!slot) fail(409, 'الحصة أصبحت غير متاحة. قد حجزها طالب قبلك أو انتهت فترتها.');
      const subjects = storedSubjects(slot), offerings = storedOfferings(slot);
      const legacyAllSubjects = !Array.isArray(slot.subjects) && slot.subject === 'كل المواد المختارة';
      const requestedSubject = typeof body.subject === 'string' ? field(body.subject, 100) : '';
      const selectedSubject = requestedSubject && (subjects.includes(requestedSubject) || legacyAllSubjects) ? requestedSubject : subjects.length === 1 && !legacyAllSubjects ? subjects[0] : '';
      const lessonTopic = field(body.lesson_topic ?? '', 240, 0);
      const isFreeTrial = body.method === 'free_trial';
      if (isFreeTrial && Number(body.minutes) !== FREE_TRIAL_MINUTES) fail(400, 'مدة الحصة المجانية 30 دقيقة فقط.');
      const selectedOffering = isFreeTrial ? { minutes: FREE_TRIAL_MINUTES, price: 0 } : offerings.find(item => item.minutes === Number(body.minutes)) || (offerings.length === 1 ? offerings[0] : null);
      if (!selectedSubject) fail(400, 'اختر المادة التي تريد حجزها.');
      if (!selectedOffering) fail(400, 'اختر مدة الحصة التي تناسبك.');
      const hasSelectedStart = body.start !== undefined && body.start !== null && body.start !== '';
      if (isFreeTrial && !hasSelectedStart) fail(400, 'اختر وقت الحصة المجانية.');
      const selectedStart = Number(hasSelectedStart ? body.start : slot.start);
      const selectedEnd = selectedStart + selectedOffering.minutes * 60000;
      if (!Number.isSafeInteger(selectedStart) || selectedStart < Number(slot.start) || selectedEnd > Number(slot.available_until) || (hasSelectedStart && selectedStart <= Date.now())) fail(400, 'اختر وقتاً متاحاً داخل الفترة التي حددها الأستاذ.');
      const studentBookings = await enrichBookings(await db.collection('bookings').find({ student_id: user.id, status: 'confirmed' }, { projection: { _id: 0 } }).toArray());
      if (studentBookings.some(row => selectedStart < row.start + row.minutes * 60000 && selectedEnd > row.start)) fail(409, 'لديك حصة أخرى تتعارض مع هذا الوقت.');
      const packagePurchaseId = typeof body.package_purchase_id === 'string' ? field(body.package_purchase_id, 80) : '';
      if (isFreeTrial && packagePurchaseId) fail(400, 'الحصة المجانية منفصلة عن الباقات.');
      let packagePurchase = null;
      if (packagePurchaseId) {
        packagePurchase = await db.collection('package_purchases').findOne({ id: packagePurchaseId, student_id: user.id, teacher_id: slot.teacher_id, status: 'active', remaining_lessons: { $gt: 0 }, expires_at: { $gte: selectedEnd } }, { projection: { _id: 0 } });
        if (!packagePurchase) fail(409, 'هذه الباقة لا تغطي هذا الموعد أو لم يعد فيها حصص متاحة.');
        if (Number(packagePurchase.minutes) !== selectedOffering.minutes || !packagePurchase.subjects.includes(selectedSubject)) fail(400, 'اختر موعداً مطابقاً لمادة الباقة ومدتها.');
      }
      const bookingId = crypto.randomUUID();
      const reserved = await db.collection('slots').updateOne({ id, status: 'open', start: { $lte: selectedStart }, available_until: { $gte: selectedEnd }, $nor: [{ reservations: { $elemMatch: { start: { $lt: selectedEnd }, end: { $gt: selectedStart } } } }, { withdrawn_ranges: { $elemMatch: { start: { $lt: selectedEnd }, end: { $gt: selectedStart } } } }] }, { $push: { reservations: { booking_id: bookingId, start: selectedStart, end: selectedEnd } } });
      if (!reserved.modifiedCount) fail(409, 'محجوز: الحصة أصبحت غير متاحة، لقد حجزها طالب قبلك. اختر وقتاً آخر.');
      if (isFreeTrial) {
        try { await claimFreeTrial(db, user.id, bookingId, await db.collection('users').findOne({ id: slot.teacher_id, role: 'teachers' })); }
        catch (error) { await db.collection('slots').updateOne({ id }, { $pull: { reservations: { booking_id: bookingId } } }); throw error; }
      } else if (packagePurchase) {
        const consumed = await db.collection('package_purchases').updateOne({ id: packagePurchase.id, student_id: user.id, status: 'active', remaining_lessons: { $gt: 0 }, expires_at: { $gte: selectedEnd } }, { $inc: { remaining_lessons: -1 }, $set: { updated: Date.now() } });
        if (!consumed.modifiedCount) { await db.collection('slots').updateOne({ id }, { $pull: { reservations: { booking_id: bookingId } } }); fail(409, 'تم استخدام آخر حصة من هذه الباقة للتو.'); }
      } else {
        await walletAccount(user.id);
        const debit = await db.collection('wallet_accounts').updateOne({ user_id: user.id, paypal_review: { $ne: true }, balance: { $gte: selectedOffering.price } }, { $inc: { balance: -selectedOffering.price }, $set: { updated: Date.now() } });
        if (!debit.modifiedCount) { await db.collection('slots').updateOne({ id }, { $pull: { reservations: { booking_id: bookingId } } }); if ((await walletAccount(user.id)).paypal_review) fail(409, 'المحفظة قيد المراجعة. يرجى التواصل مع الإدارة قبل الشحن.'); fail(402, 'رصيد محفظتك غير كافٍ. اشحن محفظتك لإكمال عملية الشراء.'); }
      }
      const bookingPrice = packagePurchase ? Math.round(Number(packagePurchase.price) / Number(packagePurchase.lesson_count)) : selectedOffering.price;
      try {
        const bookingTeacher = await db.collection('users').findOne({ id: slot.teacher_id });
        await db.collection('bookings').insertOne({ commission_percent: isFreeTrial ? 0 : packagePurchase?.commission_percent ?? teacherCommission(bookingTeacher), is_free_trial: isFreeTrial, id: bookingId, slot_id: id, student_id: user.id, start: hasSelectedStart ? selectedStart : 0, minutes: selectedOffering.minutes, price: bookingPrice, subject: selectedSubject, lesson_topic: lessonTopic, status: 'confirmed', room: random(), paid: 1, payment_ref: isFreeTrial ? 'free_trial' : packagePurchase ? `package:${packagePurchase.id}` : 'wallet', package_purchase_id: packagePurchase?.id || '', notes: '', resource: '', created: Date.now() });
        if (!packagePurchase && !isFreeTrial) await db.collection('wallet_transactions').insertOne({ id: crypto.randomUUID(), user_id: user.id, type: 'lesson_payment', amount: -selectedOffering.price, reference: `lesson-payment:${bookingId}`, created: Date.now() });
        else if (packagePurchase) {
          const fresh = await db.collection('package_purchases').findOne({ id: packagePurchase.id }, { projection: { _id: 0, remaining_lessons: 1 } });
          if (Number(fresh?.remaining_lessons || 0) <= 0) await db.collection('package_purchases').updateOne({ id: packagePurchase.id }, { $set: { status: 'exhausted', updated: Date.now() } });
        }
      } catch (error) {
        if (isFreeTrial) await releaseFreeTrial(db, { id: bookingId, student_id: user.id, is_free_trial: true });
        else if (packagePurchase) await db.collection('package_purchases').updateOne({ id: packagePurchase.id }, { $inc: { remaining_lessons: 1 }, $set: { status: 'active', updated: Date.now() } });
        else await db.collection('wallet_accounts').updateOne({ user_id: user.id }, { $inc: { balance: selectedOffering.price }, $set: { updated: Date.now() } });
        await db.collection('bookings').deleteOne({ id: bookingId });
        await db.collection('slots').updateOne({ id }, { $pull: { reservations: { booking_id: bookingId } } }); throw error;
      }
      await ensureChat(mongoChatStore(db), slot.teacher_id, user.id);
      io.to(`chat:${slot.teacher_id}`).emit('chat:changed', {});
      const teacherAccount = await db.collection('users').findOne({ id: slot.teacher_id }, { projection: { _id: 0, name: 1, phone: 1, verification: 1 } });
      const bookingNotice = { id: bookingId, subject: selectedSubject, start: selectedStart, minutes: selectedOffering.minutes, teacher_name: slot.teacher_name || teacherAccount?.name || '', student_name: user.name, teacher_phone: teacherAccount?.phone || parseVerification(teacherAccount?.verification).phone || '', student_phone: user.phone || parseVerification(user.verification).phone || '' };
      io.to(`chat:${slot.teacher_id}`).emit('booking:created', { ...bookingNotice, audience: 'teacher' });
      io.to(`chat:${user.id}`).emit('booking:created', { ...bookingNotice, audience: 'student' });
      io.emit('availability:changed', { id });
      void sendDevicePush(slot.teacher_id, { title: 'حجز جديد', body: `حجز ${user.name} حصة ${selectedSubject}`, tag: `booking-${bookingId}`, url: 'teachers' });
      void sendDevicePush(user.id, { title: 'تم تأكيد حجزك', body: `تم حجز حصة ${selectedSubject} بنجاح`, tag: `booking-${bookingId}`, url: 'students' });
      await audit(user.id, 'booking:create', bookingId);
      return res.json({ ok: true, id: bookingId });
    }
    const [category, id, action] = path.split('/');
    if (category === 'bookings' && id) {
      // A leave must clear presence even if finalization is slow or already closed the lesson.
      const leaving = action === 'presence' && write && body.active === false;
      if (!leaving && (action === 'room' || action === 'presence' || action === 'complete')) await finalizeEndedBookings({ id });
      const booking = await db.collection('bookings').findOne({ id }, { projection: { _id: 0 } });
      if (!booking) fail(404, 'الحصة غير موجودة.');
      const row = (await enrichBookings([booking]))[0];
      if (!row || (user.role !== 'admin' && row.teacher_id !== user.id && row.student_id !== user.id)) fail(404, 'الحصة غير موجودة.');
      if (action === 'room' && !write) {
        if (user.role === 'admin' || row.status !== 'confirmed') fail(403, 'الدخول متاح فقط لطرفي الحصة المؤكدة.');
        if (Date.now() < row.start - 900000) fail(403, 'يمكن دخول الحصة قبل موعدها بخمس عشرة دقيقة.');
        if (Date.now() >= Number(row.start) + Number(row.minutes) * 60000 + 5 * 60000) fail(403, 'انتهت الحصة وأُغلقت الغرفة. لا يمكن الدخول إليها مرة أخرى.');
        const bookingDocument = await db.collection('bookings').findOne({ id }, { projection: { _id: 0, room: 1 } });
        return res.json({ room: bookingDocument.room, role: user.role === 'teachers' ? 'teacher' : 'student', presence: bookingPresence(row), scheduledEnd: Number(row.start) + Number(row.minutes) * 60000 });
      }
      if (action === 'presence') {
        const participant = (user.role === 'teachers' && row.teacher_id === user.id) || (user.role === 'students' && row.student_id === user.id);
        if (!participant || (!leaving && row.status !== 'confirmed')) fail(403, 'الحضور المباشر متاح فقط لطرفي الحصة المؤكدة.');
        let presence = row;
        if (write) {
          if (!validChatOrigin(req.headers.origin, req)) fail(403, 'مصدر الطلب غير صالح.');
          const isTeacher = user.role === 'teachers';
          const key = user.role === 'teachers' ? 'teacher_present_until' : 'student_present_until';
          const peerKey = user.role === 'teachers' ? 'teacher_peer_id' : 'student_peer_id';
          const joinedKey = user.role === 'teachers' ? 'teacher_joined_at' : 'student_joined_at';
          const seenKey = user.role === 'teachers' ? 'teacher_last_seen_at' : 'student_last_seen_at';
          const departedKey = user.role === 'teachers' ? 'teacher_last_departed_peer_id' : 'student_last_departed_peer_id';
          const now = Date.now();
          const requestedPeerId = field(body.peerId || '', 160, 0);
          if (body.joining !== undefined && typeof body.joining !== 'boolean') fail(400, 'تحقق من الحقول المطلوبة وطول النص.');
          if (!leaving && body.joining !== undefined && !requestedPeerId) fail(400, 'تحقق من الحقول المطلوبة وطول النص.');
          const peerId = leaving ? '' : requestedPeerId;
          const filter = { id, ...(!leaving ? { status: 'confirmed' } : {}) };
          const observedPeer = row[peerKey] === undefined ? { $exists: false } : row[peerKey];
          if (leaving) {
            // Record a departure even before the first join has persisted, without
            // clearing another peer that has already replaced this session.
            if (requestedPeerId) filter.$or = [{ [peerKey]: requestedPeerId }, { [peerKey]: '' }, { [peerKey]: { $exists: false } }];
            else filter[peerKey] = observedPeer;
          } else if (body.joining === false) {
            // Heartbeats renew an established session; they never establish one.
            filter[peerKey] = requestedPeerId;
          } else if (body.joining === true) {
            // Compare both session and departure state: a concurrent leave may
            // clear an already-empty peer field while the initial join is in flight.
            filter[peerKey] = observedPeer;
            filter[departedKey] = row[departedKey] === undefined ? { $exists: false } : row[departedKey];
            filter.$nor = [{ [departedKey]: requestedPeerId }];
          }
          const departedPeerId = leaving ? requestedPeerId || row[peerKey] : '';
          const changed = await db.collection('bookings').updateOne(filter, { $set: { [key]: leaving ? 0 : now + 45000, [peerKey]: peerId, [seenKey]: now, ...(departedPeerId ? { [departedKey]: departedPeerId } : {}) } });
          if (!leaving && changed.modifiedCount) await db.collection('bookings').updateOne({ id, status: 'confirmed', [peerKey]: peerId, $or: [{ [joinedKey]: { $exists: false } }, { [joinedKey]: 0 }] }, { $set: { [joinedKey]: now } });
          // Read both participants from storage; the other side may have updated
          // while this request was in flight. Never publish a speculative write.
          presence = await db.collection('bookings').findOne({ id }, { projection: { _id: 0 } });
          if (!presence) fail(404, 'الحصة غير موجودة.');
          if (!leaving && presence.status !== 'confirmed') fail(403, 'الحضور المباشر متاح فقط لطرفي الحصة المؤكدة.');
          if (changed.modifiedCount) {
            io.to(`chat:${row.teacher_id}`).to(`chat:${row.student_id}`).emit('booking:presence', bookingPresence(presence));
            if (!leaving && body.joining === true && (row[peerKey] !== peerId || Number(row[key] || 0) <= now)) {
              const noticeKey = isTeacher ? 'teacher_entry_notice_at' : 'student_entry_notice_at';
              const claimed = await db.collection('bookings').updateOne({ id, [peerKey]: peerId, $or: [{ [noticeKey]: { $exists: false } }, { [noticeKey]: { $lte: now - 15000 } }] }, { $set: { [noticeKey]: now } });
              if (claimed.modifiedCount) {
                const target = isTeacher ? row.student_id : row.teacher_id;
                const counterpartPresentUntil = Number(presence[isTeacher ? 'student_present_until' : 'teacher_present_until'] || 0);
                const withinRoomHours = now >= row.start - 900000 && now < Number(row.start) + Number(row.minutes) * 60000 + 300000;
                const ringUntil = withinRoomHours && peerId && presence[peerKey] === peerId && counterpartPresentUntil <= now ? now + 15000 : undefined;
                const notice = { bookingId: id, role: isTeacher ? 'teacher' : 'student', name: user.name, subject: row.subject || '', joinedAt: now, ringUntil };
                io.to(`chat:${target}`).emit('booking:joined', notice);
                if (ringUntil) {
                  const recipientPortal = isTeacher ? 'students' : 'teachers';
                  void sendDevicePush(target, {
                    title: 'مكالمة حصة واردة',
                    body: `${user.name} بانتظارك في الحصة${row.subject ? ` · ${row.subject}` : ''}`,
                    tag: `entry-${id}-${notice.role}`,
                    url: `${recipientPortal}?view=rooms&lesson=${encodeURIComponent(id)}&join=1`,
                    expiresAt: ringUntil,
                  }).catch(() => undefined);
                  void ringNativeLessonDevices(db, nativeCallPush, target, {
                    kind: 'incoming-lesson', id: crypto.randomUUID(), bookingId: id,
                    portal: recipientPortal, caller: String(user.name || '').slice(0, 100), expiresAt: ringUntil,
                  }).catch(() => console.warn('Could not look up native devices for incoming lesson call'));
                }
              }
            }
          }
        }
        const snapshot = bookingPresence(presence);
        return res.json({
          ...snapshot,
          teacherLive: snapshot.teacher_present_until > snapshot.updatedAt,
          studentLive: snapshot.student_present_until > snapshot.updatedAt,
          teacher_joined_at: Number(presence.teacher_joined_at || 0),
          student_joined_at: Number(presence.student_joined_at || 0),
        });
      }
      if (action === 'messages') {
        if (write) await db.collection('messages').insertOne({ id: crypto.randomUUID(), booking_id: id, author_id: user.id, body: field(body.body, 2000), created: Date.now() });
        const messages = await db.collection('messages').find({ booking_id: id }, { projection: { _id: 0 } }).sort({ created: 1 }).limit(500).toArray();
        const users = await db.collection('users').find({ id: { $in: [...new Set(messages.map(m => m.author_id))] } }).toArray();
        const names = new Map(users.map(u => [u.id, u.name]));
        return res.json({ messages: messages.map(m => ({ ...m, name: names.get(m.author_id) || '' })) });
      }
      if (action === 'feedback' && write && user.role === 'students') {
        if (row.student_id !== user.id || row.status === 'cancelled' || Date.now() < Number(row.start)) fail(409, 'يمكن إرسال تقييم الحصة أو الشكوى بعد بدء موعدها.');
        const rating = Number(body.rating || 0);
        if (rating && (!Number.isInteger(rating) || rating < 1 || rating > 5)) fail(400, 'اختر تقييماً بين 1 و5.');
        const review = field(body.review || '', 1500, 0);
        if (rating) await db.collection('ratings').updateOne({ booking_id: id, student_id: user.id }, { $set: { teacher_id: row.teacher_id, rating, review, updated: Date.now() }, $setOnInsert: { id: crypto.randomUUID(), booking_id: id, student_id: user.id, created: Date.now() } }, { upsert: true });
        if (body.report === true) {
          const category = ['teacher_absent', 'teacher_inactive', 'technical', 'conduct', 'content', 'other'].includes(body.category) ? body.category : 'other';
          if (!review) fail(400, 'اكتب ملاحظة توضح سبب الشكوى.');
          const existing = await db.collection('lesson_reports').findOne({ booking_id: id, reporter_id: user.id, status: 'pending' });
          if (!existing) {
            const report = { id: crypto.randomUUID(), booking_id: id, reporter_id: user.id, teacher_id: row.teacher_id, category, note: review, rating: rating || 0, status: 'pending', created: Date.now(), evidence: { lesson_start: Number(row.start), lesson_end: Number(row.start) + Number(row.minutes) * 60000, teacher_joined_at: Number(row.teacher_joined_at || 0), student_joined_at: Number(row.student_joined_at || 0), teacher_last_seen_at: Number(row.teacher_last_seen_at || 0), student_last_seen_at: Number(row.student_last_seen_at || 0), message_count: await db.collection('messages').countDocuments({ booking_id: id }) } };
            await db.collection('lesson_reports').insertOne(report);
            await db.collection('bookings').updateOne({ id }, { $set: { payout_status: 'held', payout_hold_reason: `report:${report.id}` } });
            await audit(user.id, 'booking:report', id);
          }
        }
        return res.json({ ok: true });
      }
      if (action === 'cancellation' && !write) {
        if (row.status !== 'confirmed') fail(409, 'الحصة لم تعد قابلة للإلغاء.');
        return res.json({ quote: row.package_purchase_id ? packageCancellationQuote() : cancellationQuote({ start: row.start, price: row.price, actorRole: user.role, commissionPercent: row.commission_percent ?? 10 }) });
      }
      if (action === 'cancel' && write) {
        if (row.status !== 'confirmed') fail(409, 'الحصة لم تعد قابلة للإلغاء.');
        if (user.role === 'students' && Number(row.start) <= Date.now()) fail(409, 'بعد بدء الحصة استخدم بلاغ عدم حضور الأستاذ إن لم يدخل خلال 10 دقائق.');
        const quote = row.package_purchase_id ? packageCancellationQuote() : cancellationQuote({ start: row.start, price: row.price, actorRole: user.role, commissionPercent: row.commission_percent ?? 10 });
        const cancellation = { status: 'cancelled', room: random(), cancelled_at: Date.now(), cancelled_by: user.role, cancellation_reason: field(body.reason || '', 300, 0), refund_amount: quote.refund, teacher_compensation: quote.teacherCompensation, platform_fee: quote.platformFee };
        const cancelled = await db.collection('bookings').updateOne({ id, status: 'confirmed' }, { $set: cancellation });
        if (!cancelled.modifiedCount) fail(409, 'الحصة لم تعد قابلة للإلغاء.');
        await db.collection('slots').updateOne({ id: row.slot_id }, {
          $pull: { reservations: { booking_id: id } },
          ...(user.role === 'teachers' ? { $push: { withdrawn_ranges: { start: Number(row.start), end: Number(row.start) + Number(row.minutes) * 60000 } } } : {}),
        });
        if (user.role === 'teachers') {
          const withdrawn = await db.collection('slots').findOne({ id: row.slot_id });
          if (withdrawn && !slotHasAvailability(withdrawn) && !(user.free_trial_enabled && bookingStarts(withdrawn, FREE_TRIAL_MINUTES).length) && !await db.collection('bookings').findOne({ slot_id: row.slot_id, status: 'confirmed' })) await db.collection('slots').updateOne({ id: row.slot_id, status: 'open' }, { $set: { status: 'cancelled' } });
        }
        if (row.payment_ref === 'wallet' && quote.refund > 0) {
          await walletAccount(row.student_id);
          await db.collection('wallet_accounts').updateOne({ user_id: row.student_id }, { $inc: { balance: quote.refund }, $set: { updated: Date.now() } });
          await db.collection('wallet_transactions').insertOne({ id: crypto.randomUUID(), user_id: row.student_id, type: 'lesson_refund', amount: quote.refund, reference: `lesson-refund:${id}`, created: Date.now() });
        }
        if (row.package_purchase_id) await restorePackageLesson(row);
        await releaseFreeTrial(db, row);
        await audit(user.id, 'booking:cancel', id);
        io.emit('availability:changed', { id: row.slot_id });
        return res.json({ ok: true, quote });
      }
      if (action === 'report-no-show' && write && user.role === 'students') {
        if (row.status !== 'confirmed') fail(409, 'هذه الحصة لم تعد قابلة لبلاغ عدم الحضور.');
        if (Date.now() < Number(row.start) + 10 * 60000) fail(409, 'يمكن تقديم البلاغ بعد مرور 10 دقائق من موعد الحصة.');
        if (Number(row.teacher_joined_at || 0) > 0) fail(409, 'سجل الحضور يبين أن الأستاذ دخل الغرفة. تواصل مع الدعم لمراجعة الحالة.');
        const quote = row.package_purchase_id ? packageCancellationQuote() : cancellationQuote({ start: row.start, price: row.price, actorRole: 'teachers' });
        const cancelled = await db.collection('bookings').updateOne({ id, status: 'confirmed', $or: [{ teacher_joined_at: 0 }, { teacher_joined_at: { $exists: false } }] }, { $set: { status: 'cancelled', room: random(), cancelled_at: Date.now(), cancelled_by: 'teacher_no_show', cancellation_reason: field(body.reason || 'عدم حضور الأستاذ', 300, 0), refund_amount: quote.refund, teacher_compensation: 0, platform_fee: 0 } });
        if (!cancelled.modifiedCount) fail(409, 'تعذر قبول البلاغ لأن حالة الحضور تغيّرت.');
        await db.collection('slots').updateOne({ id: row.slot_id }, { $pull: { reservations: { booking_id: id } } });
        if (row.payment_ref === 'wallet') {
          await walletAccount(row.student_id);
          await db.collection('wallet_accounts').updateOne({ user_id: row.student_id }, { $inc: { balance: row.price }, $set: { updated: Date.now() } });
          await db.collection('wallet_transactions').insertOne({ id: crypto.randomUUID(), user_id: row.student_id, type: 'lesson_refund', amount: row.price, reference: `lesson-no-show-refund:${id}`, created: Date.now() });
        }
        if (row.package_purchase_id) await restorePackageLesson(row);
        await releaseFreeTrial(db, row);
        await db.collection('lesson_reports').updateOne(
          { booking_id: id, reporter_id: user.id, category: 'teacher_absent' },
          { $set: { teacher_id: row.teacher_id, note: field(body.reason || 'عدم حضور الأستاذ', 300, 0), status: 'upheld', automatic: true, resolved_at: Date.now(), evidence: { lesson_start: Number(row.start), teacher_joined_at: 0, student_joined_at: Number(row.student_joined_at || 0) } }, $setOnInsert: { id: crypto.randomUUID(), booking_id: id, reporter_id: user.id, category: 'teacher_absent', created: Date.now() } },
          { upsert: true },
        );
        await audit(user.id, 'booking:teacher-no-show', id);
        io.emit('availability:changed', { id: row.slot_id });
        return res.json({ ok: true, quote });
      }
      if (action === 'complete' && write && ['teachers', 'students'].includes(user.role)) {
        const scheduledEnd = Number(row.start) + Number(row.minutes) * 60000;
        if (user.role === 'students' && Date.now() < scheduledEnd + 5 * 60000) fail(409, 'لا يمكن إنهاء الحصة تلقائياً قبل انتهاء وقتها الإضافي.');
        if (!Number(row.teacher_joined_at || 0) || !Number(row.student_joined_at || 0)) fail(409, 'لم يكتمل حضور طرفي الحصة، وستبقى قيد المراجعة.');
        await db.collection('bookings').updateOne({ id, status: 'confirmed' }, { $set: { status: 'completed', completed_at: Date.now(), payout_status: row.payout_status === 'held' ? 'held' : 'released', room: random() } });
        return res.json({ ok: true });
      }
      if (action === 'notes' && write && user.role === 'teachers') {
        await db.collection('bookings').updateOne({ id }, { $set: { notes: field(body.notes || '', 5000, 0), resource: field(body.resource || '', 1000, 0) } });
        return res.json({ ok: true });
      }
      if (action === 'rating' && write && user.role === 'students') {
        if (row.student_id !== user.id || row.status !== 'completed') fail(409, 'التقييم متاح بعد إكمال الحصة.');
        const rating = Number(body.rating);
        if (!Number.isInteger(rating) || rating < 1 || rating > 5) fail(400, 'اختر تقييماً بين 1 و5.');
        await db.collection('ratings').updateOne({ booking_id: id, student_id: user.id }, { $set: { teacher_id: row.teacher_id, rating, review: field(body.review || '', 1000, 0), updated: Date.now() }, $setOnInsert: { id: crypto.randomUUID(), booking_id: id, student_id: user.id, created: Date.now() } }, { upsert: true });
        return res.json({ ok: true });
      }
      if (action === 'payment' && write && user.role === 'admin') {
        if (row.payment_ref === 'wallet' || row.package_purchase_id) fail(409, 'الدفعات الإلكترونية تُسجّل تلقائياً ولا يمكن تعديلها يدوياً.');
        await db.collection('bookings').updateOne({ id }, { $set: { paid: body.paid ? 1 : 0, payment_ref: field(body.reference || '', 200, body.paid ? 1 : 0) } });
        await audit(user.id, body.paid ? 'payment:received' : 'payment:reversed', id);
        return res.json({ ok: true });
      }
    }
    fail(404, 'الطلب غير موجود أو غير متاح لحسابك.');
  } catch (error) { next(error); }
});

app.use(express.static(path.join(root, 'dist/client'), {
  maxAge: '1y',
  immutable: true,
  setHeaders(res, filePath) {
      if (filePath.endsWith('favicon.ico') || filePath.endsWith('emtidad-search-icon.png') || filePath.endsWith('robots.txt') || filePath.endsWith('sitemap.xml') || /google[a-f0-9]+\.html$/.test(filePath)) {
        res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
      } else if (filePath.endsWith('index.html')) {
        res.setHeader('Cache-Control', 'no-store');
      } else if (filePath.endsWith('service-worker.js') || filePath.endsWith('.webmanifest')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  },
}));
// Never return (and cache) the portal HTML as a missing JavaScript build chunk.
app.use('/assets', (_req, res) => res.status(404).set('Cache-Control', 'no-store').end());
app.get('*path', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(root, 'dist/client/index.html'));
});
app.use((error, _req, res, _next) => {
  if (!error.status) console.error(error);
  res.status(error.status || 500).json({ error: error.status ? error.message : 'تعذر تنفيذ الطلب الآن. حاول مجدداً.' });
});

export function startPlatformServer({ database, attachmentStore, topupProofStore, port = PORT, portalMode: mode } = {}) {
  portalModeOverride = mode;
  // Existing isolated tests explicitly inject their own disposable database.
  if (database) databaseMigrationHold = false;
  if (database) db = database;
  if (attachmentStore) attachmentBytes = attachmentStore;
  if (topupProofStore) topupProofBytes = topupProofStore;
  return new Promise(resolve => httpServer.listen(port, () => {
    console.log(`Emtidad backend listening on port ${httpServer.address().port}`);
    connect().then(() => console.log('Database connection warmed.')).catch(error => {
      console.error('Database warmup failed:', error.message);
    });
    resolve({ app, httpServer, io });
  }));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void startPlatformServer();
  const shutdown = () => {
    io.close();
    httpServer.close();
    void client?.close();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
