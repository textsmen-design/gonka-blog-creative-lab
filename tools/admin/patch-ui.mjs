import fs from 'fs';

let html = fs.readFileSync('tools/admin/ui/index.html', 'utf8');
let js = fs.readFileSync('tools/admin/ui/app.js', 'utf8');

// HTML: Add a login form at the beginning of body
const loginHTML = `
<!-- Login Gate -->
<div id="login-gate" style="display: none; position: fixed; inset: 0; background: #0f0a05; z-index: 99999; display: flex; align-items: center; justify-content: center; flex-direction: column; font-family: monospace; color: #f97316;">
  <div style="width: 320px; text-align: center;">
    <h2 style="margin-bottom: 24px; font-weight: normal; letter-spacing: 2px;">GONKA.BLOG ADMIN</h2>
    <form id="login-form">
      <input type="password" id="login-pass" placeholder="PASSWORD" style="width: 100%; background: #1a1208; border: 1px solid #783c14; padding: 12px; color: #fff; margin-bottom: 16px; outline: none;" required />
      <button type="submit" style="width: 100%; padding: 12px; background: #f97316; color: #000; font-weight: bold; border: none; cursor: pointer;">ACCESS</button>
    </form>
    <div id="login-error" style="color: #ef4444; margin-top: 16px; font-size: 12px; height: 16px;"></div>
  </div>
</div>
`;

if (!html.includes('login-gate')) {
  html = html.replace('<body>', '<body>\n' + loginHTML);
}

// Ensure the gate starts visible
html = html.replace('id="login-gate" style="display: none;', 'id="login-gate" style="display: flex;');

fs.writeFileSync('tools/admin/ui/index.html', html);

// JS: Handle login and token
const authJS = `
async function checkSession() {
  try {
    const res = await fetch('/api/session');
    if (res.ok) {
      document.getElementById('login-gate').style.display = 'none';
      return true;
    }
  } catch (e) {}
  return false;
}

document.getElementById('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pwd = document.getElementById('login-pass').value;
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ password: pwd })
    });
    if (res.ok) {
      document.getElementById('login-gate').style.display = 'none';
      // Store token locally as a fallback just in case some scripts read it (though we use cookies)
      localStorage.setItem('admin_token', pwd);
      window.TOKEN = pwd;
      refreshUI();
    } else {
      document.getElementById('login-error').innerText = 'ACCESS DENIED';
    }
  } catch(err) {
    document.getElementById('login-error').innerText = 'NETWORK ERROR';
  }
});

// Logout
window.logoutAdmin = async function() {
  await fetch('/api/logout', { method: 'POST' });
  localStorage.removeItem('admin_token');
  location.reload();
};
`;

// Insert authJS at the very top of app.js
if (!js.includes('checkSession()')) {
  js = authJS + '\n' + js;
}

// Modify initial load to wait for session check
js = js.replace('window.TOKEN = localStorage.getItem(\'admin_token\') || \'\';', 'window.TOKEN = localStorage.getItem(\'admin_token\') || \'\';\ncheckSession().then(ok => { if(ok) refreshUI(); });');

// Replace fetchJSON to not strictly require TOKEN if cookies work, or keep it sending both
js = js.replace("headers: { 'Content-Type': 'application/json', Authorization: \`Bearer \${TOKEN}\` }", "headers: { 'Content-Type': 'application/json', ...(TOKEN ? {Authorization: \`Bearer \${TOKEN}\`} : {}) }");

fs.writeFileSync('tools/admin/ui/app.js', js);
console.log("Patched UI");
