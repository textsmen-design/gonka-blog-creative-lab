import fs from 'fs';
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
  html = html.replace('<div id="bot-modal"', videoModalHTML + '\n    <div id="bot-modal"');
  fs.writeFileSync('tools/admin/ui/index.html', html);
}
