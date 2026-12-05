import fs from 'fs';
let content = fs.readFileSync('tools/admin/server.mjs', 'utf8');

const scryptMatch = `
function tokenMatches(provided) {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  
  const stored = process.env.ADMIN_HASH;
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
`;

content = content.replace(/function tokenMatches\(provided\) \{[\s\S]*?\n\}/, scryptMatch);
fs.writeFileSync('tools/admin/server.mjs', content);
