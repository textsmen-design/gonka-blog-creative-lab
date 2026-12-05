import fs from 'fs';
let appJs = fs.readFileSync('tools/admin/ui/app.js', 'utf8');

// replace occurrences of p.name with (p.name || p.title)
const toReplace = [
  "alt: p.name,",
  "confirm(\`Перевести «\${p.name}» в архив?",
  "«\${p.name}» перенесён в архив",
  "«\${p.name}» восстановлен",
  "«\${p.name} (копия)»",
  "title: \`Удалить «\${p.name}» навсегда?\`,",
  "word: p.name,",
  "«\${p.name}» удалён навсегда",
  "alt: p.screenAlt || p.name,",
  "el('strong', {}, p.name || '(без названия)')",
  "el('h4', {}, p.name || '')"
];

const replaceWith = [
  "alt: p.name || p.title,",
  "confirm(\`Перевести «\${p.name || p.title}» в архив?",
  "«\${p.name || p.title}» перенесён в архив",
  "«\${p.name || p.title}» восстановлен",
  "«\${p.name || p.title} (копия)»",
  "title: \`Удалить «\${p.name || p.title}» навсегда?\`,",
  "word: p.name || p.title,",
  "«\${p.name || p.title}» удалён навсегда",
  "alt: p.screenAlt || p.name || p.title,",
  "el('strong', {}, p.name || p.title || '(без названия)')",
  "el('h4', {}, p.name || p.title || '')"
];

for (let i = 0; i < toReplace.length; i++) {
  appJs = appJs.replace(toReplace[i], replaceWith[i]);
}

fs.writeFileSync('tools/admin/ui/app.js', appJs);
