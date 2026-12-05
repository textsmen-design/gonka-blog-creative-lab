// tools/admin/rbac.mjs — пользователи, роли, разделы и scoped-токены.
// Никаких секретов в открытом виде: пароли — scrypt, токены — sha256.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const STORE_FILE = process.env.ADMIN_USERS_FILE || path.join(HERE, 'users.json');

export const PROJECT_GROUPS = ['slots', 'landings', 'trackers', 'bots', 'videos'];

export const SECTIONS = {
  slots: { file: 'projects', group: 'slots', label: 'Резервные плашки' },
  landings: { file: 'projects', group: 'landings', label: 'Лендинги' },
  trackers: { file: 'projects', group: 'trackers', label: 'Трекеры' },
  bots: { file: 'projects', group: 'bots', label: 'Боты' },
  videos: { file: 'projects', group: 'videos', label: 'Киноплёнка' },
  news: { file: 'news', group: null, label: 'Новости' },
  'book-stories': { file: 'book-stories', group: null, label: 'Истории' },
  saga: { file: 'saga', group: null, label: 'Сага' },
  site: { file: 'site', group: null, label: 'Сайт' },
  links: { file: 'links', group: null, label: 'Ссылки' },
  media: { file: 'media', group: null, label: 'Медиа' },
  sections: { file: 'sections', group: null, label: 'Разделы' },
  scene: { file: 'scene', group: null, label: 'Предметы' },
  projects: { file: 'projects', group: null, label: 'Все проекты' },
};

export const SECTION_IDS = Object.keys(SECTIONS);
export const DATA_FILES = [...new Set(Object.values(SECTIONS).map((s) => s.file))];

export const PERMISSIONS = [
  'read', 'write', 'restore', 'publish', 'import', 'export',
  'upload', 'history', 'rollback', 'users', 'tokens', 'audit',
];

export const ROLES = ['admin', 'approver', 'editor', 'agent', 'viewer'];

export const ROLE_DEFAULTS = {
  admin: { allowedSections: ['*'], permissions: ['*'] },
  approver: { allowedSections: ['*'], permissions: ['read', 'history', 'audit'] },
  editor: { allowedSections: [], permissions: ['read', 'write'] },
  agent: { allowedSections: [], permissions: ['read', 'write'] },
  viewer: { allowedSections: [], permissions: ['read'] },
};

const EMPTY = () => ({ version: 1, users: [], tokens: [] });

function id(prefix) {
  return `${prefix}_${crypto.randomBytes(9).toString('hex')}`;
}

function now() {
  return new Date().toISOString();
}

function ensureParent(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPasswordHash(stored, password) {
  if (typeof stored !== 'string' || !stored) return false;
  if (typeof password !== 'string' || !password) return false;
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  try {
    const derived = crypto.scryptSync(password, salt, 64).toString('hex');
    const a = Buffer.from(derived);
    const b = Buffer.from(hash);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function hashToken(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

export function verifyTokenHash(stored, raw) {
  if (typeof stored !== 'string' || !stored) return false;
  const a = Buffer.from(hashToken(raw), 'hex');
  const b = Buffer.from(stored, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function loadStore() {
  if (!fs.existsSync(STORE_FILE)) return EMPTY();
  const raw = fs.readFileSync(STORE_FILE, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || !Array.isArray(parsed.users) || !Array.isArray(parsed.tokens)) {
    throw new Error(`Некорректный файл пользователей: ${STORE_FILE}`);
  }
  return { version: 1, users: parsed.users, tokens: parsed.tokens };
}

export function saveStore(store) {
  ensureParent(STORE_FILE);
  const tmp = `${STORE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, STORE_FILE);
}

export function ensureStore({ legacyHash = '', legacyUsername = 'admin' } = {}) {
  if (fs.existsSync(STORE_FILE)) return loadStore();
  const store = EMPTY();
  const password = process.env.ADMIN_BOOTSTRAP_PASSWORD || '';
  const hash = password ? hashPassword(password) : (legacyHash || '');
  if (hash) {
    store.users.push(makeUser({
      username: process.env.ADMIN_BOOTSTRAP_USERNAME || legacyUsername,
      displayName: 'Администратор',
      type: 'human',
      role: 'admin',
      passwordHash: hash,
      allowedSections: ['*'],
      permissions: ['*'],
    }));
  }
  saveStore(store);
  return store;
}

export function normalizeSections(input) {
  if (input === undefined || input === null) return undefined;
  if (!Array.isArray(input)) throw new Error('allowedSections должен быть массивом');
  const out = [];
  for (const raw of input) {
    const s = String(raw);
    if (s === '*') { out.push('*'); continue; }
    if (!SECTION_IDS.includes(s)) throw new Error(`Неизвестный раздел: ${s}`);
    out.push(s);
  }
  return [...new Set(out)];
}

export function normalizePermissions(input) {
  if (input === undefined || input === null) return undefined;
  if (!Array.isArray(input)) throw new Error('permissions должен быть массивом');
  const out = [];
  for (const raw of input) {
    const p = String(raw);
    if (p === '*') { out.push('*'); continue; }
    if (!PERMISSIONS.includes(p)) throw new Error(`Неизвестное право: ${p}`);
    out.push(p);
  }
  return [...new Set(out)];
}

function makeUser({ username, displayName = '', type = 'human', role = 'editor', passwordHash = null, allowedSections, permissions, createdBy = '' }) {
  if (!username || !/^[a-zA-Z0-9._-]{2,64}$/.test(username)) {
    throw new Error('Логин: 2–64 символа, только латиница, цифры, точка, дефис и подчёркивание');
  }
  if (!ROLES.includes(role)) throw new Error(`Неизвестная роль: ${role}`);
  if (!['human', 'agent'].includes(type)) throw new Error(`Неизвестный тип: ${type}`);
  const defaults = ROLE_DEFAULTS[role];
  const sections = allowedSections === undefined ? [...defaults.allowedSections] : normalizeSections(allowedSections);
  const perms = permissions === undefined ? [...defaults.permissions] : normalizePermissions(permissions);
  return {
    id: id('u'),
    username,
    displayName: displayName || username,
    type,
    role,
    status: 'active',
    passwordHash: type === 'human' ? passwordHash : null,
    allowedSections: sections,
    permissions: perms,
    createdAt: now(),
    updatedAt: now(),
    createdBy,
  };
}

export function findUser(store, id) {
  return store.users.find((u) => u.id === id) || null;
}

export function findUserByUsername(store, username) {
  const needle = String(username || '').toLowerCase();
  return store.users.find((u) => u.username.toLowerCase() === needle) || null;
}

export function createUser(store, input, createdBy = '') {
  const username = String(input.username || '').trim();
  if (findUserByUsername(store, username)) throw new Error('Пользователь с таким логином уже есть');
  if (input.type !== 'agent' && (!input.password || String(input.password).length < 10)) {
    throw new Error('Пароль должен быть не короче 10 символов');
  }
  const user = makeUser({
    username,
    displayName: input.displayName,
    type: input.type || 'human',
    role: input.role || 'editor',
    passwordHash: input.password ? hashPassword(input.password) : null,
    allowedSections: input.allowedSections,
    permissions: input.permissions,
    createdBy,
  });
  store.users.push(user);
  saveStore(store);
  return user;
}

export function updateUser(store, userId, patch, actorId = '') {
  const user = findUser(store, userId);
  if (!user) return null;
  if (patch.username !== undefined) {
    const username = String(patch.username).trim();
    const other = findUserByUsername(store, username);
    if (other && other.id !== user.id) throw new Error('Пользователь с таким логином уже есть');
    if (!/^[a-zA-Z0-9._-]{2,64}$/.test(username)) throw new Error('Некорректный логин');
    user.username = username;
  }
  if (patch.displayName !== undefined) user.displayName = String(patch.displayName);
  if (patch.role !== undefined) {
    if (!ROLES.includes(patch.role)) throw new Error(`Неизвестная роль: ${patch.role}`);
    user.role = patch.role;
  }
  if (patch.status !== undefined) {
    if (!['active', 'disabled'].includes(patch.status)) throw new Error('Неизвестный статус');
    user.status = patch.status;
  }
  const sections = normalizeSections(patch.allowedSections);
  if (sections !== undefined) user.allowedSections = sections;
  const perms = normalizePermissions(patch.permissions);
  if (perms !== undefined) user.permissions = perms;
  if (patch.password) {
    if (String(patch.password).length < 10) throw new Error('Пароль должен быть не короче 10 символов');
    user.passwordHash = hashPassword(patch.password);
    user.type = 'human';
  }
  user.updatedAt = now();
  user.updatedBy = actorId;
  saveStore(store);
  return user;
}

export function setUserPassword(store, userId, password, actorId = '') {
  if (String(password || '').length < 10) throw new Error('Пароль должен быть не короче 10 символов');
  const user = findUser(store, userId);
  if (!user) return null;
  user.passwordHash = hashPassword(password);
  user.type = 'human';
  user.updatedAt = now();
  user.updatedBy = actorId;
  saveStore(store);
  return user;
}

export function deleteUser(store, userId) {
  const user = findUser(store, userId);
  if (!user) return false;
  store.users = store.users.filter((u) => u.id !== userId);
  store.tokens = store.tokens.filter((t) => t.subjectId !== userId);
  saveStore(store);
  return true;
}

export function createToken(store, { subjectId, name, allowedSections, permissions, expiresAt = null }, createdBy = '') {
  const subject = findUser(store, subjectId);
  if (!subject) throw new Error('Пользователь не найден');
  if (!name || !String(name).trim()) throw new Error('Укажите название токена');
  const sections = allowedSections === undefined ? [...subject.allowedSections] : normalizeSections(allowedSections);
  const perms = permissions === undefined ? [...subject.permissions] : normalizePermissions(permissions);
  const subjectSections = subject.allowedSections || [];
  const subjectPerms = subject.permissions || [];
  if (!subjectSections.includes('*')) {
    for (const s of sections) {
      if (s === '*') throw new Error('нельзя выдать токену больше прав, чем у пользователя');
      if (!subjectSections.includes(s)) throw new Error(`нельзя выдать токену раздел ${s}: у пользователя его нет`);
    }
  }
  if (!subjectPerms.includes('*')) {
    for (const perm of perms) {
      if (perm === '*') throw new Error('нельзя выдать токену больше прав, чем у пользователя');
      if (!subjectPerms.includes(perm)) throw new Error(`нельзя выдать токену право ${perm}: у пользователя его нет`);
    }
  }
  const raw = crypto.randomBytes(32).toString('hex');
  const token = {
    id: id('t'),
    name: String(name).trim(),
    subjectId,
    tokenHash: hashToken(raw),
    allowedSections: sections,
    permissions: perms,
    expiresAt: expiresAt || null,
    createdAt: now(),
    createdBy,
    lastUsedAt: null,
    revokedAt: null,
  };
  store.tokens.push(token);
  saveStore(store);
  return { token, raw };
}

export function revokeToken(store, tokenId) {
  const token = store.tokens.find((t) => t.id === tokenId);
  if (!token) return false;
  token.revokedAt = now();
  saveStore(store);
  return true;
}

export function findTokenByRaw(store, raw) {
  for (const token of store.tokens) {
    if (token.revokedAt) continue;
    if (token.expiresAt && Date.parse(token.expiresAt) <= Date.now()) continue;
    if (verifyTokenHash(token.tokenHash, raw)) return token;
  }
  return null;
}

export function touchToken(store, token) {
  const last = token.lastUsedAt ? Date.parse(token.lastUsedAt) : 0;
  if (Date.now() - last < 5 * 60 * 1000) return;
  token.lastUsedAt = now();
  saveStore(store);
}

export function publicUser(user) {
  if (!user) return null;
  const { passwordHash, ...rest } = user;
  return { ...rest, hasPassword: !!passwordHash };
}

export function publicToken(token) {
  if (!token) return null;
  const { tokenHash, ...rest } = token;
  return rest;
}

export function principalFromUser(user) {
  return {
    kind: 'session',
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    type: user.type,
    role: user.role,
    status: user.status,
    allowedSections: [...(user.allowedSections || [])],
    permissions: [...(user.permissions || [])],
  };
}

export function principalFromToken(user, token) {
  const userSections = user.allowedSections || [];
  const tokenSections = token.allowedSections || [];
  const userPerms = user.permissions || [];
  const tokenPerms = token.permissions || [];
  const allowedSections = userSections.includes('*') ? [...tokenSections] : tokenSections.filter((s) => userSections.includes(s) || userSections.includes('*'));
  const permissions = userPerms.includes('*') ? [...tokenPerms] : tokenPerms.filter((p) => userPerms.includes(p) || userPerms.includes('*'));
  return {
    kind: 'token',
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    type: 'agent',
    role: 'token',
    status: user.status,
    allowedSections,
    permissions,
    tokenId: token.id,
    tokenName: token.name,
  };
}

function sectionAllowed(allowed, section) {
  if (!Array.isArray(allowed) || !allowed.length) return false;
  if (allowed.includes('*')) return true;
  if (section === 'projects') {
    return allowed.includes('projects') || PROJECT_GROUPS.every((g) => allowed.includes(g));
  }
  if (PROJECT_GROUPS.includes(section)) {
    return allowed.includes('projects') || allowed.includes(section);
  }
  return allowed.includes(section);
}

export function can(principal, section, action) {
  if (!principal || principal.status !== 'active') return false;
  if (principal.kind !== 'token' && principal.role === 'admin') return true;
  const perms = principal.permissions || [];
  if (!perms.includes('*') && !perms.includes(action)) return false;
  if (action === 'read' || action === 'write') return sectionAllowed(principal.allowedSections, section);
  return true;
}

export function canReadFile(principal, file) {
  if (file === 'projects') {
    return SECTION_IDS.some((s) => SECTIONS[s].file === 'projects' && can(principal, s, 'read'));
  }
  const section = SECTION_IDS.find((s) => SECTIONS[s].file === file);
  return section ? can(principal, section, 'read') : false;
}

export function canWriteFile(principal, file) {
  if (file === 'projects') {
    return SECTION_IDS.some((s) => SECTIONS[s].file === 'projects' && can(principal, s, 'write'));
  }
  const section = SECTION_IDS.find((s) => SECTIONS[s].file === file);
  return section ? can(principal, section, 'write') : false;
}

export function visibleData(principal, data) {
  const out = {};
  for (const file of DATA_FILES) {
    if (!canReadFile(principal, file)) continue;
    if (file === 'projects' && !can(principal, 'projects', 'read')) {
      const p = {};
      for (const g of PROJECT_GROUPS) if (can(principal, g, 'read')) p[g] = data.projects[g];
      out.projects = p;
    } else {
      out[file] = data[file];
    }
  }
  return out;
}

export function authorizeFileSave(principal, file, current, incoming) {
  if (!canWriteFile(principal, file)) return { ok: false, error: `нет прав на запись в ${file}` };
  if (file !== 'projects') return { ok: true, data: incoming };
  const all = can(principal, 'projects', 'write');
  const merged = { ...current };
  for (const [key, value] of Object.entries(incoming)) {
    const changed = JSON.stringify(value) !== JSON.stringify(current[key]);
    if (PROJECT_GROUPS.includes(key)) {
      if (changed && !can(principal, key, 'write')) {
        return { ok: false, error: `нет прав на изменение раздела projects.${key}` };
      }
      merged[key] = value;
    } else if (changed && !all) {
      return { ok: false, error: `нет прав на изменение projects.${key}` };
    } else {
      merged[key] = value;
    }
  }
  for (const g of PROJECT_GROUPS) if (!Object.prototype.hasOwnProperty.call(incoming, g)) merged[g] = current[g];
  return { ok: true, data: merged };
}

export function allowedSectionsFor(principal) {
  if (!principal) return [];
  if (principal.kind !== 'token' && principal.role === 'admin') return ['*'];
  return [...(principal.allowedSections || [])];
}
