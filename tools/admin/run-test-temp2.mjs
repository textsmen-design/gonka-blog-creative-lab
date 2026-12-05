import fs from 'fs';
let code = fs.readFileSync('tools/admin/test-suite.mjs', 'utf8');
code = code.replace(/assert\.equal\(res\.status, 200\);/g, 'if (res.status !== 200) console.log("422 BODY:", JSON.stringify(res.body, null, 2));\n  assert.equal(res.status, 200);');
fs.writeFileSync('tools/admin/test-suite.mjs', code);
