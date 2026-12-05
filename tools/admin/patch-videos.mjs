import fs from 'fs';

// 1. Inject video-modal into index.html
let html = fs.readFileSync('tools/admin/ui/index.html', 'utf8');
const videoModalHTML = `
    <div id="video-modal" class="modal-backdrop" hidden>
      <div class="modal-card">
        <div class="modal-header">
          <h2 id="video-modal-title">Видео</h2>
          <button id="video-modal-close" class="ghost close-btn" type="button" aria-label="Закрыть">✕</button>
        </div>
        <form id="video-form">
          <input type="hidden" id="video-index" value="-1" />
          <div class="modal-grid" id="video-fields"></div>
          <div class="modal-actions">
            <button type="submit" class="btn-primary">Сохранить видео</button>
          </div>
        </form>
      </div>
    </div>
`;
if (!html.includes('id="video-modal"')) {
  html = html.replace('<!-- Модалка: Редактирование бота -->', videoModalHTML + '\n    <!-- Модалка: Редактирование бота -->');
  fs.writeFileSync('tools/admin/ui/index.html', html);
}

// 2. Inject logic into app.js
let js = fs.readFileSync('tools/admin/ui/app.js', 'utf8');

const videoJsCode = `
  const VIDEO_FIELDS = [
    { k: 'id', label: 'ID', req: true, type: 'text' },
    { k: 'title', label: 'Название', req: true, type: 'text' },
    { k: 'youtubeUrl', label: 'Ссылка YouTube', req: true, type: 'text', full: true },
    { k: 'desc', label: 'Описание (необязательно)', type: 'textarea', full: true },
    { k: 'status', label: 'Статус', type: 'select', options: [['published', 'Опубликован'], ['hidden', 'Скрыт'], ['draft', 'Черновик'], ['archived', 'В архиве']] }
  ];

  function emptyVideo() { return { type: 'video', id: 'video-' + Math.floor(Math.random()*10000), title: '', youtubeUrl: '', desc: '', status: 'draft' }; }

  function openVideoModal(index) {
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
  }

  $('#video-modal-close')?.addEventListener('click', () => { $('#video-modal').hidden = true; });
  $('#video-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const index = parseInt($('#video-index').value, 10);
    const obj = index < 0 ? emptyVideo() : clone(state.work.projects.videos[index]);
    for (const f of VIDEO_FIELDS) {
      const el = $('#video-fields').querySelector(\`[data-k="\${f.k}"]\`);
      if (el) setDot(obj, f.k, el.value.trim());
    }
    if (index < 0) {
      if (!state.work.projects.videos) state.work.projects.videos = [];
      state.work.projects.videos.unshift(obj);
    } else {
      state.work.projects.videos[index] = obj;
    }
    $('#video-modal').hidden = true;
    markDirty('projects');
    render();
  });
`;

if (!js.includes('openVideoModal')) {
  // Inject before render() logic roughly
  js = js.replace('function openBotModal(index) {', videoJsCode + '\n  function openBotModal(index) {');
  
  // Inject into openEditor
  js = js.replace('if (group === \'bots\') openBotModal(index);', 'if (group === \'bots\') openBotModal(index);\n    else if (group === \'videos\') openVideoModal(index);');

  fs.writeFileSync('tools/admin/ui/app.js', js);
}
