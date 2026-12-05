import fs from 'fs';

let html = fs.readFileSync('tools/admin/ui/index.html', 'utf8');

const oldIframe = `<iframe id="video-preview-iframe" width="100%" height="240" frameborder="0" style="display:none; border-radius: 2px;" allowfullscreen></iframe>
            <div id="video-preview-placeholder" style="color: #666; text-align: center; line-height: 240px; font-size: 12px; font-family: monospace;">Вставьте ссылку для предпросмотра</div>`;

const newIframe = `<iframe id="video-preview-iframe" width="100%" height="240" frameborder="0" style="display:none; border-radius: 2px;" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen></iframe>
            <div id="video-preview-fallback"></div>`;

html = html.replace(oldIframe, newIframe);
html = html.replace('<style>#video-preview-iframe[src*="youtube.com"] + #video-preview-placeholder { display: none; }</style>', ''); // remove the CSS hiding since JS will handle it now
fs.writeFileSync('tools/admin/ui/index.html', html);

let appJs = fs.readFileSync('tools/admin/ui/app.js', 'utf8');
const oldUpdatePreview = `    // Add real-time preview logic
    const updatePreview = () => {
      const urlInput = grid.querySelector('[data-k="youtubeUrl"]');
      const pv = $('#video-preview-iframe');
      if (!urlInput || !pv) return;
      const id = extractYtId(urlInput.value);
      if (id) { pv.src = \`https://www.youtube.com/embed/\${id}\`; pv.style.display = 'block'; }
      else { pv.src = ''; pv.style.display = 'none'; }
    };`;

const newUpdatePreview = `    // Add real-time preview logic
    const updatePreview = () => {
      const urlInput = grid.querySelector('[data-k="youtubeUrl"]');
      const pv = $('#video-preview-iframe');
      const fallback = $('#video-preview-fallback');
      if (!urlInput || !pv || !fallback) return;
      const id = extractYtId(urlInput.value);
      if (id) { 
        pv.src = \`https://www.youtube.com/embed/\${id}?origin=\${encodeURIComponent(window.location.origin)}\`; 
        pv.style.display = 'block'; 
        fallback.innerHTML = \`<div style="text-align:center; padding: 8px; font-family: monospace; font-size: 11px; color: #a3a3a3;">Ошибка или пустой экран? <a href="\${urlInput.value.replace(/"/g, '&quot;')}" target="_blank" style="color: #f59e0b; text-decoration: none;">Смотреть оригинал на YouTube ↗</a></div>\`;
      } else { 
        pv.src = ''; 
        pv.style.display = 'none'; 
        fallback.innerHTML = \`<div style="color: #666; text-align: center; line-height: 240px; font-size: 12px; font-family: monospace;">Вставьте ссылку для предпросмотра</div>\`;
      }
    };`;

appJs = appJs.replace(oldUpdatePreview, newUpdatePreview);
fs.writeFileSync('tools/admin/ui/app.js', appJs);
