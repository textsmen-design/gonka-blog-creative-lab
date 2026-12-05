import fs from 'fs';
let code = fs.readFileSync('tools/admin/test-suite.mjs', 'utf8');
code = code.replace('assert.equal(res.status, 200);', 'if (res.status !== 200) console.log("422 BODY:", res.body);\n  assert.equal(res.status, 200);');
fs.writeFileSync('tools/admin/test-suite.mjs', code);
