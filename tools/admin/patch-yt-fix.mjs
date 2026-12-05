import fs from 'fs';

// 1. Update index.html
let html = fs.readFileSync('tools/admin/ui/index.html', 'utf8');
html = html.replace(
  '<iframe id="video-preview-iframe" width="100%" height="240" frameborder="0" style="display:none; border-radius: 2px;" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen></iframe>',
  '<iframe id="video-preview-iframe" width="100%" height="240" frameborder="0" style="display:none; border-radius: 2px;" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></iframe>'
);
fs.writeFileSync('tools/admin/ui/index.html', html);

// 2. Update app.js
let appJs = fs.readFileSync('tools/admin/ui/app.js', 'utf8');
appJs = appJs.replace(
  'pv.src = `https://www.youtube.com/embed/${id}?origin=${encodeURIComponent(window.location.origin)}`;',
  'pv.src = `https://www.youtube-nocookie.com/embed/${id}`;'
);
fs.writeFileSync('tools/admin/ui/app.js', appJs);

console.log('Patched index.html and app.js');
