// Прайс із Telegram-бота → сайт. Запускає GitHub Action «bot-ingest» (його викликає n8n-воркфлоу egastronom-bot).
// Той самий конвеєр, що й кнопка «Завантажити прайс» в адмінці: AI-схема колонок → картки → AI-групи → публікація
// (повторний прайс того ж постачальника оновлює його позиції, а не дублює).
// env: FILE_ID, CHAT_ID, FILE_NAME — від бота; BOT_KEY — спільний ключ з n8n; GITHUB_TOKEN — токен Action.
// Локально без бота: node tools/bot-ingest.js <файл.xlsx>  (потрібен GITHUB_TOKEN; відповідь — у консоль; DRY_RUN=1 — без публікації)
// У публічні логи Action не пишемо цін і назв — лише лічильники.
const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const JSZip = require('jszip');
const P = require('../assets/parser.js');
const G = require('../assets/groups.js');
const { Publisher } = require('../assets/publish.js');

const N8N = 'https://n8n.eg-crm.cloud/webhook';
const { FILE_ID, CHAT_ID, BOT_KEY, GITHUB_TOKEN } = process.env;
const localFile = process.argv[2];
const FILE_NAME = localFile ? path.basename(localFile) : process.env.FILE_NAME || 'прайс.xlsx';

async function reply(text) {
  if (!CHAT_ID) return console.log('[відповідь]', text);
  const r = await fetch(`${N8N}/egastronom-bot-reply`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Bot-Key': BOT_KEY },
    body: JSON.stringify({ chat_id: CHAT_ID, text }),
  }).catch((e) => ({ ok: false, status: e.message }));
  if (!r.ok) console.error('не вдалось відповісти в Telegram:', r.status);
}

async function post(hook, body, ms) {
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(`${N8N}/${hook}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctrl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const d = await r.json(); return Array.isArray(d) ? d[0] : d;
  } finally { clearTimeout(t); }
}

async function askAi(book) { // як askAi в app.js
  let d = await post('price-analyze', { fileName: FILE_NAME, sample: P.buildSample(book) }, 120000);
  if (d && d.mapping) d = d.mapping;
  if (!d || !Array.isArray(d.sheets) || !d.sheets.length) throw new Error('AI не повернув схему');
  d.sheets.forEach((s) => { s.columns = s.columns || {}; });
  return d;
}

async function askGroups(products) { // як askGroups в app.js
  const cats = new Map();
  for (const p of products) { if (!cats.has(p.category)) cats.set(p.category, []); const a = cats.get(p.category); if (a.length < 4) a.push(p.name.slice(0, 80)); }
  const d = await post('price-groups', { fileName: FILE_NAME, taxonomy: G.TAXONOMY, categories: [...cats].map(([name, samples]) => ({ name, samples })) }, 90000);
  const map = {}; for (const x of (d && d.map) || []) if (x && x.category && G.TAXONOMY[x.group]) map[x.category] = { group: x.group, sub: x.sub || '' };
  if (!Object.keys(map).length) throw new Error('порожня відповідь');
  return map;
}

async function download() {
  if (localFile) return new Uint8Array(fs.readFileSync(localFile));
  const r = await fetch(`${N8N}/egastronom-bot-file?file_id=${encodeURIComponent(FILE_ID)}`, { headers: { 'X-Bot-Key': BOT_KEY } });
  if (!r.ok) throw new Error('не вдалось забрати файл з Telegram (HTTP ' + r.status + ')');
  return new Uint8Array(await r.arrayBuffer());
}

(async () => {
  if (!GITHUB_TOKEN && !process.env.DRY_RUN) throw new Error('немає GITHUB_TOKEN');
  const notes = [];
  const book = await P.parseWorkbook(await download(), { XLSX, JSZip });

  let mapping = null;
  try { mapping = await askAi(book); } catch (e) { notes.push('AI-аналіз колонок недоступний (' + e.message + '), розібрав за правилами'); }
  if (!mapping) mapping = P.heuristicMapping(book);
  const { products, categories } = P.applyMapping(book, mapping);
  console.log(`карток: ${products.length}, з фото: ${products.filter((p) => p.image).length}`);
  if (!products.length) throw new Error('у файлі не знайшов товарів — перевір, що це прайс із назвами й цінами');

  let groupMap = null;
  try { groupMap = await askGroups(products); } catch (e) { notes.push('AI-групи недоступні, категорії за правилами'); }
  for (const p of products) Object.assign(p, G.classify(p.name, p.category, groupMap));

  if (process.env.DRY_RUN) return console.log('DRY_RUN: групи', JSON.stringify(products.reduce((a, p) => (a[p.group] = (a[p.group] || 0) + 1, a), {})));
  let res;
  for (let i = 1; ; i++) { // паралельний запуск міг посунути main — перечитуємо й пробуємо ще
    try { res = await Publisher.publishSource(GITHUB_TOKEN, { fileName: FILE_NAME, products, categories }, (p) => book.getImage(p.image.path), (t) => console.log(t)); break; }
    catch (e) { if (i >= 4 || !/GitHub (409|422)/.test(e.message)) throw e; console.log('конфлікт, повтор', i); await new Promise((r) => setTimeout(r, 3000 * i)); }
  }
  console.log(`готово: ${res.count} товарів, нових фото ${res.uploaded}, повторно ${res.reused}`);
  await reply([
    `✅ «${FILE_NAME}» на сайті`,
    res.replaced ? `Оновив прайс «${res.replaced}»: збіглось ${res.matched} позицій, дублів немає.` : 'Новий постачальник — додав окремим прайсом.',
    `Товарів: ${res.count}, нових фото: ${res.uploaded}.`,
    ...notes.map((n) => '⚠️ ' + n),
    'Клієнти побачать зміни приблизно за хвилину: https://canedius.github.io/egastronom/',
  ].join('\n'));
})().catch(async (e) => {
  console.error(e);
  await reply(`❌ «${FILE_NAME}» не опубліковано: ${e.message}`);
  process.exit(1);
});
