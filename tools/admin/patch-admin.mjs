import fs from 'fs';

// 1. Update app.js
let appJs = fs.readFileSync('tools/admin/ui/app.js', 'utf8');

appJs = appJs.replace(
  "const thumb = group === 'bots' ? p.screenPreview : p.screenPreview;",
  "const thumb = p.screenPreview;"
);
appJs = appJs.replace(
  "const url = group === 'bots' ? p.botUrl : p.url;",
  "const url = group === 'bots' ? p.botUrl : group === 'videos' ? p.youtubeUrl : p.url;"
);
appJs = appJs.replace(
  "el('span', { class: 'landing-name' }, p.name),",
  "el('span', { class: 'landing-name' }, p.name || p.title || 'Безымянный'),"
);

if (!appJs.includes('function extractYtId')) {
  const ytHelper = `
  function extractYtId(url) {
    try {
      const u = new URL(url);
      if (u.hostname.includes('youtu.be')) return u.pathname.slice(1).split('?')[0];
      if (u.pathname.includes('/shorts/')) return u.pathname.split('/shorts/')[1].split('?')[0];
      return u.searchParams.get('v') || '';
    } catch { return ''; }
  }
  `;
  appJs = appJs.replace('const fmtDate', ytHelper + '\n  const fmtDate');
}

const oldOpenVideo = `  function openVideoModal(index) {
    const isNew = index < 0;
    const src = isNew ? emptyVideo() : clone(state.work.projects.videos[index]);
    $('#video-index').value = String(index);
    $('#video-modal-title').textContent = isNew ? 'Новое видео' : \`Редактирование: \${src.title}\`;
    const grid = $('#video-fields'); grid.textContent = '';
    for (const f of VIDEO_FIELDS) {
      const v = getDot(src, f.k);
      let input;
      if (f.type === 'select') { input = el('select', { 'data-k': f.k }, ...f.options.map(([val, l]) => { const o = el('option', { value: val }, l); if (v === val) o.selected = true; return o; })); }
      else if (f.type === 'textarea') {
        input = el('textarea', { 'data-k': f.k, rows: '3' });
        input.value = v || '';
      } else { input = el('input', { 'data-k': f.k, type: 'text' }); input.value = v || ''; }
      grid.append(el('div', { class: 'field' + (f.full ? ' full' : '') }, el('label', {}, f.label + (f.req ? ' *' : '')), input));
    }
    $('#video-modal').hidden = false;
  }`;

const newOpenVideo = `  function openVideoModal(index) {
    const isNew = index < 0;
    const src = isNew ? emptyVideo() : clone(state.work.projects.videos[index]);
    $('#video-index').value = String(index);
    $('#video-modal-title').textContent = isNew ? 'Новое видео' : \`Редактирование: \${src.title}\`;
    
    const grid = $('#video-fields'); grid.textContent = '';
    
    // Add real-time preview logic
    const updatePreview = () => {
      const urlInput = grid.querySelector('[data-k="youtubeUrl"]');
      const pv = $('#video-preview-iframe');
      if (!urlInput || !pv) return;
      const id = extractYtId(urlInput.value);
      if (id) { pv.src = \`https://www.youtube.com/embed/\${id}\`; pv.style.display = 'block'; }
      else { pv.src = ''; pv.style.display = 'none'; }
    };

    for (const f of VIDEO_FIELDS) {
      const v = getDot(src, f.k);
      let input;
      if (f.type === 'select') { input = el('select', { 'data-k': f.k }, ...f.options.map(([val, l]) => { const o = el('option', { value: val }, l); if (v === val) o.selected = true; return o; })); }
      else if (f.type === 'textarea') {
        input = el('textarea', { 'data-k': f.k, rows: '3' });
        input.value = v || '';
      } else { 
        input = el('input', { 'data-k': f.k, type: 'text' }); 
        input.value = v || ''; 
        if (f.k === 'youtubeUrl') input.addEventListener('input', updatePreview);
      }
      grid.append(el('div', { class: 'field' + (f.full ? ' full' : '') }, el('label', {}, f.label + (f.req ? ' *' : '')), input));
    }
    
    updatePreview();
    $('#video-modal').hidden = false;
  }`;

appJs = appJs.replace(oldOpenVideo, newOpenVideo);
fs.writeFileSync('tools/admin/ui/app.js', appJs);

// 2. Update index.html
let html = fs.readFileSync('tools/admin/ui/index.html', 'utf8');

const oldForm = `<form id="video-form">
          <input type="hidden" id="video-index" value="-1" />
          <div class="modal-grid" id="video-fields"></div>
          <div class="modal-actions">`;

const newForm = `<form id="video-form">
          <input type="hidden" id="video-index" value="-1" />
          <div style="margin-bottom: 16px; background: #000; border: 1px solid #783c14; border-radius: 4px; padding: 4px;">
            <iframe id="video-preview-iframe" width="100%" height="240" frameborder="0" style="display:none; border-radius: 2px;" allowfullscreen></iframe>
            <div id="video-preview-placeholder" style="color: #666; text-align: center; line-height: 240px; font-size: 12px; font-family: monospace;">Вставьте ссылку для предпросмотра</div>
          </div>
          <style>#video-preview-iframe[src*="youtube.com"] + #video-preview-placeholder { display: none; }</style>
          <div class="modal-grid" id="video-fields"></div>
          <div class="modal-actions">`;

html = html.replace(oldForm, newForm);
fs.writeFileSync('tools/admin/ui/index.html', html);
