import fs from 'fs';

let content = fs.readFileSync('tools/admin/server.mjs', 'utf8');

// The first string to replace was:
// async function handleApi(req, res, url) {
//   const ip = getIp(req);
// Since it didn't match, let's use regex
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

content = content.replace(/(async function handleApi\(req, res, url\) \{[\s\S]*?const ip = clientIp\(req\);)/, '$1\n' + loginApi);

// Wait, the original code is `const ip = clientIp(req);` not `getIp(req)`!
// That's why it failed!

fs.writeFileSync('tools/admin/server.mjs', content);
console.log("Patched server.mjs");
