#!/usr/bin/env node
// tools/admin/test-rbac.mjs — интеграционные тесты multi-user RBAC и scoped-токенов.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const PORT = 4341;
const ADMIN_USER = 'oleg';
const ADMIN_PASSWORD = 'oleg-password-123';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gonka-rbac-'));
const dataDir = path.join(tmp, 'data');
fs.mkdirSync(dataDir);
for (const f of fs.readdirSync(path.join(ROOT, 'src', 'data')).filter((x) => x.endsWith('.json'))) {
  fs.copyFileSync(path.join(ROOT, 'src', 'data', f), path.join(dataDir, f));
}
const env = {
  ...process.env,
  ADMIN_PORT: String(PORT),
  ADMIN_DATA_DIR: dataDir,
  ADMIN_AUDIT_FILE: path.join(tmp, 'audit.log'),
  ADMIN_USERS_FILE: path.join(tmp, 'users.json'),
  ADMIN_BOOTSTRAP_USERNAME: ADMIN_USER,
  ADMIN_BOOTSTRAP_PASSWORD: ADMIN_PASSWORD,
  ADMIN_PUBLIC_DIR: path.join(ROOT, 'public'),
};
for (const k of ['ADMIN_TOKEN', 'ADMIN_LEGACY_TOKEN', 'ADMIN_HASH', 'ADMIN_NO_AUTH']) delete env[k];

const srv = spawn(process.execPath, [path.join(ROOT, 'tools/admin/server.mjs')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
srv.stdout.on('data', (d) => { log += d; });
srv.stderr.on('data', (d) => { log += d; });

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function request(method, pathname, { cookie = '', bearer = '', body } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`http://127.0.0.1:${PORT}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* пусто */ }
  const setCookie = res.headers.get('set-cookie') || '';
  return { status: res.status, body: json, cookie: setCookie.split(';')[0] };
}

let pass = 0;
let fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); }
}

try {
  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await request('GET', '/api/health');
      if (r.status === 200) break;
    } catch { /* стартует */ }
    await wait(100);
  }

  console.log('=== RBAC / USERS / TOKENS ===');

  const noAuth = await request('GET', '/api/data');
  check('без входа /api/data → 401', noAuth.status === 401);

  const badLogin = await request('POST', '/api/login', { body: { username: 'nobody', password: 'wrong-password' } });
  check('неверный логин → 401', badLogin.status === 401);

  const login = await request('POST', '/api/login', { body: { username: ADMIN_USER, password: ADMIN_PASSWORD } });
  check('вход администратора → 200', login.status === 200 && !!login.cookie, `status=${login.status}`);
  const adminCookie = login.cookie;

  const me = await request('GET', '/api/me', { cookie: adminCookie });
  check('admin /api/me → роль admin', me.status === 200 && me.body?.user?.role === 'admin');

  const created = await request('POST', '/api/users', {
    cookie: adminCookie,
    body: {
      username: 'prometheus',
      displayName: 'Прометей',
      type: 'agent',
      role: 'agent',
      allowedSections: ['landings'],
      permissions: ['read', 'write'],
    },
  });
  check('создание agent prometheus → 201', created.status === 201, JSON.stringify(created.body));
  const prometheus = created.body?.user;
  check('у prometheus нет прав на publish/users', prometheus && prometheus.permissions.includes('read') && !prometheus.permissions.includes('publish') && !prometheus.permissions.includes('users'));

  const tokenRes = await request('POST', `/api/users/${prometheus.id}/tokens`, {
    cookie: adminCookie,
    body: { name: 'prometheus-scoped', allowedSections: ['landings'], permissions: ['read', 'write'] },
  });
  check('создание scoped-токена → 201', tokenRes.status === 201 && typeof tokenRes.body?.raw === 'string', JSON.stringify(tokenRes.body));
  const token = tokenRes.body?.raw;
  const tokenId = tokenRes.body?.token?.id;

  const agentData = await request('GET', '/api/data', { bearer: token });
  check('agent /api/data → 200', agentData.status === 200);
  const files = Object.keys(agentData.body?.data || {});
  check('agent видит только projects', files.length === 1 && files[0] === 'projects', files.join(','));
  const projectKeys = Object.keys(agentData.body?.data?.projects || {});
  check('agent видит только landings внутри projects', projectKeys.length === 1 && projectKeys[0] === 'landings', projectKeys.join(','));

  const adminData = await request('GET', '/api/data', { cookie: adminCookie });
  const landings = JSON.parse(JSON.stringify(agentData.body.data.projects.landings));
  landings[0].name = `${landings[0].name} [RBAC]`;
  const saveLanding = await request('POST', '/api/save', {
    bearer: token,
    body: { file: 'projects', data: { landings }, ifMatch: agentData.body.etags.projects },
  });
  check('agent сохраняет landings → 200', saveLanding.status === 200, JSON.stringify(saveLanding.body));

  const slots = JSON.parse(JSON.stringify(adminData.body.data.projects.slots));
  slots[0].slotName = 'ВЗЛОМ';
  const saveSlots = await request('POST', '/api/save', {
    bearer: token,
    body: { file: 'projects', data: { slots }, ifMatch: adminData.body.etags.projects },
  });
  check('agent не может менять slots → 403', saveSlots.status === 403, `status=${saveSlots.status}`);

  const saveSite = await request('POST', '/api/save', {
    bearer: token,
    body: { file: 'site', data: adminData.body.data.site, ifMatch: adminData.body.etags.site },
  });
  check('agent не может писать site → 403', saveSite.status === 403, `status=${saveSite.status}`);

  const publish = await request('POST', '/api/publish', { bearer: token });
  check('agent не может publish → 403', publish.status === 403, `status=${publish.status}`);

  const preflightNoPublish = await request('GET', '/api/preflight', { bearer: token });
  check('agent без publish не читает preflight → 403', preflightNoPublish.status === 403, `status=${preflightNoPublish.status}`);

  const grantPublish = await request('PATCH', `/api/users/${prometheus.id}`, {
    cookie: adminCookie,
    body: { permissions: ['read', 'write', 'publish'] },
  });
  check('выдача publish пользователю → 200', grantPublish.status === 200, JSON.stringify(grantPublish.body));

  const pubTokenRes = await request('POST', `/api/users/${prometheus.id}/tokens`, {
    cookie: adminCookie,
    body: { name: 'publish-scoped', allowedSections: ['landings'], permissions: ['read', 'write', 'publish'] },
  });
  check('создание токена с publish → 201', pubTokenRes.status === 201 && typeof pubTokenRes.body?.raw === 'string', JSON.stringify(pubTokenRes.body));
  const pubToken = pubTokenRes.body?.raw;
  const pubTokenId = pubTokenRes.body?.token?.id;

  const preflight = await request('GET', '/api/preflight', { bearer: pubToken });
  check('agent с publish читает preflight → 200', preflight.status === 200, JSON.stringify(preflight.body));
  check('preflight содержит точку отката и релиз',
    typeof preflight.body?.mode === 'string' && ('currentRelease' in (preflight.body || {})) && ('rollbackTarget' in (preflight.body || {})));
  check('preflight видит неопубликованные изменения', Number(preflight.body?.pendingCount) >= 1, `pending=${preflight.body?.pendingCount}`);
  check('preflight помечает свои изменения mine=true',
    Array.isArray(preflight.body?.pendingChanges) && preflight.body.pendingChanges.every((x) => x.mine === true),
    JSON.stringify(preflight.body?.pendingChanges));

  const releasesWithPublish = await request('GET', '/api/releases', { bearer: pubToken });
  check('agent с publish не читает список релизов → 403', releasesWithPublish.status === 403, `status=${releasesWithPublish.status}`);

  const revokePub = await request('DELETE', `/api/tokens/${pubTokenId}`, { cookie: adminCookie });
  check('отзыв токена с publish → 200', revokePub.status === 200, JSON.stringify(revokePub.body));

  const users = await request('GET', '/api/users', { bearer: token });
  check('agent не может управлять пользователями → 403', users.status === 403, `status=${users.status}`);

  const revoke = await request('DELETE', `/api/tokens/${tokenId}`, { cookie: adminCookie });
  check('admin отзывает токен → 200', revoke.status === 200, JSON.stringify(revoke.body));
  const afterRevoke = await request('GET', '/api/data', { bearer: token });
  check('отозванный токен → 401', afterRevoke.status === 401, `status=${afterRevoke.status}`);

  const change = await request('POST', '/api/change-password', {
    cookie: adminCookie,
    body: { current: ADMIN_PASSWORD, next: 'new-admin-password-456' },
  });
  check('смена своего пароля → 200', change.status === 200, JSON.stringify(change.body));
  const oldLogin = await request('POST', '/api/login', { body: { username: ADMIN_USER, password: ADMIN_PASSWORD } });
  check('старый пароль больше не работает → 401', oldLogin.status === 401);
  const newLogin = await request('POST', '/api/login', { body: { username: ADMIN_USER, password: 'new-admin-password-456' } });
  check('новый пароль работает → 200', newLogin.status === 200 && !!newLogin.cookie);

  const gateChange = await request('POST', '/api/change-password', {
    body: { username: ADMIN_USER, current: 'new-admin-password-456', next: 'new-admin-password-789' },
  });
  check('смена пароля с экрана входа по логину → 200', gateChange.status === 200, JSON.stringify(gateChange.body));
  const gateLogin = await request('POST', '/api/login', { body: { username: ADMIN_USER, password: 'new-admin-password-789' } });
  check('пароль после смены с экрана входа работает → 200', gateLogin.status === 200 && !!gateLogin.cookie);

  const st = fs.statSync(path.join(tmp, 'users.json'));
  check('users.json создан с правами 0600', (st.mode & 0o777) === 0o600, (st.mode & 0o777).toString(8));

  console.log(`\n=== РЕЗУЛЬТАТ: ${pass}/${pass + fail} ===`);
  if (fail) {
    console.log('\n--- server log ---\n' + log.slice(-4000));
    process.exitCode = 1;
  }
} catch (e) {
  console.error('FAIL:', e.message);
  console.error(log.slice(-4000));
  process.exitCode = 1;
} finally {
  srv.kill('SIGTERM');
  fs.rmSync(tmp, { recursive: true, force: true });
}
