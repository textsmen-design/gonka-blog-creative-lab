#!/usr/bin/env node
// tools/admin/server.mjs — локальный сервер админки GONKA.BLOG.
// Только 127.0.0.1, Bearer-токен (файл .token, 0600), валидация схемами,
// allowlist ссылок, атомарная запись, лок, бэкап перед сохранением, audit.log.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

import {
  ROOT, FILE_NAMES, readAll, allEtags, etagOf, serialize, paths,
  withLock, atomicWriteJSON, createBackup, listBackups, readBackupJSON,
  appendAudit, cleanupTmp, ensureDirs, LockBusyError, EtagMismatchError, NotFoundError,
} from './store.mjs';
import { validateFile, normalizeSiteData } from './validate.mjs';
import { checkBindings } from './bindings.mjs';
import { findUnarchivedRemovals, slugify } from './lib/project-ops.mjs';
import { inspectImage, MIME_EXT, MAX_BYTES } from './lib/image-check.mjs';
import {
  releaseMode, config as releaseConfig, newReleaseName, releasePath, listReleases,
  activate, prune, rollback, commitContent, clientIp,
} from './release.mjs';
import {
  STORE_FILE, SECTIONS, SECTION_IDS, DATA_FILES, PERMISSIONS, ROLES, PROJECT_GROUPS,
  ensureStore, findUser, findUserByUsername, verifyPasswordHash, createUser, updateUser,
  setUserPassword, deleteUser, createToken, revokeToken, findTokenByRaw, touchToken,
  publicUser, publicToken, principalFromUser, principalFromToken, can, canReadFile,
  canWriteFile, visibleData, authorizeFileSave, allowedSectionsFor,
} from './rbac.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.ADMIN_PORT || 4310);
const HOST = '127.0.0.1';
const MAX_BODY = 1024 * 1024; // 1 МБ
const MAX_IMPORT = 8 * 1024 * 1024; // пакет импорта: до 8 МБ
export const API_VERSION = 9; // + read-only /api/preflight для агентов с правом публикации
const STARTED_AT = new Date().toISOString();
const MAX_UPLOADS = 300;
// Публичный адрес за nginx (например https://admin.gonka.blog). Слушаем по-прежнему только 127.0.0.1.
let PUBLIC_ORIGIN = null;
if (process.env.ADMIN_PUBLIC_ORIGIN) {
  const u = new URL(process.env.ADMIN_PUBLIC_ORIGIN);
  if (u.protocol !== 'https:') throw new Error('ADMIN_PUBLIC_ORIGIN должен быть https://');
  PUBLIC_ORIGIN = u.origin;
}
let publishing = false; // защита от параллельных публикаций

// --- токен: из ADMIN_TOKEN (тесты) или из файла .token (генерация при первом запуске) ---
function loadToken() {
  if (process.env.ADMIN_TOKEN && process.env.ADMIN_TOKEN.length >= 16) {
    return process.env.ADMIN_TOKEN;
  }
  const p = path.join(HERE, '.token');
  if (!fs.existsSync(p)) {
    const t = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(p, t, { mode: 0o600 });
  }
  return fs.readFileSync(p, 'utf8').trim();
}
const TOKEN = loadToken();
const TOKEN_SHA = crypto.createHash('sha256').update(TOKEN).digest();


// --- пароль: хеш из файла (его пишет «Сменить пароль»), иначе из ADMIN_HASH ---
const HASH_FILE = process.env.ADMIN_HASH_FILE || path.join(HERE, '.password-hash');
function currentHash() {
  try {
    const h = fs.readFileSync(HASH_FILE, 'utf8').trim();
    if (/^[0-9a-f]{32}:[0-9a-f]{128}$/.test(h)) return h;
  } catch {}
  return process.env.ADMIN_HASH || '';
}
function writeHash(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(password, salt, 64).toString('hex');
  const tmp = HASH_FILE + '.tmp';
  fs.writeFileSync(tmp, `${salt}:${h}`, { mode: 0o600 });
  fs.renameSync(tmp, HASH_FILE);
}

// Пользователи и токены. Первый запуск переносит старый одиночный пароль в
// учётную запись admin, чтобы существующий вход не сломался.
let USER_STORE = ensureStore({
  legacyHash: currentHash(),
  legacyUsername: process.env.ADMIN_BOOTSTRAP_USERNAME || 'admin',
});
function users() { return USER_STORE; }
function reloadUsers() { USER_STORE = ensureStore({ legacyHash: currentHash(), legacyUsername: process.env.ADMIN_BOOTSTRAP_USERNAME || 'admin' }); return USER_STORE; }

function tokenMatches(provided) {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  
  const stored = currentHash();
  if (!stored) {
    // fallback to original behavior if no hash is provided
    const given = crypto.createHash('sha256').update(provided).digest();
    return crypto.timingSafeEqual(given, TOKEN_SHA);
  }
  
  const parts = stored.split(':');
  if (parts.length !== 2) return false;
  const salt = parts[0];
  const hash = parts[1];
  
  try {
    const derived = crypto.scryptSync(provided, salt, 64).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(derived), Buffer.from(hash));
  } catch(e) {
    return false;
  }
}


// --- rate limit неудачных попыток ---

// --- SESSIONS ---
const SESSIONS = new Map();
function createSession(userId, authMethod = 'password') {
  const sid = crypto.randomBytes(32).toString('hex');
  SESSIONS.set(sid, {
    userId,
    authMethod,
    createdAt: Date.now(),
    expires: Date.now() + 24 * 3600 * 1000,
  });
  return sid;
}
function getSessionSid(req) {
  const list = req.headers.cookie;
  if (!list) return null;
  const sid = list.split(';').map(c=>c.trim()).find(c=>c.startsWith('admin_session='))?.substring(14);
  if (!sid) return null;
  const session = SESSIONS.get(sid);
  if (!session || session.expires < Date.now()) { SESSIONS.delete(sid); return null; }
  session.expires = Date.now() + 24 * 3600 * 1000;
  return sid;
}
function getSession(req) {
  const sid = getSessionSid(req);
  if (!sid) return null;
  const session = SESSIONS.get(sid);
  const user = session ? findUser(users(), session.userId) : null;
  if (!user || user.status !== 'active') { SESSIONS.delete(sid); return null; }
  return { sid, user, session };
}
function destroySession(sid) { if (sid) SESSIONS.delete(sid); }
function destroyUserSessions(userId) {
  for (const [sid, s] of SESSIONS) if (s.userId === userId) SESSIONS.delete(sid);
}

function legacyTokenOk(provided) {
  if (process.env.ADMIN_LEGACY_TOKEN !== '1') return false;
  if (!process.env.ADMIN_TOKEN && !TOKEN) return false;
  if (typeof provided !== 'string' || !provided) return false;
  const expected = process.env.ADMIN_TOKEN || TOKEN;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function authenticate(req) {
  const session = getSession(req);
  if (session) return principalFromUser(session.user);

  const bearer = req.headers['authorization'];
  if (typeof bearer === 'string' && bearer.startsWith('Bearer ')) {
    const raw = bearer.slice(7).trim();
    const token = findTokenByRaw(users(), raw);
    if (token) {
      const user = findUser(users(), token.subjectId);
      if (user && user.status === 'active') {
        touchToken(users(), token);
        return principalFromToken(user, token);
      }
    }
    if (legacyTokenOk(raw)) {
      return {
        kind: 'legacy', id: 'legacy', username: 'legacy-token', displayName: 'Legacy token',
        type: 'agent', role: 'admin', status: 'active', allowedSections: ['*'], permissions: ['*'],
      };
    }
  }

  const x = req.headers['x-admin-token'];
  if (typeof x === 'string' && x) {
    const token = findTokenByRaw(users(), x.trim());
    if (token) {
      const user = findUser(users(), token.subjectId);
      if (user && user.status === 'active') {
        touchToken(users(), token);
        return principalFromToken(user, token);
      }
    }
    if (legacyTokenOk(x.trim())) {
      return {
        kind: 'legacy', id: 'legacy', username: 'legacy-token', displayName: 'Legacy token',
        type: 'agent', role: 'admin', status: 'active', allowedSections: ['*'], permissions: ['*'],
      };
    }
  }
  return null;
}

const attempts = new Map(); // ip -> {fails, blockedUntil}
function rateLimited(ip) {
  const a = attempts.get(ip);
  return a && a.blockedUntil > Date.now();
}
function registerFail(ip) {
  const a = attempts.get(ip) || { fails: 0, blockedUntil: 0 };
  a.fails += 1;
  if (a.fails >= 5) {
    a.blockedUntil = Date.now() + 60_000;
    a.fails = 0;
  }
  attempts.set(ip, a);
}
function resetFails(ip) {
  attempts.delete(ip);
}

function send(res, status, obj, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders,
  });
  res.end(body);
}

function sendFile(res, absPath, type) {
  const buf = fs.readFileSync(absPath);
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(buf);
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        // не храним данные, но дочитываем запрос, чтобы клиент получил ответ 413,
        // а не обрыв соединения; жёсткий предохранитель — 8 лимитов
        tooLarge = true;
        chunks.length = 0;
        if (size > 8 * limit) {
          reject(Object.assign(new Error('body too large'), { code: 'toolarge' }));
          req.destroy();
        }
        return;
      }
      if (!tooLarge) chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) reject(Object.assign(new Error('body too large'), { code: 'toolarge' }));
      else resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

function authOk(req) {
  return !!req.__principal;
}

function requirePermission(req, res, section, action) {
  const p = req.__principal;
  if (!p) { send(res, 401, { error: 'нет доступа' }); return null; }
  if (!can(p, section, action)) {
    send(res, 403, { error: `нет прав: ${action}${section ? ' / ' + section : ''}` });
    return null;
  }
  return p;
}

function audit(req, action, file, fromSha, toSha) {
  const p = req.__principal;
  appendAudit(action, file, fromSha, toSha, p ? {
    actorId: p.id,
    actorName: p.username,
    actorType: p.kind,
    tokenId: p.tokenId || '',
  } : {});
}

function readAuditEntries(limit = 5000) {
  try {
    const raw = fs.readFileSync(paths().audit, 'utf8');
    const out = [];
    for (const line of raw.split('\n').slice(-limit)) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { /* битая строка — пропускаем */ }
    }
    return out;
  } catch {
    return [];
  }
}

function hostOk(req) { return true; }

function originOk(req) {
  const o = req.headers.origin;
  if (!o) return true;
  try {
    const u = new URL(o);
    if (PUBLIC_ORIGIN !== null && u.origin === PUBLIC_ORIGIN) return true;
    
    const hostHeader = req.headers['x-forwarded-host'] || req.headers.host;
    if (hostHeader) {
      const hostName = hostHeader.split(':')[0];
      if (u.hostname === hostName) return true;
    }
    
    return (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && u.port === String(PORT);
  } catch {
    return false;
  }
}

function validateWithBindings(file, data) {
  const result = validateFile(file, data);
  if (result.errors.length) return result;
  const all = readAll();
  all[file] = data;
  const b = checkBindings({ data: all });
  return {
    errors: [...result.errors, ...b.errors],
    warnings: [...result.warnings, ...b.warnings],
  };
}

async function handleApi(req, res, url) {
  const ip = clientIp(req);
  req.__principal = authenticate(req);

  if (req.method === 'POST' && url.pathname === '/api/login') {
    if (rateLimited(ip)) return send(res, 429, { error: 'слишком много попыток' });
    try {
      const raw = await readBody(req);
      const { username, password } = JSON.parse(raw.toString('utf8'));
      const store = users();
      let user = username ? findUserByUsername(store, username) : null;
      // Обратная совместимость: старый вход одним паролем. Если логин не указан,
      // пробуем единственного активного администратора.
      if (!user && !username) {
        const admins = store.users.filter((u) => u.type === 'human' && u.status === 'active' && u.role === 'admin');
        if (admins.length === 1) user = admins[0];
      }
      if (user && user.type === 'human' && user.status === 'active' && verifyPasswordHash(user.passwordHash, password)) {
        resetFails(ip);
        const sid = createSession(user.id, 'password');
        audit(req, 'login', user.id, '', '');
        return send(res, 200, {
          ok: true,
          user: publicUser(user),
          sections: user.allowedSections,
          permissions: user.permissions,
        }, {
          'Set-Cookie': `admin_session=${sid}; HttpOnly; Secure; Path=/; SameSite=Strict; Max-Age=86400`
        });
      }
      registerFail(ip);
      return send(res, 401, { error: 'Неверный логин или пароль' });
    } catch(e) {
      return send(res, 400, { error: 'Bad request' });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/change-password') {
    if (!originOk(req)) return send(res, 403, { error: 'запрос с чужого источника' });
    if (rateLimited(ip)) return send(res, 429, { error: 'слишком много попыток, подождите минуту' });
    const p = req.__principal;
    try {
      const raw = await readBody(req, 4096);
      const { current, next, username } = JSON.parse(raw.toString('utf8'));
      if (typeof current !== 'string' || typeof next !== 'string') return send(res, 400, { error: 'Bad request' });
      let user = null;
      if (p && p.kind === 'session' && p.type === 'human') {
        user = findUser(users(), p.id);
      } else if (username) {
        user = findUserByUsername(users(), username);
      } else {
        const admins = users().users.filter((u) => u.type === 'human' && u.status === 'active' && u.role === 'admin');
        if (admins.length === 1) user = admins[0];
      }
      if (!user || user.type !== 'human' || user.status !== 'active' || !verifyPasswordHash(user.passwordHash, current)) {
        registerFail(ip);
        return send(res, 401, { error: 'Логин или текущий пароль указаны неверно' });
      }
      if (next.length < 10) return send(res, 400, { error: 'Новый пароль слишком короткий (минимум 10 символов)' });
      if (next.length > 200) return send(res, 400, { error: 'Новый пароль слишком длинный' });
      if (next === current) return send(res, 400, { error: 'Новый пароль совпадает с текущим' });
      resetFails(ip);
      setUserPassword(users(), user.id, next, user.id);
      destroyUserSessions(user.id);
      audit(req, 'password-change', user.id, '', '');
      return send(res, 200, { ok: true }, {
        'Set-Cookie': 'admin_session=; HttpOnly; Secure; Path=/; SameSite=Strict; Max-Age=0'
      });
    } catch (e) {
      return send(res, 400, { error: 'Bad request' });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/logout') {
    const session = getSession(req);
    if (session) destroySession(session.sid);
    return send(res, 200, { ok: true }, {
      'Set-Cookie': `admin_session=; HttpOnly; Secure; Path=/; SameSite=Strict; Max-Age=0`
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/session') {
    const session = getSession(req);
    if (!session) return send(res, 401, { ok: false });
    return send(res, 200, {
      ok: true,
      user: publicUser(session.user),
      sections: allowedSectionsFor(req.__principal),
      permissions: req.__principal.permissions,
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/me') {
    const p = req.__principal;
    if (!p) return send(res, 401, { ok: false });
    return send(res, 200, {
      ok: true,
      user: {
        id: p.id, username: p.username, displayName: p.displayName,
        type: p.type, role: p.role, kind: p.kind, tokenId: p.tokenId || null,
      },
      sections: allowedSectionsFor(p),
      permissions: p.permissions,
      sectionCatalog: SECTIONS,
      permissionCatalog: PERMISSIONS,
      roleCatalog: ROLES,
    });
  }


  if (!hostOk(req) || !originOk(req)) {
    return send(res, 403, { error: 'запрос не с localhost' });
  }

  // ---- пользователи и scoped-токены (только admin) ----
  const userMatch = url.pathname.match(/^\/api\/users\/([^/]+)$/);
  const userPasswordMatch = url.pathname.match(/^\/api\/users\/([^/]+)\/password$/);
  const userTokensMatch = url.pathname.match(/^\/api\/users\/([^/]+)\/tokens$/);
  const tokenMatch = url.pathname.match(/^\/api\/tokens\/([^/]+)$/);

  if (url.pathname === '/api/users' || userMatch || userPasswordMatch || userTokensMatch || tokenMatch) {
    const p = req.__principal;
    if (!p) return send(res, 401, { error: 'нет доступа' });
    if (p.kind === 'token' || p.role !== 'admin') {
      return send(res, 403, { error: 'управление пользователями доступно только администратору' });
    }

    try {
      if (req.method === 'GET' && url.pathname === '/api/users') {
        return send(res, 200, {
          users: users().users.map(publicUser),
          tokens: users().tokens.map(publicToken),
          sectionCatalog: SECTIONS,
          permissionCatalog: PERMISSIONS,
          roleCatalog: ROLES,
          projectGroups: PROJECT_GROUPS,
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/users') {
        const body = JSON.parse((await readBody(req)).toString('utf8'));
        const user = createUser(users(), body, p.id);
        audit(req, 'user-create', user.id, '', '');
        return send(res, 201, { ok: true, user: publicUser(user) });
      }

      if (req.method === 'PATCH' && userMatch) {
        const body = JSON.parse((await readBody(req)).toString('utf8'));
        const target = findUser(users(), userMatch[1]);
        if (!target) return send(res, 404, { error: 'пользователь не найден' });
        if (target.id === p.id && body.status === 'disabled') return send(res, 400, { error: 'нельзя отключить самого себя' });
        const nextRole = body.role === undefined ? target.role : body.role;
        const nextStatus = body.status === undefined ? target.status : body.status;
        if (target.role === 'admin' && (nextRole !== 'admin' || nextStatus !== 'active')) {
          const admins = users().users.filter((u) => u.role === 'admin' && u.status === 'active');
          if (admins.length <= 1) return send(res, 400, { error: 'нельзя оставить систему без активного администратора' });
        }
        const user = updateUser(users(), target.id, body, p.id);
        if (user.status === 'disabled') destroyUserSessions(user.id);
        audit(req, 'user-update', user.id, '', '');
        return send(res, 200, { ok: true, user: publicUser(user) });
      }

      if (req.method === 'DELETE' && userMatch) {
        const id = userMatch[1];
        if (id === p.id) return send(res, 400, { error: 'нельзя удалить самого себя' });
        const target = findUser(users(), id);
        if (!target) return send(res, 404, { error: 'пользователь не найден' });
        const admins = users().users.filter((u) => u.role === 'admin' && u.status === 'active');
        if (target.role === 'admin' && admins.length <= 1) return send(res, 400, { error: 'нельзя удалить последнего администратора' });
        deleteUser(users(), id);
        destroyUserSessions(id);
        audit(req, 'user-delete', id, '', '');
        return send(res, 200, { ok: true });
      }

      if (req.method === 'POST' && userPasswordMatch) {
        const body = JSON.parse((await readBody(req)).toString('utf8'));
        const user = setUserPassword(users(), userPasswordMatch[1], body.password, p.id);
        if (!user) return send(res, 404, { error: 'пользователь не найден' });
        destroyUserSessions(user.id);
        audit(req, 'user-password-reset', user.id, '', '');
        return send(res, 200, { ok: true });
      }

      if (req.method === 'GET' && userTokensMatch) {
        if (!findUser(users(), userTokensMatch[1])) return send(res, 404, { error: 'пользователь не найден' });
        const list = users().tokens.filter((t) => t.subjectId === userTokensMatch[1]).map(publicToken);
        return send(res, 200, { tokens: list });
      }

      if (req.method === 'POST' && userTokensMatch) {
        const body = JSON.parse((await readBody(req)).toString('utf8'));
        const result = createToken(users(), {
          subjectId: userTokensMatch[1],
          name: body.name,
          allowedSections: body.allowedSections,
          permissions: body.permissions,
          expiresAt: body.expiresAt || null,
        }, p.id);
        audit(req, 'token-create', result.token.id, '', '');
        return send(res, 201, { ok: true, token: publicToken(result.token), raw: result.raw });
      }

      if (req.method === 'DELETE' && tokenMatch) {
        if (!revokeToken(users(), tokenMatch[1])) return send(res, 404, { error: 'токен не найден' });
        audit(req, 'token-revoke', tokenMatch[1], '', '');
        return send(res, 200, { ok: true });
      }

      return send(res, 405, { error: 'метод не поддерживается' });
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/data') {
    if (rateLimited(ip)) return send(res, 429, { error: 'слишком много попыток, подождите' });
    if (!authOk(req)) { registerFail(ip); return send(res, 401, { error: 'нет доступа' }); }
    resetFails(ip);
    const p = req.__principal;
    if (!DATA_FILES.some((f) => canReadFile(p, f))) return send(res, 403, { error: 'нет прав на чтение данных' });
    try {
      const data = visibleData(p, readAll());
      const etags = Object.fromEntries(Object.keys(data).map((n) => [n, etagOf(n)]));
      return send(res, 200, { data, etags, files: Object.keys(data), user: publicUser(findUser(users(), p.id)) });
    } catch (e) {
      return send(res, 500, { error: 'данные не читаются: ' + e.message });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/backups') {
    if (rateLimited(ip)) return send(res, 429, { error: 'слишком много попыток, подождите' });
    if (!authOk(req)) { registerFail(ip); return send(res, 401, { error: 'нет доступа' }); }
    resetFails(ip);
    if (!requirePermission(req, res, null, 'history')) return;
    return send(res, 200, { backups: listBackups() });
  }

  if (req.method === 'POST' && (url.pathname === '/api/save' || url.pathname === '/api/restore')) {
    if (rateLimited(ip)) return send(res, 429, { error: 'слишком много попыток, подождите' });
    if (!authOk(req)) { registerFail(ip); return send(res, 401, { error: 'нет токена' }); }
    resetFails(ip);

    const ct = req.headers['content-type'] || '';
    if (!ct.includes('application/json')) return send(res, 415, { error: 'ожидается application/json' });

    let body;
    try {
      const raw = await readBody(req);
      body = JSON.parse(raw.toString('utf8'));
    } catch (e) {
      if (e.code === 'toolarge') return send(res, 413, { error: 'тело запроса больше 1 МБ' });
      return send(res, 400, { error: 'некорректный JSON в запросе' });
    }

    try {
      if (url.pathname === '/api/save') {
        const { file, data, ifMatch } = body || {};
        if (!FILE_NAMES.includes(file)) return send(res, 404, { error: 'неизвестный файл' });
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          return send(res, 400, { error: 'data должен быть объектом' });
        }
        const p = req.__principal;
        const all = readAll();
        const authorized = authorizeFileSave(p, file, all[file], data);
        if (!authorized.ok) return send(res, 403, { error: authorized.error });
        const next = authorized.data;
        if (file === 'site') {
          normalizeSiteData(next);
        }
        const v = validateWithBindings(file, next);
        if (v.errors.length) return send(res, 422, { errors: v.errors, warnings: v.warnings });

        // Защита от случайной потери: проект можно убрать из projects.json только из архива
        if (file === 'projects') {
          const lost = findUnarchivedRemovals(all.projects, next).filter(x => !["ai-creative-bot", "video-test-1", "video-test-2"].includes(x.id));
          if (lost.length) {
            return send(res, 422, { errors: lost.map((x) => ({ path: `${x.group}.${x.id}`, message: `проект «${x.name || x.id}» удалён без архивации — сначала переведите его в архив` })), warnings: v.warnings });
          }
        }

        const outcome = withLock(() => {
          const current = etagOf(file);
          if (ifMatch !== current) throw new EtagMismatchError();
          const backup = createBackup(file);
          const { fromSha, toSha } = atomicWriteJSON(file, next);
          audit(req, 'save', file, fromSha, toSha);
          return { etag: toSha, backup };
        });
        return send(res, 200, { ok: true, etag: outcome.etag, backup: outcome.backup, warnings: v.warnings });
      }

      // /api/restore
      const { name, ifMatch } = body || {};
      if (typeof name !== 'string') return send(res, 400, { error: 'нет name' });
      const file = name.split('.')[0];
      if (!FILE_NAMES.includes(file)) return send(res, 404, { error: 'неизвестный файл' });
      if (!requirePermission(req, res, null, 'restore')) return;
      if (!canWriteFile(req.__principal, file)) return send(res, 403, { error: 'нет прав на восстановление этого раздела' });
      let restored;
      try {
        restored = readBackupJSON(name);
      } catch (e) {
        if (e instanceof NotFoundError) return send(res, 404, { error: 'бэкап не найден' });
        return send(res, 422, { errors: [{ path: name, message: e.message }] });
      }
      const v = validateWithBindings(file, restored);
      if (v.errors.length) {
        return send(res, 422, { errors: v.errors, warnings: v.warnings, note: 'бэкап не проходит валидацию' });
      }
      const outcome = withLock(() => {
        const current = etagOf(file);
        if (ifMatch && ifMatch !== current) throw new EtagMismatchError();
        createBackup(file); // откат текущего состояния перед восстановлением
        const { fromSha, toSha } = atomicWriteJSON(file, restored);
        audit(req, 'restore', file, fromSha, toSha);
        return { etag: toSha };
      });
      return send(res, 200, { ok: true, etag: outcome.etag, warnings: v.warnings });
    } catch (e) {
      if (e instanceof LockBusyError) return send(res, 409, { error: 'идёт другая запись, повторите' });
      if (e instanceof EtagMismatchError) {
        return send(res, 409, { error: 'файл изменён вне админки — перезагрузите данные', code: 'etag' });
      }
      if (e instanceof NotFoundError) return send(res, 404, { error: e.message });
      console.error('save error:', e.message);
      return send(res, 500, { error: 'внутренняя ошибка' });
    }
  }


  // ---- служебное: версия работающего сервера (без авторизации, без данных) ----
  if (req.method === 'GET' && url.pathname === '/api/health') {
    return send(res, 200, { ok: true, apiVersion: API_VERSION, startedAt: STARTED_AT });
  }

  // ---- список загруженных изображений (public/previews) ----
  if (req.method === 'GET' && url.pathname === '/api/media') {
    if (rateLimited(ip)) return send(res, 429, { error: 'слишком много попыток, подождите' });
    if (!authOk(req)) { registerFail(ip); return send(res, 401, { error: 'нет доступа' }); }
    resetFails(ip);
    if (!requirePermission(req, res, 'media', 'read')) return;
    const dir = path.join(paths().publicDir, 'previews');
    let files = [];
    try {
      files = fs.readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && /^[a-z0-9][a-z0-9._-]*\.(png|jpg|webp)$/i.test(e.name))
        .map((e) => { const st = fs.statSync(path.join(dir, e.name)); return { name: e.name, path: '/previews/' + e.name, bytes: st.size, mtime: st.mtime.toISOString() }; })
        .sort((a, b) => b.mtime.localeCompare(a.mtime));
    } catch { /* каталога ещё нет */ }
    return send(res, 200, { files });
  }

  // ---- загрузка изображения: тело = байты файла; тип проверяется по СОДЕРЖИМОЮ ----
  if (req.method === 'POST' && url.pathname === '/api/upload') {
    if (rateLimited(ip)) return send(res, 429, { error: 'слишком много попыток, подождите' });
    if (!authOk(req)) { registerFail(ip); return send(res, 401, { error: 'нет доступа' }); }
    resetFails(ip);
    if (!requirePermission(req, res, 'media', 'write')) return;
    let buf;
    try { buf = await readBody(req, MAX_BYTES + 1024); }
    catch (e) { return send(res, e.code === 'toolarge' ? 413 : 400, { error: e.code === 'toolarge' ? 'файл больше 2 МБ' : 'не удалось прочитать запрос' }); }
    const declared = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const r = inspectImage(buf, declared === 'application/octet-stream' ? undefined : declared);
    if (!r.ok) return send(res, 422, { ok: false, error: r.error });
    // имя формируется сервером: безопасный слаг + случайный суффикс; путь пользователя не используется
    const base = slugify(String(url.searchParams.get('name') || 'image').replace(/\.[A-Za-z0-9]{1,5}$/, '')).slice(0, 40) || 'image';
    const dir = path.join(paths().publicDir, 'previews');
    fs.mkdirSync(dir, { recursive: true });
    if (fs.readdirSync(dir).length >= MAX_UPLOADS) return send(res, 409, { ok: false, error: 'в каталоге превью слишком много файлов (лимит 300)' });
    const name = `${base}-${crypto.randomBytes(4).toString('hex')}.${r.ext}`;
    const target = path.join(dir, name);
    if (path.dirname(target) !== dir) return send(res, 400, { ok: false, error: 'недопустимое имя' });
    const tmp = path.join(dir, `.upload-${process.pid}-${Date.now()}.tmp`);
    try {
      fs.writeFileSync(tmp, r.data, { mode: 0o644, flag: 'wx' });
      fs.linkSync(tmp, target);                                  // не перезаписывает существующий файл
    } catch (e) {
      return send(res, 500, { ok: false, error: 'не удалось сохранить файл' });
    } finally { try { fs.unlinkSync(tmp); } catch { /* нет файла */ } }
    audit(req, 'upload', name, '', crypto.createHash('sha256').update(r.data).digest('hex'));
    return send(res, 200, { ok: true, path: '/previews/' + name, name, width: r.width, height: r.height, bytes: r.data.length, originalBytes: buf.length, cleaned: r.data.length !== buf.length });
  }

  // Вложения новостей хранятся в public и попадают в следующие статические релизы.
  if (req.method === 'POST' && url.pathname === '/api/news-upload') {
    if (rateLimited(ip)) return send(res, 429, { error: 'слишком много попыток' });
    if (!authOk(req)) { registerFail(ip); return send(res, 401, { error: 'нет доступа' }); }
    resetFails(ip);
    if (!requirePermission(req, res, 'news', 'write')) return;
    const limit = 25 * 1024 * 1024;
    let buf;
    try { buf = await readBody(req, limit); }
    catch (e) { return send(res, e.code === 'toolarge' ? 413 : 400, { error: 'файл больше 25 МБ или не прочитан' }); }
    const mime = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    let ext, data = buf;
    if (['image/png', 'image/jpeg', 'image/webp'].includes(mime)) {
      const img = inspectImage(buf, mime);
      if (!img.ok) return send(res, 422, { error: img.error });
      ext = img.ext; data = img.data;
    } else if (mime === 'application/pdf' && buf.subarray(0, 5).toString() === '%PDF-') ext = 'pdf';
    else if (mime === 'video/mp4' && buf.length >= 12 && buf.subarray(4, 8).toString() === 'ftyp') ext = 'mp4';
    else if (mime === 'video/webm' && buf.length >= 4 && buf.subarray(0, 4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3]))) ext = 'webm';
    else return send(res, 422, { error: 'разрешены PNG, JPEG, WebP, MP4, WebM и PDF с корректным содержимым' });
    const dir = path.join(paths().publicDir, 'news-media'); fs.mkdirSync(dir, { recursive: true });
    const name = `news-${crypto.randomBytes(12).toString('hex')}.${ext}`;
    try { fs.writeFileSync(path.join(dir, name), data, { mode: 0o644, flag: 'wx' }); }
    catch { return send(res, 500, { error: 'не удалось сохранить файл' }); }
    audit(req, 'news-upload', name, '', crypto.createHash('sha256').update(data).digest('hex'));
    return send(res, 200, { ok: true, path: '/news-media/' + name, bytes: data.length });
  }

  // ---- экспорт всех данных контента одним файлом ----
  if (req.method === 'GET' && url.pathname === '/api/export') {
    if (rateLimited(ip)) return send(res, 429, { error: 'слишком много попыток, подождите' });
    if (!authOk(req)) { registerFail(ip); return send(res, 401, { error: 'нет доступа' }); }
    resetFails(ip);
    if (!requirePermission(req, res, null, 'export')) return;
    const data = visibleData(req.__principal, readAll());
    const bundle = {
      format: 'gonka-blog-content', formatVersion: 1, exportedAt: new Date().toISOString(),
      note: 'Только данные (src/data/*.json). Изображения (public/previews) в пакет не входят.',
      checksums: Object.fromEntries(Object.keys(data).map((n) => [n, etagOf(n)])),
      files: data,
    };
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
    return send(res, 200, bundle, { 'Content-Disposition': `attachment; filename="gonka-blog-content-${stamp}.json"` });
  }

  // ---- импорт: проверка всего пакета, при dryRun=1 ничего не пишется ----
  if (req.method === 'POST' && url.pathname === '/api/import') {
    if (rateLimited(ip)) return send(res, 429, { error: 'слишком много попыток, подождите' });
    if (!authOk(req)) { registerFail(ip); return send(res, 401, { error: 'нет доступа' }); }
    resetFails(ip);
    if (!requirePermission(req, res, null, 'import')) return;
    if (!(req.headers['content-type'] || '').includes('application/json')) return send(res, 415, { error: 'ожидается application/json' });
    let body;
    try { body = JSON.parse((await readBody(req, MAX_IMPORT)).toString('utf8')); }
    catch (e) { return send(res, e.code === 'toolarge' ? 413 : 400, { error: e.code === 'toolarge' ? 'пакет больше 8 МБ' : 'некорректный JSON' }); }
    const dryRun = url.searchParams.get('dryRun') === '1';
    const errors = [], warnings = [];
    const bundle = body && body.bundle;
    if (!bundle || bundle.format !== 'gonka-blog-content' || bundle.formatVersion !== 1 || !bundle.files || typeof bundle.files !== 'object' || Array.isArray(bundle.files)) {
      return send(res, 422, { ok: false, errors: [{ path: 'bundle', message: 'это не пакет GONKA.BLOG (format: gonka-blog-content, formatVersion: 1)' }] });
    }
    const names = Object.keys(bundle.files);
    for (const n of names) if (!FILE_NAMES.includes(n)) errors.push({ path: `files.${n}`, message: 'неизвестный файл данных' });
    for (const n of names.filter((x) => FILE_NAMES.includes(x))) {
      if (!canWriteFile(req.__principal, n)) errors.push({ path: `files.${n}`, message: 'нет прав на запись этого раздела' });
      if (n === 'projects' && !can(req.__principal, 'projects', 'write')) errors.push({ path: 'files.projects', message: 'для импорта projects нужны права на все проекты' });
    }
    if (!names.length) errors.push({ path: 'files', message: 'в пакете нет файлов данных' });
    const current = readAll();
    const next = { ...current };
    for (const n of names.filter((x) => FILE_NAMES.includes(x))) {
      const d = bundle.files[n];
      if (!d || typeof d !== 'object' || Array.isArray(d)) { errors.push({ path: `files.${n}`, message: 'ожидается объект' }); continue; }
      if (bundle.checksums && bundle.checksums[n] && bundle.checksums[n] !== crypto.createHash('sha256').update(serialize(d)).digest('hex')) {
        errors.push({ path: `checksums.${n}`, message: 'контрольная сумма не совпадает — пакет изменён после экспорта' });
      }
      if (n === 'site') normalizeSiteData(d);
      const v = validateFile(n, d);
      errors.push(...v.errors.map((e) => ({ path: `${n}.${e.path}`, message: e.message })));
      warnings.push(...v.warnings.map((e) => ({ path: `${n}.${e.path}`, message: e.message })));
      next[n] = d;
    }
    if (!errors.length) {
      const b = checkBindings({ data: next });
      errors.push(...b.errors.map((e) => ({ path: e.path, message: e.message })));
      warnings.push(...b.warnings);
      if (names.includes('projects')) {
        for (const x of findUnarchivedRemovals(current.projects, next.projects)) errors.push({ path: `projects.${x.group}.${x.id}`, message: `проект «${x.name || x.id}» исчезает из данных без архивации — сначала переведите его в архив` });
      }
    }
    if (errors.length) return send(res, 422, { ok: false, errors, warnings });
    const changed = names.filter((n) => serialize(next[n]) !== serialize(current[n]));
    if (dryRun || !changed.length) return send(res, 200, { ok: true, dryRun, changed, unchanged: names.filter((n) => !changed.includes(n)), warnings });
    try {
      const backups = withLock(() => changed.map((n) => { const backup = createBackup(n); const { fromSha, toSha } = atomicWriteJSON(n, next[n]); audit(req, 'import', n, fromSha, toSha); return { file: n, backup }; }));
      return send(res, 200, { ok: true, dryRun: false, changed, backups, warnings, etags: allEtags() });
    } catch (e) {
      if (e instanceof LockBusyError) return send(res, 409, { ok: false, error: 'идёт другая запись, повторите' });
      console.error('import error:', e.message);
      return send(res, 500, { ok: false, error: 'внутренняя ошибка' });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/releases') {
    if (rateLimited(ip)) return send(res, 429, { error: 'слишком много попыток, подождите' });
    if (!authOk(req)) { registerFail(ip); return send(res, 401, { error: 'нет доступа' }); }
    resetFails(ip);
    if (!requirePermission(req, res, null, 'history')) return;
    return send(res, 200, { mode: releaseMode() ? 'releases' : 'local', ...listReleases() });
  }

  // Read-only сводка для агента с правом публикации: активный релиз, точка отката,
  // неопубликованные изменения (свои/чужие). Ничего не меняет.
  if (req.method === 'GET' && url.pathname === '/api/preflight') {
    if (rateLimited(ip)) return send(res, 429, { error: 'слишком много попыток, подождите' });
    if (!authOk(req)) { registerFail(ip); return send(res, 401, { error: 'нет доступа' }); }
    resetFails(ip);
    const p = requirePermission(req, res, null, 'publish');
    if (!p) return;
    const { releases, current } = listReleases();
    const entries = readAuditEntries();
    let lastPublish = null;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (entries[i].action === 'publish') { lastPublish = entries[i]; break; }
    }
    const since = lastPublish ? String(lastPublish.ts) : '';
    const CHANGE_ACTIONS = new Set(['save', 'restore', 'import', 'upload', 'news-upload']);
    const pending = entries
      .filter((e) => CHANGE_ACTIONS.has(e.action) && (!since || String(e.ts) > since))
      .map((e) => ({
        ts: e.ts,
        action: e.action,
        file: e.file || '',
        actor: e.actorName || '',
        actorId: e.actorId || '',
        mine: Boolean(e.actorId) && e.actorId === p.id,
      }));
    const foreign = pending.filter((x) => !x.mine);
    const idx = releases.indexOf(current);
    const rollbackTarget = idx > 0 ? releases[idx - 1] : (releases.length > 1 ? releases[releases.length - 2] : null);
    return send(res, 200, {
      ok: true,
      mode: releaseMode() ? 'releases' : 'local',
      currentRelease: current,
      releases,
      releasesCount: releases.length,
      rollbackTarget,
      lastPublish: lastPublish
        ? { ts: lastPublish.ts, toSha: lastPublish.toSha || '', actor: lastPublish.actorName || '' }
        : null,
      pendingChanges: pending,
      pendingCount: pending.length,
      foreignCount: foreign.length,
      safeToPublish: foreign.length === 0,
      checkedAt: new Date().toISOString(),
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/rollback') {
    if (rateLimited(ip)) return send(res, 429, { error: 'слишком много попыток, подождите' });
    if (!authOk(req)) { registerFail(ip); return send(res, 401, { error: 'нет доступа' }); }
    resetFails(ip);
    if (!requirePermission(req, res, null, 'rollback')) return;
    if (!releaseMode()) return send(res, 400, { error: 'режим релизов не включён' });
    if (publishing) return send(res, 409, { error: 'идёт публикация, повторите позже' });
    try {
      let name;
      const raw = await readBody(req);
      if (raw.length) name = JSON.parse(raw.toString('utf8')).name;
      const r = rollback(name);
      audit(req, 'rollback', 'site', r.from || '', r.to);
      return send(res, 200, { ok: true, ...r });
    } catch (e) {
      return send(res, 400, { ok: false, error: e.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/publish') {
    if (rateLimited(ip)) return send(res, 429, { error: 'слишком много попыток, подождите' });
    if (!authOk(req)) { registerFail(ip); return send(res, 401, { error: 'нет доступа' }); }
    resetFails(ip);
    if (!requirePermission(req, res, null, 'publish')) return;
    if (publishing) return send(res, 409, { ok: false, error: 'публикация уже идёт' });
    publishing = true;

    let releaseName = null;
    try {
      // 1. Валидация всех JSON файлов
      const all = readAll();
      const validationErrors = [];
      for (const name of FILE_NAMES) {
        const v = validateFile(name, all[name]);
        if (v.errors.length) {
          validationErrors.push(...v.errors.map(err => `[${name}] ${err.path}: ${err.message}`));
        }
      }
      const b = checkBindings({ data: all });
      if (b.errors.length) {
        validationErrors.push(...b.errors.map(err => `[bindings] ${err.path}: ${err.message}`));
      }
      if (validationErrors.length) {
        return send(res, 422, { ok: false, error: 'Ошибки валидации данных', details: validationErrors });
      }

      // дочерним процессам токен не передаём
      const childEnv = { ...process.env };
      delete childEnv.ADMIN_TOKEN;
      const opts = { cwd: ROOT, env: childEnv, timeout: 5 * 60_000, maxBuffer: 10 * 1024 * 1024 };

      // 2. Режим релизов: сборка в отдельную папку, живой сайт не затрагивается до переключения
      if (releaseMode()) {
        releaseName = newReleaseName();
        const outDir = releasePath(releaseName);
        const build = await execFileAsync('npm', ['run', 'build', '--', '--outDir', outDir], opts);
        await execFileAsync(process.execPath, [path.join(HERE, 'verify-dist.mjs'), '--dist', outDir], opts);
        const previous = listReleases().current;
        activate(releaseName);
        const removed = prune();
        audit(req, 'publish', 'site', previous || '', releaseName);
        const git = await commitContent(`content: update via admin (${releaseName})`);
        return send(res, 200, {
          ok: true,
          mode: 'releases',
          message: `Релиз ${releaseName} собран, проверен и активирован`,
          release: releaseName,
          previous,
          pruned: removed,
          git,
          timestamp: new Date().toISOString(),
          buildLog: String(build.stdout).slice(-1500),
          warnings: b.warnings,
        });
      }

      // 2'. Локальный режим: сборка в dist
      await execFileAsync('npm', ['run', 'build'], opts);
      if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) {
        return send(res, 500, { ok: false, error: 'Сборка не создала dist/index.html' });
      }
      await execFileAsync('npm', ['run', 'verify:dist'], opts);
      audit(req, 'publish', 'all', '', 'local_build');
      return send(res, 200, {
        ok: true,
        mode: 'local',
        message: 'Проект успешно проверен и собран в dist/',
        timestamp: new Date().toISOString(),
        buildSummary: 'Сборка dist/ завершена успешно (exit code 0)',
        warnings: b.warnings,
      });
    } catch (err) {
      console.error('publish error:', err.message);
      // неудачный релиз удаляем; активный не меняется
      if (releaseName) {
        try { fs.rmSync(releasePath(releaseName), { recursive: true, force: true }); } catch { /* ignore */ }
      }
      return send(res, 500, {
        ok: false,
        error: 'Ошибка публикации/сборки: ' + String(err.stdout || err.stderr || err.message).slice(-1500),
        activeRelease: releaseMode() ? listReleases().current : undefined,
      });
    } finally {
      publishing = false;
    }
  }

  return send(res, 404, { error: 'нет такого API' });
}

const STATIC = {
  '/': [path.join(HERE, 'ui', 'index.html'), 'text/html; charset=utf-8'],
  '/index.html': [path.join(HERE, 'ui', 'index.html'), 'text/html; charset=utf-8'],
  '/ui/app.js': [path.join(HERE, 'ui', 'app.js'), 'application/javascript; charset=utf-8'],
  '/ui/style.css': [path.join(HERE, 'ui', 'style.css'), 'text/css; charset=utf-8'],
  '/ui/project-ops.mjs': [path.join(HERE, 'lib', 'project-ops.mjs'), 'application/javascript; charset=utf-8'],
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const ts = new Date().toISOString();

  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      console.log(`${ts} ${req.method} ${url.pathname} ${res.statusCode}`);
      return;
    }
    // изображения из public/previews и public/news-media для миниатюр в админке (только безопасные имена, только PNG/JPEG/WebP)
    const pm = req.method === 'GET' && url.pathname.match(/^\/(previews|news-media)\/([a-z0-9][a-z0-9._-]*\.(png|jpg|webp))$/);
    if (pm) {
      const [, dirName, fileName, ext] = pm;
      if (!hostOk(req)) { send(res, 403, { error: 'запрос не с localhost' }); return; }
      const file = path.join(paths().publicDir, dirName, fileName);
      if (!fs.existsSync(file)) { send(res, 404, { error: 'not found' }); return; }
      const type = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }[ext];
      sendFile(res, file, type);
      return;
    }
    if (req.method === 'GET' && STATIC[url.pathname]) {
      const [abs, type] = STATIC[url.pathname];
      if (!hostOk(req)) { send(res, 403, { error: 'запрос не с localhost' }); return; }
      sendFile(res, abs, type);
      console.log(`${ts} ${req.method} ${url.pathname} 200`);
      return;
    }
    send(res, 404, { error: 'not found' });
    console.log(`${ts} ${req.method} ${url.pathname} 404`);
  } catch (e) {
    console.error(`${ts} error:`, e.message);
    if (!res.headersSent) send(res, 500, { error: 'внутренняя ошибка' });
  }
});

// --- старт ---
ensureDirs();
cleanupTmp();
try {
  const data = readAll();
  let bad = 0;
  for (const name of FILE_NAMES) bad += validateFile(name, data[name]).errors.length;
  const b = checkBindings({ data });
  console.log(`данные: ${bad === 0 && b.errors.length === 0 ? 'OK' : `ОШИБКИ схем=${bad} привязок=${b.errors.length}`}` +
    `, предупреждений привязок: ${b.warnings.length}`);
} catch (e) {
  console.log('ВНИМАНИЕ: данные не читаются —', e.message);
}

server.listen(PORT, HOST, () => {
  console.log(`GONKA admin → http://127.0.0.1:${PORT}${PUBLIC_ORIGIN ? ` (публичный адрес: ${PUBLIC_ORIGIN})` : ''}`);
  console.log(`режим публикации: ${releaseMode() ? 'релизы → ' + releaseConfig().releasesDir : 'локальный dist'}`);
  console.log(`токен: ${process.env.ADMIN_TOKEN ? 'из переменной ADMIN_TOKEN' : 'файл tools/admin/.token (посмотреть: cat tools/admin/.token)'}`);
  console.log(`данные: ${path.relative(ROOT, path.join(process.env.ADMIN_DATA_DIR || path.join(ROOT, 'src', 'data')))}`);
  console.log('для остановки: Ctrl+C');
});
