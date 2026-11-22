import crypto from 'node:crypto';
import http2 from 'node:http2';

const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function signToken(header, payload, privateKey) {
  const input = `${encode(header)}.${encode(payload)}`;
  const key = header.alg === 'ES256' ? { key: privateKey, dsaEncoding: 'ieee-p1363' } : privateKey;
  return `${input}.${crypto.sign('sha256', Buffer.from(input), key).toString('base64url')}`;
}

function makeAndroidSender(encodedCredentials) {
  if (!encodedCredentials) return null;
  const credentials = JSON.parse(Buffer.from(encodedCredentials, 'base64').toString('utf8'));
  const { project_id: project, client_email: issuer, private_key: key } = credentials;
  if (!/^[a-z0-9][a-z0-9-]{3,62}$/.test(project) || !issuer || !key) throw new Error('Invalid Android push configuration');
  crypto.createPrivateKey(key);
  const tokenUrl = 'https://oauth2.googleapis.com/token';
  let access, refreshing;
  async function authorize() {
    if (access?.expires > Date.now() + 60000) return access.token;
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const iat = Math.floor(Date.now() / 1000);
      const assertion = signToken({ alg: 'RS256', typ: 'JWT' }, {
        iss: issuer, aud: tokenUrl, scope: 'https://www.googleapis.com/auth/firebase.messaging', iat, exp: iat + 3600,
      }, key);
      const response = await fetch(tokenUrl, {
        method: 'POST', signal: AbortSignal.timeout(4500),
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
      });
      if (!response.ok) throw new Error('Android push authorization failed');
      const result = await response.json();
      access = { token: result.access_token, expires: Date.now() + result.expires_in * 1000 };
      return access.token;
    })();
    try { return await refreshing; }
    finally { refreshing = null; }
  }
  return async (device, call) => {
    const accessToken = await authorize();
    const remainingSeconds = Math.ceil((call.expiresAt - Date.now()) / 1000);
    if (remainingSeconds <= 0) return;
    const response = await fetch(`https://fcm.googleapis.com/v1/projects/${project}/messages:send`, {
      method: 'POST', signal: AbortSignal.timeout(4500),
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: {
        token: device.token,
        android: { priority: 'HIGH', ttl: `${remainingSeconds}s`, restricted_package_name: 'com.mansah.platform' },
        data: { ...call, expiresAt: String(call.expiresAt) },
      } }),
    });
    const result = await response.json();
    if (result.error?.details?.some(detail => detail.errorCode === 'UNREGISTERED')) return 'expired';
    if (!response.ok) throw new Error('Android call push rejected');
  };
}

function makeAppleSender({ APNS_TEAM_ID: team, APNS_KEY_ID: keyId, APNS_KEY_B64: privateKey, APNS_BUNDLE_ID: bundle }) {
  if (!team || !keyId || !privateKey || !bundle) return null;
  const key = crypto.createPrivateKey(Buffer.from(privateKey, 'base64'));
  let authorization, signedAt = 0;
  const connections = new Map();
  function connection(host) {
    const existing = connections.get(host);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const session = http2.connect(host);
    connections.set(host, session);
    session.on('error', () => session.destroy());
    session.on('goaway', () => session.close());
    session.setTimeout(60000, () => session.close());
    session.once('close', () => { if (connections.get(host) === session) connections.delete(host); });
    return session;
  }
  return async (device, call) => {
    if (call.expiresAt <= Date.now()) return;
    const now = Math.floor(Date.now() / 1000);
    if (now - signedAt >= 3000) {
      authorization = 'bearer ' + signToken({ alg: 'ES256', kid: keyId }, { iss: team, iat: now }, key);
      signedAt = now;
    }
    const host = device.environment === 'development' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
    return new Promise((resolve, reject) => {
      let status, body = '';
      const stream = connection(host).request({
        ':method': 'POST', ':path': `/3/device/${device.token}`, authorization,
        'apns-push-type': 'voip', 'apns-topic': `${bundle}.voip`,
        'apns-expiration': '0', 'apns-priority': '10', 'content-type': 'application/json',
      });
      stream.setTimeout(4500, () => stream.destroy(new Error('Apple call push timed out')));
      stream.on('error', reject);
      stream.on('response', headers => { status = headers[':status']; });
      stream.setEncoding('utf8');
      stream.on('data', chunk => { body += chunk; });
      stream.on('end', () => {
        if (status === 200) return resolve();
        if (status === 410 || body.includes('"BadDeviceToken"')) return resolve('expired');
        reject(new Error('Apple call push rejected'));
      });
      stream.end(JSON.stringify({ aps: {}, ...call }));
    });
  };
}

export function nativeCallSenders(env = process.env) {
  const senders = {};
  for (const [platform, create] of [
    ['android', () => makeAndroidSender(env.FCM_SERVICE_ACCOUNT_B64)],
    ['ios', () => makeAppleSender(env)],
  ]) {
    try { senders[platform] = create(); }
    catch { console.error(`Invalid ${platform} lesson call push configuration`); }
  }
  return senders;
}

export function nativeCallDevice(body) {
  const { platform, token, environment } = body;
  if (typeof token !== 'string') return null;
  if (platform === 'ios' && /^[a-f0-9]{32,512}$/.test(token) && ['development', 'production'].includes(environment)) return { platform, token, environment };
  if (platform === 'android' && /^[A-Za-z0-9_:-]{24,512}$/.test(token)) return { platform, token, environment: 'production' };
  return null;
}

export async function ringNativeLessonDevices(db, senders, userId, call) {
  if (!senders.android && !senders.ios) return;
  const devices = await db.collection('native_call_devices').find({ user_id: userId }).limit(20).toArray();
  if (!devices.length) return;
  const account = await db.collection('users').findOne({ id: userId, role: call.portal, status: 'active' });
  if (!account) return;
  await Promise.all(devices.map(async device => {
    const send = senders[device.platform];
    if (!send || call.expiresAt <= Date.now()) return;
    const session = await db.collection('sessions').findOne({ token: device.session_token, user_id: userId, expires: { $gt: Date.now() } });
    if (!session || call.expiresAt <= Date.now()) return;
    try {
      if (await send(device, call) === 'expired') {
        await db.collection('native_call_devices').deleteOne({ platform: device.platform, token: device.token, session_token: device.session_token });
      }
    } catch { console.warn(`Could not deliver ${device.platform} incoming lesson call`); }
  }));
}
