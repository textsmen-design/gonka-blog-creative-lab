import crypto from 'crypto';

const SESSIONS = new Map();
const MAX_FAILS = 10;
const FAILS = new Map();

export function rateLimited(ip) {
  const f = FAILS.get(ip) || 0;
  return f >= MAX_FAILS;
}

export function registerFail(ip) {
  FAILS.set(ip, (FAILS.get(ip) || 0) + 1);
  setTimeout(() => FAILS.set(ip, Math.max(0, (FAILS.get(ip) || 0) - 1)), 60000 * 15);
}

export function resetFails(ip) {
  FAILS.delete(ip);
}

function parseCookies(req) {
  const list = req.headers.cookie;
  if (!list) return {};
  return list.split(';').reduce((acc, cookie) => {
    const parts = cookie.split('=');
    acc[parts[0].trim()] = decodeURIComponent(parts.slice(1).join('='));
    return acc;
  }, {});
}

export function authOk(req) {
  if (process.env.ADMIN_NO_AUTH === '1') return true;
  const cookies = parseCookies(req);
  const sid = cookies.admin_session;
  if (!sid) {
    // Fallback to token for automated tests/scripts
    if (process.env.ADMIN_TOKEN && req.headers.authorization === `Bearer ${process.env.ADMIN_TOKEN}`) {
      return true;
    }
    return false;
  }
  const session = SESSIONS.get(sid);
  if (!session || session.expires < Date.now()) {
    SESSIONS.delete(sid);
    return false;
  }
  session.expires = Date.now() + 24 * 60 * 60 * 1000;
  return true;
}

export function createSession() {
  const sid = crypto.randomBytes(32).toString('hex');
  SESSIONS.set(sid, { expires: Date.now() + 24 * 60 * 60 * 1000 });
  return sid;
}

export function verifyPassword(pwd) {
  const stored = process.env.ADMIN_HASH;
  if (!stored) {
    if (process.env.ADMIN_TOKEN && pwd === process.env.ADMIN_TOKEN) return true;
    return false;
  }
  // stored format: salt:hash
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const derived = crypto.scryptSync(pwd, salt, 64).toString('hex');
  // constant time compare
  return crypto.timingSafeEqual(Buffer.from(derived), Buffer.from(hash));
}

export function generateHash(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pwd, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
