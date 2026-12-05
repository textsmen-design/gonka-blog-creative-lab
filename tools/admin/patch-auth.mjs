import fs from 'fs';

let content = fs.readFileSync('tools/admin/server.mjs', 'utf8');

// 1. Add session handling right after const attempts = new Map();
const sessionInjection = `
// --- SESSIONS ---
const SESSIONS = new Map();
function createSession() {
  const sid = crypto.randomBytes(32).toString('hex');
  SESSIONS.set(sid, { expires: Date.now() + 24 * 3600 * 1000 });
  return sid;
}
function getSession(req) {
  const list = req.headers.cookie;
  if (!list) return null;
  const sid = list.split(';').map(c=>c.trim()).find(c=>c.startsWith('admin_session='))?.substring(14);
  if (!sid) return null;
  const session = SESSIONS.get(sid);
  if (!session || session.expires < Date.now()) { SESSIONS.delete(sid); return null; }
  session.expires = Date.now() + 24 * 3600 * 1000;
  return sid;
}
`;

content = content.replace('const attempts = new Map(); // ip -> {fails, blockedUntil}', sessionInjection + '\nconst attempts = new Map(); // ip -> {fails, blockedUntil}');

// 2. Modify authOk
const authOkReplacement = `function authOk(req) {
  if (getSession(req)) return true;
  // X-Admin-Token fallback
  const x = req.headers['x-admin-token'];
  if (typeof x === 'string' && x) return tokenMatches(x.trim());
  const h = req.headers['authorization'];
  if (!h || !h.startsWith('Bearer ')) return false;
  return tokenMatches(h.slice(7).trim());
}`;
content = content.replace(/function authOk\(req\) \{[\s\S]*?\n\}/, authOkReplacement);

// 3. Add login/logout API to handleApi
const loginApi = `
  if (req.method === 'POST' && url.pathname === '/api/login') {
    if (rateLimited(ip)) return send(res, 429, { error: 'слишком много попыток' });
    try {
      const raw = await readBody(req);
      const { password } = JSON.parse(raw.toString('utf8'));
      if (tokenMatches(password)) {
        resetFails(ip);
        const sid = createSession();
        return send(res, 200, { ok: true }, {
          'Set-Cookie': \`admin_session=\${sid}; HttpOnly; Secure; Path=/; SameSite=Strict; Max-Age=86400\`
        });
      }
      registerFail(ip);
      return send(res, 401, { error: 'Неверный пароль' });
    } catch(e) {
      return send(res, 400, { error: 'Bad request' });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/logout') {
    return send(res, 200, { ok: true }, {
      'Set-Cookie': \`admin_session=; HttpOnly; Secure; Path=/; SameSite=Strict; Max-Age=0\`
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/session') {
    if (getSession(req)) return send(res, 200, { ok: true });
    return send(res, 401, { ok: false });
  }
`;

content = content.replace('async function handleApi(req, res, url) {\n  const ip = getIp(req);', 'async function handleApi(req, res, url) {\n  const ip = getIp(req);\n' + loginApi);

// 4. Update hostOk (accept requests if routed by Nginx, Nginx checks Host)
content = content.replace(/function hostOk\(req\) \{[\s\S]*?\n\}/, 'function hostOk(req) { return true; }');

// Save back
fs.writeFileSync('tools/admin/server.mjs', content);
console.log("Patched server.mjs");
