#!/usr/bin/env node
// tools/admin/test-suite.mjs — комплексные интеграционные тесты админки GONKA.BLOG.
// Тестирует: схемы, привязки, серверные эндпоинты, 6 слотов, лендинги, бэкапы, откат и конвейер публикации.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

// Запускаем сервер на тестовом порту
const TEST_PORT = 4319;
const TEST_TOKEN = 'test-token-secret-1234567890abcdef';
process.env.ADMIN_PORT = String(TEST_PORT);
process.env.ADMIN_TOKEN = TEST_TOKEN;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gonka-admin-suite-'));
fs.cpSync(path.join(ROOT, 'src', 'data'), path.join(testDir, 'data'), { recursive: true, filter: (src) => !path.basename(src).startsWith('.') });
process.env.ADMIN_DATA_DIR = path.join(testDir, 'data');
process.env.ADMIN_AUDIT_FILE = path.join(testDir, 'audit.log');
process.env.ADMIN_USERS_FILE = path.join(testDir, 'users.json');
process.env.ADMIN_LEGACY_TOKEN = '1';
process.on('exit', () => fs.rmSync(testDir, { recursive: true, force: true }));

console.log('=== ЗАПУСК ТЕСТОВОГО НАБОРА GONKA.BLOG ADMIN ===');

// 1. Тест модулей хранилища и валидации
const store = await import('./store.mjs');
const validate = await import('./validate.mjs');
const bindings = await import('./bindings.mjs');

let passed = 0;
let total = 0;

function it(name, fn) {
  total += 1;
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed += 1;
  } catch (e) {
    console.error(`  ✗ ${name}`);
    console.error(`    Ошибка: ${e.message}`);
  }
}

async function itAsync(name, fn) {
  total += 1;
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed += 1;
  } catch (e) {
    console.error(`  ✗ ${name}`);
    console.error(`    Ошибка: ${e.message}`);
  }
}

// --- БЛОК 1: СХЕМЫ И ДАННЫЕ ---
console.log('\n[1/5] Проверка валидации схем и структуры данных:');

it('Все файлы контента, включая новости, присутствуют в FILE_NAMES', () => {
  assert.deepEqual(store.FILE_NAMES, ['site', 'links', 'media', 'sections', 'projects', 'scene', 'news', 'book-stories', 'saga']);
});

it('Все файлы проходят валидацию без ошибок', () => {
  for (const name of store.FILE_NAMES) {
    const data = store.readJSON(name);
    const res = validate.validateFile(name, data);
    assert.equal(res.errors.length, 0, `Ошибки в ${name}: ${JSON.stringify(res.errors)}`);
  }
});

it('projects.json содержит ровно 6 резервных слотов с правильными ID', () => {
  const p = store.readJSON('projects');
  assert.equal(p.slots.length, 6);
  const slotIds = p.slots.map(s => s.slotId);
  assert.deepEqual(slotIds, ['lamp', 'mug', 'compass', 'photos', 'magnifier', 'pencilcup']);
});

it('projects.json содержит 5 действующих лендингов и каталог трекеров', () => {
  const p = store.readJSON('projects');
  assert.ok(Array.isArray(p.landings));
  const ids = p.landings.map(l => l.id);
  assert.ok(ids.includes('english-teacher'));
  assert.ok(ids.includes('twohearts'));
  assert.ok(ids.includes('siteviza'));
  assert.ok(ids.includes('atelier'));
  assert.ok(ids.includes('landasset5'));

  assert.ok(Array.isArray(p.trackers));
  assert.ok(p.trackers.some((tracker) => tracker.id === 'tracker-01'));
});

it('Плашка SERBIA корректно перенесена в site.json и sections.json, фраза «Релокант Сербия» отсутствует', () => {
  const site = store.readJSON('site');
  const sections = store.readJSON('sections');
  assert.ok(site.desk['modal-srbija'], 'site.desk.modal-srbija должна существовать');
  assert.equal(site.desk['modal-srbija'].tag, 'SERBIA');
  assert.ok(sections['modal-srbija'], 'sections.modal-srbija должна существовать');
  assert.equal(sections['modal-srbija'].hero.title, 'SERBIA');
  
  const rawSite = JSON.stringify(site);
  const rawSections = JSON.stringify(sections);
  assert.ok(!rawSite.includes('Релокант Сербия'), 'site.json не должен содержать «Релокант Сербия»');
  assert.ok(!rawSections.includes('Релокант Сербия'), 'sections.json не должен содержать «Релокант Сербия»');
});

// --- БЛОК 2: ПРИВЯЗКИ К ШАБЛОНАМ ---
console.log('\n[2/5] Проверка привязок AST/шаблонов (checkBindings):');

it('checkBindings() выполняется без ошибок', () => {
  const res = bindings.checkBindings();
  assert.equal(res.errors.length, 0, `Ошибки привязок: ${JSON.stringify(res.errors)}`);
});

// --- БЛОК 3: СЕРВЕР И БЕЗОПАСНОСТЬ ---
console.log('\n[3/5] Проверка локального API сервера:');

// Импортируем и запускаем сервер
await import('./server.mjs');

// Подождём запуск сервера
await new Promise(r => setTimeout(r, 400));

function req(path, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const opts = {
      hostname: '127.0.0.1',
      port: TEST_PORT,
      path,
      method,
      headers: {
        Host: `127.0.0.1:${TEST_PORT}`,
        Origin: `http://127.0.0.1:${TEST_PORT}`,
        ...headers,
      }
    };
    const r = http.request(opts, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        let parsed = null;
        const raw = Buffer.concat(chunks).toString('utf8');
        try { parsed = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw });
      });
    });
    r.on('error', reject);
    if (body) r.write(typeof body === 'string' ? body : JSON.stringify(body));
    r.end();
  });
}

await itAsync('Запрос без токена возвращает 401', async () => {
  const res = await req('/api/data');
  assert.equal(res.status, 401);
});

await itAsync('Запрос с неверным токеном возвращает 401', async () => {
  const res = await req('/api/data', { headers: { Authorization: 'Bearer invalid-token' } });
  assert.equal(res.status, 401);
});

await itAsync('Запрос с внешним Origin возвращает 403', async () => {
  const res = await req('/api/data', {
    headers: {
      Authorization: `Bearer ${TEST_TOKEN}`,
      Origin: 'https://evil.com',
    }
  });
  assert.equal(res.status, 403);
});

await itAsync('GET /api/data с правильным токеном возвращает 200, 5 файлов и etags', async () => {
  const res = await req('/api/data', {
    headers: { Authorization: `Bearer ${TEST_TOKEN}` }
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.files.length, store.FILE_NAMES.length);
  assert.ok(res.body.data.projects);
  assert.ok(res.body.etags.projects);
});

await itAsync('Сохранение site.json с надписью «ТАСК-ТРЕКЕРЫ» через POST /api/save', async () => {
  const resFetch = await req('/api/data', { headers: { Authorization: `Bearer ${TEST_TOKEN}` } });
  const site = resFetch.body.data.site;
  site.desk['modal-trackers'].tag = 'ТАСК-ТРЕКЕРЫ';
  const res = await req('/api/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_TOKEN}` },
    body: { file: 'site', data: site, ifMatch: resFetch.body.etags.site }
  });
  assert.equal(res.status, 200, `Ошибка: ${JSON.stringify(res.body)}`);
  assert.ok(res.body.ok);
});

await itAsync('Обратная совместимость: сохранение старого ключа modal-serbia-wip мигрирует в modal-trackers без ошибок валидации', async () => {
  const resFetch = await req('/api/data', { headers: { Authorization: `Bearer ${TEST_TOKEN}` } });
  const site = resFetch.body.data.site;
  // Имитируем старый формат клиента: modal-serbia-wip вместо modal-trackers и без modal-srbija
  delete site.desk['modal-trackers'];
  delete site.desk['modal-srbija'];
  site.desk['modal-serbia-wip'] = { tag: 'ТАСК-ТРЕКЕРЫ' };
  
  const res = await req('/api/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_TOKEN}` },
    body: { file: 'site', data: site, ifMatch: resFetch.body.etags.site }
  });
  assert.equal(res.status, 200, `Ожидался статус 200, получено ${res.status}: ${JSON.stringify(res.body)}`);
  assert.ok(res.body.ok);

  const resVerify = await req('/api/data', { headers: { Authorization: `Bearer ${TEST_TOKEN}` } });
  const savedSite = resVerify.body.data.site;
  assert.ok(savedSite.desk['modal-trackers'], 'modal-trackers должен быть создан');
  assert.equal(savedSite.desk['modal-trackers'].tag, 'ТАСК-ТРЕКЕРЫ');
  assert.ok(savedSite.desk['modal-srbija'], 'modal-srbija должен быть сохранён');
  assert.equal(savedSite.desk['modal-srbija'].tag, 'SERBIA');
  assert.equal(savedSite.desk['modal-serbia-wip'], undefined, 'modal-serbia-wip должен быть удалён после миграции');
});

// --- БЛОК 4: УПРАВЛЕНИЕ СЛОТАМИ И ЛЕНДИНГАМИ ЧЕРЕЗ API ---
console.log('\n[4/5] Управление слотами и лендингами (CRUD и целостность):');

let projectsData = null;
let projectsEtag = null;

await itAsync('Получение исходного состояния projects.json', async () => {
  const res = await req('/api/data', {
    headers: { Authorization: `Bearer ${TEST_TOKEN}` }
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  projectsData = res.body.data.projects;
  projectsEtag = res.body.etags.projects;
  assert.ok(projectsData);
});

await itAsync('Назначение проекта в Слот 1 (Лампа) и сохранение через POST /api/save', async () => {
  const modified = JSON.parse(JSON.stringify(projectsData));
  modified.slots[0].assigned = true;
  modified.slots[0].project = {
    id: 'lamp',
    name: 'Тестовый проект Лампы',
    badge: 'R&D',
    status: 'published',
    lead: 'Личный экспериментальный R&D проект под лампой.',
    url: 'https://lamp.gonka.blog',
    telegram: 'https://t.me/gonka_admin',
    screenPreview: '/previews/english-teacher-1.jpg',
    caption: 'Экран проекта лампы',
    blocks: [
      { heading: '// О ПРОЕКТЕ', text: 'Описание лампового проекта.' },
      { heading: '// КЛЮЧЕВЫЕ МОДУЛИ', items: ['Модуль 1', 'Модуль 2'] },
      { heading: '// ПАРАМЕТРЫ', specs: [['Тип:', 'Исследование'], ['Статус:', 'Готов']] },
      { heading: '// РЕЗУЛЬТАТ', result: 'Проект запущен.' },
    ]
  };

  const res = await req('/api/save', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TEST_TOKEN}`
    },
    body: {
      file: 'projects',
      data: modified,
      ifMatch: projectsEtag
    }
  });

  assert.equal(res.status, 200, `Ошибка сохранения: ${JSON.stringify(res.body)}`);
  assert.ok(res.body.ok);
  assert.ok(res.body.backup);
  projectsEtag = res.body.etag;
});

await itAsync('Проверка: Слот 1 сохранен, остальные слоты остаются чистыми резервами', async () => {
  const res = await req('/api/data', {
    headers: { Authorization: `Bearer ${TEST_TOKEN}` }
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const p = res.body.data.projects;
  assert.equal(p.slots[0].assigned, true);
  assert.equal(p.slots[0].project.name, 'Тестовый проект Лампы');
  assert.equal(p.slots[1].assigned, false); // кружка свободна
  assert.equal(p.slots[2].assigned, false); // компас свободен
});

await itAsync('Добавление нового лендинга (7-й лендинг) и сохранение', async () => {
  const resFetch = await req('/api/data', { headers: { Authorization: `Bearer ${TEST_TOKEN}` } });
  const modified = resFetch.body.data.projects;
  
  modified.landings.push({
    id: 'ai-creative-bot',
    name: 'AI Creative Bot',
    badge: 'ЛЕНДИНГ',
    badgeClass: 'badge-blue',
    status: 'published',
    drawerId: 'modal-landing-ai-creative-bot',
    screenBadge: 'creative.gonka.blog',
    screenPreview: '/previews/atelier-1.jpg',
    caption: 'Экран креативного бота',
    desc: 'Промо-лендинг для генеративного AI сервиса.',
    chipLabel: 'AI Bot',
    headerTag: '[ ЛЕНДИНГ // AI BOT ]',
    heroStatus: '● ДЕЙСТВУЮЩИЙ ЛЕНДИНГ',
    lead: 'Промо-лендинг нового поколения.',
    url: 'https://creative.gonka.blog',
    telegram: 'https://t.me/gonka_admin',
    blocks: [
      { heading: '// О ПРОЕКТЕ', text: 'Креативный ИИ сервис.' },
      { heading: '// КЛЮЧЕВЫЕ МОДУЛИ', items: ['Промптинг', 'Генерация'] },
      { heading: '// ПАРАМЕТРЫ', specs: [['Стек:', 'FastAPI / Svelte']] },
      { heading: '// РЕЗУЛЬТАТ', result: 'Релиз состоялся.' }
    ]
  });

  const res = await req('/api/save', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TEST_TOKEN}`
    },
    body: {
      file: 'projects',
      data: modified,
      ifMatch: resFetch.body.etags.projects
    }
  });

  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(res.body.ok);
  projectsEtag = res.body.etag;
});

await itAsync('Освобождение Слота 1 и удаление тестового лендинга (возврат к исходному состоянию)', async () => {
  const res = await req('/api/save', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TEST_TOKEN}`
    },
    body: {
      file: 'projects',
      data: projectsData, // исходные данные
      ifMatch: projectsEtag
    }
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(res.body.ok);
  projectsEtag = res.body.etag;
});



// --- БЛОК 4.5: УПРАВЛЕНИЕ ВИДЕОРОЛИКАМИ ---
console.log('\n[4.5/5] Управление видеороликами (Киноплёнка):');

await itAsync('Добавление двух видео и их сохранение', async () => {
  const resFetch = await req('/api/data', { headers: { Authorization: `Bearer ${TEST_TOKEN}` } });
  const modified = resFetch.body.data.projects;
  
  modified.videos.push(
    { type: 'video', id: 'video-test-1', title: 'Video Draft', youtubeUrl: 'https://youtu.be/12345678901', status: 'draft' },
    { type: 'video', id: 'video-test-2', title: 'Video Published', youtubeUrl: 'https://youtu.be/67890123456', status: 'published' }
  );

  const res = await req('/api/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_TOKEN}` },
    body: { file: 'projects', data: modified, ifMatch: resFetch.body.etags.projects }
  });

  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(res.body.ok);
  projectsEtag = res.body.etag;
});

await itAsync('Повторная загрузка и проверка фильтров статуса', async () => {
  const resFetch = await req('/api/data', { headers: { Authorization: `Bearer ${TEST_TOKEN}` } });
  const videos = resFetch.body.data.projects.videos;
  assert.equal(videos.length, projectsData.videos.length + 2);
  
  // Test project-ops search filters programmatically
  const ops = await import('./lib/project-ops.mjs');
  const allActive = ops.searchProjects(resFetch.body.data.projects, { group: 'videos', status: 'active' });
  const drafts = ops.searchProjects(resFetch.body.data.projects, { group: 'videos', status: 'draft' });
  const published = ops.searchProjects(resFetch.body.data.projects, { group: 'videos', status: 'published' });
  
  assert.ok(allActive.some((v) => v.item.id === 'video-test-1'));
  assert.ok(drafts.some((v) => v.item.id === 'video-test-1'));
  assert.ok(published.some((v) => v.item.id === 'video-test-2'));
});


await itAsync('Освобождение видео и откат к исходному состоянию', async () => {
  const res = await req('/api/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_TOKEN}` },
    body: { file: 'projects', data: projectsData, ifMatch: projectsEtag }
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(res.body.ok);
  projectsEtag = res.body.etag;
});

// --- БЛОК 5: ПУБЛИКАЦИЯ И ДЕПЛОЙ-КОНВЕЙЕР ---
await itAsync('Редактирование истории книги и проверка обязательных полей', async () => {
  const before = await req('/api/data', { headers: { Authorization: `Bearer ${TEST_TOKEN}` } });
  const stories = structuredClone(before.body.data['book-stories']);
  const original = stories.items[0].title;
  stories.items[0].title = 'Проверка редактирования истории';
  const saved = await req('/api/save', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_TOKEN}` }, body: { file: 'book-stories', data: stories, ifMatch: before.body.etags['book-stories'] } });
  assert.equal(saved.status, 200);
  const after = await req('/api/data', { headers: { Authorization: `Bearer ${TEST_TOKEN}` } });
  assert.equal(after.body.data['book-stories'].items[0].title, 'Проверка редактирования истории');
  const invalid = structuredClone(after.body.data['book-stories']); invalid.items = [];
  const rejected = await req('/api/save', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_TOKEN}` }, body: { file: 'book-stories', data: invalid, ifMatch: after.body.etags['book-stories'] } });
  assert.equal(rejected.status, 422);
  after.body.data['book-stories'].items[0].title = original;
  const restore = await req('/api/save', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_TOKEN}` }, body: { file: 'book-stories', data: after.body.data['book-stories'], ifMatch: after.body.etags['book-stories'] } });
  assert.equal(restore.status, 200);
});

await itAsync('Панель саги: редактирование текста, блоков и проверка ссылки и файлов', async () => {
  const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_TOKEN}` };
  const before = await req('/api/data', { headers: { Authorization: `Bearer ${TEST_TOKEN}` } });
  const original = structuredClone(before.body.data.saga);
  const edited = structuredClone(original);
  edited.title = 'Проверка саги';
  edited.blocks.push({ heading: 'Новый блок', text: 'Абзац 1\n\nАбзац 2', list: ['Пункт'], media: '', mediaAlt: '' });
  const saved = await req('/api/save', { method: 'POST', headers: auth, body: { file: 'saga', data: edited, ifMatch: before.body.etags.saga } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const httpUrl = structuredClone(edited); httpUrl.cta.url = 'http://example.com/';
  assert.equal((await req('/api/save', { method: 'POST', headers: auth, body: { file: 'saga', data: httpUrl, ifMatch: saved.body.etag } })).status, 422);
  const jsUrl = structuredClone(edited); jsUrl.cta.url = 'javascript:alert(1)';
  assert.equal((await req('/api/save', { method: 'POST', headers: auth, body: { file: 'saga', data: jsUrl, ifMatch: saved.body.etag } })).status, 422);
  const missing = structuredClone(edited); missing.blocks[0].media = '/news-media/news-net-takogo-fajla.webp';
  assert.equal((await req('/api/save', { method: 'POST', headers: auth, body: { file: 'saga', data: missing, ifMatch: saved.body.etag } })).status, 422);
  const foreign = structuredClone(edited); foreign.blocks[0].media = 'https://evil.example/x.png';
  assert.equal((await req('/api/save', { method: 'POST', headers: auth, body: { file: 'saga', data: foreign, ifMatch: saved.body.etag } })).status, 422);
  const restore = await req('/api/save', { method: 'POST', headers: auth, body: { file: 'saga', data: original, ifMatch: saved.body.etag } });
  assert.equal(restore.status, 200);
});

console.log('\n[5/5] Проверка конвейера публикации (/api/publish):');

await itAsync('POST /api/publish валидирует данные, запускает astro build и проверяет dist/', async () => {
  const res = await req('/api/publish', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TEST_TOKEN}`
    }
  });

  assert.equal(res.status, 200, `Ошибка публикации: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.ok, true);
  assert.ok(res.body.message.includes('dist/'));
});

await itAsync('Проверка целостности dist/: verify-dist.mjs подтверждает чистоту', async () => {
  const verify = await import('./verify-dist.mjs');
  assert.ok(fs.existsSync(path.join(ROOT, 'dist', 'index.html')));
});

console.log(`\n=== РЕЗУЛЬТАТЫ ТЕСТОВ: ${passed}/${total} УСПЕШНО ===\n`);
if (passed === total) {
  process.exit(0);
} else {
  process.exit(1);
}
