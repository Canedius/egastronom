/* Гастро Каталог — UI. Прайс xlsx → (AI у n8n або локальна евристика) → картки товарів. */
(() => {
  'use strict';
  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const PAGE = 60;
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const FIELD_LABELS = { name: 'Назва', price: 'Ціна', oldPrice: 'Стара ціна', pack: 'Шт/ящ', sku: 'Артикул', barcode: 'Штрихкод', status: 'Статус', category: 'Категорія' };

  // ---------- налаштування ----------
  const DEF = { eur: 50, k1: 1.15, k10: 1.12, tier: 10, hook: 'https://n8n.eg-crm.cloud/webhook/price-analyze', useAi: true };
  const settings = Object.assign({}, DEF, JSON.parse(localStorage.getItem('gc.settings') || '{}'));
  if (!settings.hook || /railway\.app/.test(settings.hook)) settings.hook = DEF.hook; // AI живе на n8n eg-crm
  const saveSettings = () => localStorage.setItem('gc.settings', JSON.stringify(settings));

  // ---------- стан ----------
  const state = { sources: [], active: 'all', group: '', cat: '', q: '', photo: false, priced: false, fav: false, sort: '', shown: PAGE };

  // ---------- обране й кошик (без реєстрації — у браузері) ----------
  const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) || d; } catch (e) { return d; } };
  const pkey = (p) => [p.sku, p.barcode, p.name].map((x) => String(x || '').trim().toLowerCase()).join('|');
  const fav = new Set(load('gc.fav', []));
  const cart = load('gc.cart', {}); // key → {qty, p: знімок товару}
  const saveFav = () => { localStorage.setItem('gc.fav', JSON.stringify([...fav])); updateCounts(); };
  const saveCart = () => { localStorage.setItem('gc.cart', JSON.stringify(cart)); updateCounts(); };
  const snap = (p) => ({ name: p.name, sku: p.sku || '', barcode: p.barcode || '', perBox: p.perBox || null, unit: unitOf(p), price: p.price, currency: p.currency || 'UAH' });
  const cardIdx = new Map(); // key → товар на екрані
  function updateCounts() {
    const n = Object.keys(cart).length; const c = $('#cartCount'); c.textContent = n; c.hidden = !n;
    const f = $('#favCount'); f.textContent = fav.size; f.hidden = !fav.size;
  }
  // рядок кошика: qty — ящики (якщо відомо шт/ящ), інакше штуки
  function line(it) {
    const units = it.p.perBox ? it.qty * it.p.perBox : it.qty;
    const price = tierPrice(it.p, it.p.perBox ? it.qty : 1);
    return { units, price, sum: price == null ? null : Math.round(price * units * 100) / 100 };
  }
  const books = new Map(); // sourceId → {book, imgUrls}

  // ---------- IndexedDB: зберігаємо завантажені файли між візитами ----------
  const idb = (() => {
    let dbp;
    const db = () => dbp || (dbp = new Promise((res, rej) => { const r = indexedDB.open('gastro-catalog', 1); r.onupgradeneeded = () => r.result.createObjectStore('files', { keyPath: 'id' }); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }));
    const tx = async (mode, fn) => { const d = await db(); return new Promise((res, rej) => { const t = d.transaction('files', mode); const st = t.objectStore('files'); const out = fn(st); t.oncomplete = () => res(out && out.result); t.onerror = () => rej(t.error); }); };
    return { put: (v) => tx('readwrite', (s) => s.put(v)), del: (id) => tx('readwrite', (s) => s.delete(id)), all: () => tx('readonly', (s) => s.getAll()) };
  })();

  // ---------- ціни ----------
  const fmt = (n) => n.toLocaleString('uk-UA', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 });
  // курс €: minfin (Львів, середній продаж) + 0,50 через n8n eur-rate; ручний з налаштувань — запасний
  let autoEur = null;
  const eurRate = () => autoEur || settings.eur;
  async function loadEur() {
    const c = JSON.parse(localStorage.getItem('gc.eur') || 'null');
    if (c && Date.now() - c.t < 15 * 60e3) { autoEur = c.rate; return; }
    try {
      const r = await fetch(settings.hook.replace(/price-analyze\/?$/, 'eur-rate'));
      const d = await r.json();
      if (d && d.rate > 0) { autoEur = d.rate; localStorage.setItem('gc.eur', JSON.stringify({ rate: d.rate, avg: d.avgSell, t: Date.now() })); }
    } catch (e) { if (c) autoEur = c.rate; }
  }

  function priceUah(p) {
    if (p.price == null) return null;
    return p.currency === 'EUR' ? p.price * eurRate() : p.price;
  }
  const tierPrice = (p, boxes) => { const b = priceUah(p); if (b == null) return null; return Math.round(b * (boxes >= settings.tier ? settings.k10 : settings.k1) * 100) / 100; };

  // ---------- джерела ----------
  // загальна група: перші слова назви → рішення AI по категорії → правила (assets/groups.js)
  const withGroup = (p, s) => { p._src = s.id; if (!p.group) Object.assign(p, Groups.classify(p.name, p.category, s.groupMap)); return p; };
  const allProducts = () => state.sources.flatMap((s) => s.products.map((p) => withGroup(p, s)));
  const activeProducts = () => (state.active === 'all' ? allProducts() : (state.sources.find((s) => s.id === state.active) || { products: [] }).products.map((p) => Object.assign(p, { _src: state.active })));

  function renderSources() {
    const el = $('#sources');
    el.innerHTML = state.sources.length
      ? state.sources.map((s) => `<li><span class="src-tag ${s.mode === 'ai' ? 'ai' : ''}">${s.mode === 'ai' ? 'AI' : s.mode === 'static' ? 'демо' : 'лок'}</span>
          <span class="src-name" title="${esc(s.fileName)}">${esc(s.fileName.replace(/\.xlsx?$/i, ''))}</span><span class="n">${s.products.length}</span>
          ${s.mode === 'static' ? (settings.ghToken ? `<button type="button" class="del" data-unpub="${esc(s.id)}" title="Прибрати з сайту">×</button>` : '') : `<button type="button" class="del" data-del="${esc(s.id)}" title="Прибрати">×</button>`}</li>`).join('')
      : '<li class="muted">Ще нічого не завантажено</li>';
    $('#clearAll').hidden = !state.sources.length;
  }

  function renderCats() {
    const list = activeProducts();
    const gCount = new Map(); const sub = new Map(); // група → (категорія постачальника → кількість)
    list.forEach((p) => {
      gCount.set(p.group, (gCount.get(p.group) || 0) + 1);
      if (!sub.has(p.group)) sub.set(p.group, new Map());
      const m = sub.get(p.group); if (p.sub) m.set(p.sub, (m.get(p.sub) || 0) + 1);
    });
    if (state.group && !gCount.has(state.group)) { state.group = ''; state.cat = ''; }
    const subs = state.group ? Groups.TAXONOMY[state.group].filter((c) => sub.get(state.group).has(c)).map((c) => [c, sub.get(state.group).get(c)]) : [];
    if (state.cat && !subs.some(([c]) => c === state.cat)) state.cat = '';
    $('#cats').innerHTML = `<li data-group="" class="${state.group ? '' : 'on'}"><span>Усі товари</span><span class="n">${list.length}</span></li>` +
      Groups.GROUPS.filter((g) => gCount.has(g)).map((g) => {
        const on = state.group === g;
        return `<li data-group="${esc(g)}" class="grp ${on && !state.cat ? 'on' : ''} ${on ? 'open' : ''}"><span>${esc(g)}</span><span class="n">${gCount.get(g)}</span></li>` +
          (on && subs.length ? subs.map(([c, n]) => `<li data-group="${esc(g)}" data-cat="${esc(c)}" class="subcat ${state.cat === c ? 'on' : ''}"><span>${esc(c)}</span><span class="n">${n}</span></li>`).join('') : '');
      }).join('');
  }

  function filtered() {
    const q = state.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    let list = activeProducts().filter((p) =>
      (!state.group || p.group === state.group) &&
      (!state.cat || p.sub === state.cat) &&
      (!state.fav || fav.has(pkey(p))) &&
      (!state.photo || p.image) &&
      (!state.priced || p.price != null) &&
      (!q.length || q.every((w) => (p.name + ' ' + p.sku + ' ' + p.barcode + ' ' + p.brand).toLowerCase().includes(w))));
    if (state.sort === 'price-asc') list = list.slice().sort((a, b) => (priceUah(a) ?? 1e12) - (priceUah(b) ?? 1e12));
    if (state.sort === 'price-desc') list = list.slice().sort((a, b) => (priceUah(b) ?? -1) - (priceUah(a) ?? -1));
    if (state.sort === 'name') list = list.slice().sort((a, b) => a.name.localeCompare(b.name, 'uk'));
    return list;
  }

  // одиниця ціни: лише коротке значення (шт, кг, л…); «24 шт/ящ» з колонки пакування — не одиниця
  const unitOf = (p) => { const u = String(p.unit || '').trim().toLowerCase().replace(/\.$/, ''); return /^(шт|кг|г|л|мл|уп|пач|бут|бан|пак|ящ)[а-яіїє]*$/.test(u) && u.length <= 6 ? u : 'шт'; };
  const NOPHOTO = `<div class="nophoto"><svg viewBox="0 0 24 24" width="42" height="42"><rect x="3" y="5" width="18" height="14" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="9" cy="10" r="1.8" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M4 17l5-4 4 3 3-2 4 3" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M3 3l18 18" stroke="currentColor" stroke-width="1.5"/></svg>Немає фото</div>`;

  function imgSrc(p) {
    if (!p.image) return null;
    if (p.image.url) return p.image.url;
    const b = books.get(p._src);
    return b && b.imgUrls.get(p.image.path);
  }

  function cardHtml(p) {
    const src = imgSrc(p);
    const base = priceUah(p);
    const unit = esc(unitOf(p));
    const box = p.perBox ? `<span class="box"><svg viewBox="0 0 24 24" width="14" height="14"><path d="M3 7l9-4 9 4v10l-9 4-9-4z M3 7l9 4 9-4 M12 11v10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>${p.perBox} шт/ящ</span>` : '';
    const meta = [p.sku && `арт. ${esc(p.sku)}`, p.barcode && esc(p.barcode), p.weight && esc(p.weight)].filter(Boolean).map((x) => `<span>${x}</span>`).join('');
    const old = p.oldPrice != null ? `<s>${fmt(Math.round((p.currency === 'EUR' ? p.oldPrice * eurRate() : p.oldPrice) * settings.k1 * 100) / 100)}</s>` : '';
    const prices = base == null
      ? `<div class="prices"><span class="ask">${esc(p.priceText && !/^\d/.test(p.priceText) ? p.priceText : 'Ціну уточнюйте')}</span></div>`
      : `<div class="prices">
          <div class="pr"><span>Ціна від 1 ящ</span><b>${old}${fmt(tierPrice(p, 1))} грн/${unit}</b></div>
          <div class="pr second"><span>Ціна від ${settings.tier} ящ</span><b>${fmt(tierPrice(p, settings.tier))} грн/${unit}</b></div>
        </div>`;
    const k = pkey(p); cardIdx.set(k, p);
    return `<article class="card" data-k="${esc(k)}">
      <button type="button" class="fav ${fav.has(k) ? 'on' : ''}" data-fav title="Обране" aria-label="Обране"><svg viewBox="0 0 24 24" width="20" height="20"><path d="M12 20s-7-4.4-9.3-8.6C1.2 8.6 2.9 5 6.3 5c2 0 3.3 1.1 3.9 2.2h3.6C14.4 6.1 15.7 5 17.7 5c3.4 0 5.1 3.6 3.6 6.4C19 15.6 12 20 12 20z"/></svg></button>
      <div class="pic">${src ? `<img loading="lazy" src="${esc(src)}" alt="${esc(p.name)}">` : NOPHOTO}</div>
      <div class="body">
        <div class="name" title="${esc(p.name)}">${esc(p.name)}</div>
        ${meta ? `<div class="meta">${meta}</div>` : ''}
        ${prices}
        <div class="buy">${buyHtml(p, k)}</div>
      </div>
    </article>`;
  }

  const qStep = (perBox) => (perBox ? 1 : 10);
  function buyHtml(p, k) {
    const it = cart[k]; const u = p.perBox ? 'ящ' : 'шт';
    if (!it) return `<button type="button" class="btn btn-teal" data-add>В кошик</button>`;
    return `<div class="qty"><button type="button" data-dec aria-label="Менше">−</button><input type="number" min="0" value="${it.qty}" data-qty><small>${u}</small><button type="button" data-inc aria-label="Більше">+</button></div>`;
  }
  function setQty(k, qty, p) {
    // від 1 ящ; якщо шт/ящ невідомо — штуки, кратно 10
    const st = qStep((p && p.perBox) || (cart[k] && cart[k].p.perBox));
    qty = Math.max(0, Math.ceil((Math.floor(+qty || 0)) / st) * st);
    if (!qty) delete cart[k]; else cart[k] = { qty, p: p ? snap(p) : cart[k].p };
    saveCart();
    const card = $(`#grid .card[data-k="${CSS.escape(k)}"]`);
    if (card) { const prod = cardIdx.get(k); if (prod) card.querySelector('.buy').innerHTML = buyHtml(prod, k); }
    if ($('#dlgCart').open) renderCart();
  }

  // каскадна поява карток: лише opacity/transform, затримка обмежена, щоб довга партія не «тягнулась»
  function animateCards(cards) {
    if (reduceMotion.matches) return;
    cards.forEach((el, i) => el.animate(
      [{ opacity: 0, transform: 'translateY(14px)' }, { opacity: 1, transform: 'none' }],
      { duration: 320, delay: Math.min(i, 11) * 35, easing: 'cubic-bezier(.2, .8, .2, 1)', fill: 'backwards' }));
  }
  // фото: проявляється після завантаження (кешовані — одразу)
  function watchImages(root) {
    root.querySelectorAll('.pic img:not(.loaded)').forEach((img) => {
      if (img.complete && img.naturalWidth) { img.classList.add('loaded'); img.parentElement.classList.add('ready'); }
    });
  }

  function renderGrid(append = 0) {
    const list = filtered();
    const has = state.sources.length > 0;
    $('#empty').hidden = has || !document.body.classList.contains('admin');
    $('#emptyClient').hidden = has || document.body.classList.contains('admin');
    $('#title').innerHTML = esc(state.cat || state.group || 'Каталог') + (has ? `<small>${list.length} товарів</small>` : '');
    const grid = $('#grid');
    if (!append) cardIdx.clear();
    if (append) {
      const before = grid.children.length;
      grid.insertAdjacentHTML('beforeend', list.slice(before, state.shown).map(cardHtml).join(''));
      animateCards([...grid.children].slice(before));
    } else {
      grid.innerHTML = list.slice(0, state.shown).map(cardHtml).join('');
    }
    watchImages(grid);
    $('#more').hidden = list.length <= state.shown;
    $('#more').textContent = `Показати ще ${Math.min(PAGE, list.length - state.shown)}`;
    $('#shownInfo').textContent = list.length > state.shown ? `Показано ${state.shown} з ${list.length}` : '';
  }

  function renderMapping() {
    const s = state.sources.find((x) => x.id === state.active);
    const bar = $('#mappingBar');
    if (!s || !s.mapping || !books.has(s.id)) { bar.hidden = true; return; }
    const book = books.get(s.id).book;
    bar.hidden = false;
    bar.innerHTML = `<span class="lbl">${s.mode === 'ai' ? 'AI визначив колонки' : 'Колонки (локально)'}:</span>` +
      s.mapping.sheets.map((sm, si) => {
        const sh = book.sheets.find((x) => x.name === sm.sheet) || book.sheets[0];
        const hdr = (c) => { for (const r of [sm.headerRow - 1, sm.headerRow]) { const cell = sh.grid[r] && sh.grid[r][c]; if (cell) return cell.t.slice(0, 22); } return ''; };
        const opts = (cur) => `<option value="">—</option>` + Array.from({ length: sh.maxCol + 1 }, (_, c) => { const L = XlsxCatalog.colLetter(c); return `<option value="${L}" ${cur === L ? 'selected' : ''}>${L} ${esc(hdr(c))}</option>`; }).join('');
        return (s.mapping.sheets.length > 1 ? `<b>${esc(sm.sheet)}</b>` : '') +
          Object.keys(FIELD_LABELS).map((f) => `<label>${FIELD_LABELS[f]} <select data-map="${si}" data-f="${f}">${opts(sm.columns[f])}</select></label>`).join('') +
          `<label>Валюта <select data-map="${si}" data-f="currency"><option ${sm.currency !== 'EUR' ? 'selected' : ''}>UAH</option><option ${sm.currency === 'EUR' ? 'selected' : ''}>EUR</option></select></label>`;
      }).join('') + (s.mapping.note ? `<span class="muted">${esc(s.mapping.note)}</span>` : '');
  }

  function renderAll() { renderSources(); renderCats(); renderMapping(); renderGrid(); }

  // ---------- обробка файлу ----------
  const stepsEl = $('#steps');
  function step(text) {
    stepsEl.hidden = false;
    const li = document.createElement('li'); li.className = 'run'; li.textContent = text; stepsEl.appendChild(li);
    return { note: (t) => { let sm = li.querySelector('small'); if (!sm) { sm = document.createElement('small'); li.appendChild(sm); } sm.textContent = t; }, ok: (note) => { li.className = 'ok'; li.querySelectorAll('small').forEach((x) => x.remove()); if (note) li.insertAdjacentHTML('beforeend', `<small>${esc(note)}</small>`); }, warn: (note) => { li.className = 'warn'; li.querySelectorAll('small').forEach((x) => x.remove()); li.insertAdjacentHTML('beforeend', `<small>${esc(note)}</small>`); }, err: (note) => { li.className = 'err'; li.querySelectorAll('small').forEach((x) => x.remove()); li.insertAdjacentHTML('beforeend', `<small>${esc(note)}</small>`); } };
  }

  async function askAi(fileName, book) {
    const sample = XlsxCatalog.buildSample(book);
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 120000);
    try {
      const r = await fetch(settings.hook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fileName, sample }), signal: ctrl.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      let data = await r.json();
      if (Array.isArray(data)) data = data[0];
      if (data && data.mapping) data = data.mapping;
      if (!data || !Array.isArray(data.sheets) || !data.sheets.length) throw new Error('AI не повернув схему');
      data.sheets.forEach((s) => { s.columns = s.columns || {}; });
      return data;
    } finally { clearTimeout(t); }
  }

  // категорії постачальника (з прикладами товарів) → загальні групи; вебхук price-groups поруч із price-analyze
  async function askGroups(fileName, products) {
    const cats = new Map();
    for (const p of products) { if (!cats.has(p.category)) cats.set(p.category, []); const a = cats.get(p.category); if (a.length < 4) a.push(p.name.slice(0, 80)); }
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 90000);
    try {
      const r = await fetch(settings.hook.replace(/price-analyze\/?$/, 'price-groups'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctrl.signal,
        body: JSON.stringify({ fileName, taxonomy: Groups.TAXONOMY, categories: [...cats].map(([name, samples]) => ({ name, samples })) }) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      let d = await r.json(); if (Array.isArray(d)) d = d[0];
      const map = {}; for (const x of (d && d.map) || []) if (x && x.category && Groups.TAXONOMY[x.group]) map[x.category] = { group: x.group, sub: x.sub || '' };
      if (!Object.keys(map).length) throw new Error('порожня відповідь');
      return map;
    } finally { clearTimeout(t); }
  }

  async function processFile(file, saved) {
    const id = saved ? saved.id : `f${Date.now().toString(36)}`;
    let buf = saved ? saved.buf : null;
    const s1 = saved ? null : step(`Читаю «${file.name}»`);
    try {
      if (!buf) buf = await file.arrayBuffer();
      const book = await XlsxCatalog.parseWorkbook(new Uint8Array(buf), { XLSX, JSZip });
      const imgCount = book.sheets.reduce((a, s) => a + s.images.length, 0);
      s1 && s1.ok(`${book.sheets.length} арк., ${imgCount} фото`);

      let mapping = saved && saved.mapping; let mode = saved ? saved.mode : 'local';
      if (!mapping) {
        if (settings.useAi && settings.hook) {
          const s2 = step('AI аналізує структуру прайсу');
          try { mapping = await askAi(file.name, book); mode = 'ai'; s2.ok(mapping.sheets.map((x) => x.sheet).join(', ')); } catch (e) { s2.warn('не вдалось: ' + e.message + ' → локально'); }
        }
        if (!mapping) { const s3 = step('Локальний аналіз колонок'); mapping = XlsxCatalog.heuristicMapping(book); mode = 'local'; mapping.sheets.length ? s3.ok() : s3.err('не знайдено товарів'); }
      }

      const s4 = saved ? null : step('Будую картки');
      const { products, categories } = XlsxCatalog.applyMapping(book, mapping);
      const imgUrls = new Map();
      for (const p of products) {
        if (p.image && !imgUrls.has(p.image.path)) {
          const bytes = await book.getImage(p.image.path);
          if (bytes) imgUrls.set(p.image.path, URL.createObjectURL(new Blob([bytes], { type: p.image.mime })));
        }
      }
      books.set(id, { book, imgUrls });
      let groupMap = saved && saved.groupMap;
      if (!groupMap && !saved && settings.useAi && settings.hook) {
        const s5 = step('AI зводить категорії в загальні групи');
        try { groupMap = await askGroups(file.name, products); s5.ok(Object.keys(groupMap).length + ' категорій'); } catch (e) { s5.warn('не вдалось: ' + e.message + ' → за правилами'); }
      }
      const src = { id, fileName: saved ? saved.fileName : file.name, mode, mapping, products, categories, groupMap };
      state.sources = state.sources.filter((x) => x.id !== id).concat(src);
      if (!saved) {
        s4.ok(`${products.length} товарів, ${products.filter((p) => p.image).length} з фото`);
        await idb.put({ id, fileName: src.fileName, buf, mapping, mode, groupMap, at: Date.now() }).catch(() => {});
        if (settings.ghToken) {
          const s6 = step('Публікую на сайт для клієнтів');
          try {
            products.forEach((p) => Object.assign(p, Groups.classify(p.name, p.category, groupMap)));
            const res = await Publisher.publishSource(settings.ghToken, { fileName: src.fileName, products, categories }, (p) => book.getImage(p.image.path), (t) => s6.note(t));
            s6.ok((res.replaced ? `оновлено «${res.replaced}» (збіглось ${res.matched} поз.)` : 'новий постачальник') + ` · ${res.count} товарів, нових фото ${res.uploaded}`);
            await idb.del(id).catch(() => {}); // тепер він на сайті — локальна копія не потрібна, інакше буде дубль
            state.sources = state.sources.filter((x) => x.id !== res.id);
            toast('Опубліковано. Клієнти побачать оновлення приблизно за хвилину.');
          } catch (e) { s6.err(e.message + ' — прайс лишився лише у цьому браузері'); }
        }
        state.group = ''; state.cat = ''; state.shown = PAGE;
        if (!settings.ghToken) setTimeout(() => $('#dlgUpload').close(), 900);
      }
      renderAll();
    } catch (e) {
      console.error(e);
      if (s1) s1.err(e.message); else toast('Не вдалося відкрити збережений прайс: ' + e.message);
    }
  }

  async function reapply(sourceId) {
    const s = state.sources.find((x) => x.id === sourceId); const b = books.get(sourceId);
    if (!s || !b) return;
    const { products, categories } = XlsxCatalog.applyMapping(b.book, s.mapping);
    for (const p of products) if (p.image && !b.imgUrls.has(p.image.path)) { const bytes = await b.book.getImage(p.image.path); if (bytes) b.imgUrls.set(p.image.path, URL.createObjectURL(new Blob([bytes], { type: p.image.mime }))); }
    s.products = products; s.categories = categories;
    idb.all().then((all) => { const rec = all.find((x) => x.id === sourceId); if (rec) { rec.mapping = s.mapping; idb.put(rec); } }).catch(() => {});
    renderSources(); renderCats(); renderGrid();
  }

  function toast(t) { const el = $('#toast'); el.textContent = t; el.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => (el.hidden = true), 2600); }

  // ---------- події ----------
  // адмін-режим (завантаження прайсів, налаштування): відкрити сайт з ?admin один раз — браузер запам'ятає; ?admin=off — вийти
  // admin може стояти і після # (…/#Сири?admin) — шукаємо по всій адресі
  const adm = decodeURIComponent(location.href).match(/[?&#/]admin(?:=(\w+))?(?![\wа-яіїєґ])/i);
  if (adm) { if (adm[1] === 'off') localStorage.removeItem('gc.admin'); else localStorage.setItem('gc.admin', '1'); }
  const isAdmin = localStorage.getItem('gc.admin') === '1';
  document.body.classList.toggle('admin', isAdmin);
  $('#openUpload').hidden = !isAdmin; $('#openSettings').hidden = !isAdmin;

  function openUpload() {
    if (!isAdmin) return;
    stepsEl.innerHTML = ''; stepsEl.hidden = true;
    $('#dlgUpload').showModal();
  }
  const takeFiles = (files) => { [...files].filter((f) => /\.xls[xm]?$/i.test(f.name)).forEach((f) => processFile(f)); };

  $('#openUpload').onclick = openUpload;
  $('#file').onchange = (e) => { if (!$('#dlgUpload').open) openUpload(); takeFiles(e.target.files); e.target.value = ''; };
  for (const el of [$('#drop'), $('#dropBig')]) {
    el.addEventListener('dragover', (e) => { e.preventDefault(); el.classList.add('over'); });
    el.addEventListener('dragleave', () => el.classList.remove('over'));
    el.addEventListener('drop', (e) => { e.preventDefault(); el.classList.remove('over'); if (!isAdmin) return; if (!$('#dlgUpload').open) openUpload(); takeFiles(e.dataTransfer.files); });
  }
  $('#dropBig').onclick = () => $('#file').click();
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => { if (!e.target.closest('.drop')) { e.preventDefault(); if (isAdmin && e.dataTransfer.files.length) { openUpload(); takeFiles(e.dataTransfer.files); } } });

  $('#openSettings').onclick = () => {
    $('#sEur').value = settings.eur; $('#eurAuto').textContent = autoEur ? `зараз авто: ${fmt(autoEur)} (minfin, сер. продаж + 0,50); ручний — лише якщо minfin недоступний` : 'авто-курс недоступний — діє ручний'; $('#sK1').value = settings.k1; $('#sK10').value = settings.k10; $('#sTier').value = settings.tier;
    $('#sGh').value = settings.ghToken || ''; $('#sHook').value = settings.hook; $('#sUseAi').checked = settings.useAi;
    $('#dlgSettings').showModal();
  };
  $('#saveSettings').onclick = () => {
    settings.eur = +$('#sEur').value || DEF.eur; settings.k1 = +$('#sK1').value || DEF.k1; settings.k10 = +$('#sK10').value || DEF.k10;
    settings.tier = Math.max(1, Math.floor(+$('#sTier').value || DEF.tier)); settings.hook = $('#sHook').value.trim(); settings.ghToken = $('#sGh').value.trim(); settings.useAi = $('#sUseAi').checked;
    saveSettings(); $('#dlgSettings').close(); renderGrid(); toast('Збережено');
  };

  $('#q').oninput = (e) => { state.q = e.target.value; state.shown = PAGE; renderGrid(); };
  $('#fFav').onchange = (e) => { state.fav = e.target.checked; state.shown = PAGE; renderGrid(); };
  $('#openFav').onclick = () => { state.fav = !state.fav; $('#fFav').checked = state.fav; state.shown = PAGE; renderGrid(); window.scrollTo({ top: 0, behavior: 'smooth' }); };
  $('#grid').addEventListener('click', (e) => {
    const card = e.target.closest('.card'); if (!card) return;
    const k = card.dataset.k; const p = cardIdx.get(k);
    if (e.target.closest('[data-fav]')) {
      const b = e.target.closest('[data-fav]');
      if (fav.has(k)) fav.delete(k); else fav.add(k);
      b.classList.toggle('on', fav.has(k)); saveFav();
      if (!reduceMotion.matches) b.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.3)' }, { transform: 'scale(1)' }], { duration: 260, easing: 'ease-out' });
      if (state.fav && !fav.has(k)) renderGrid();
    } else if (e.target.closest('[data-add]')) setQty(k, qStep(p && p.perBox), p);
    else if (e.target.closest('[data-inc]')) setQty(k, (cart[k] ? cart[k].qty : 0) + qStep(p && p.perBox), p);
    else if (e.target.closest('[data-dec]')) setQty(k, (cart[k] ? cart[k].qty : 0) - qStep(p && p.perBox), p);
  });
  $('#grid').addEventListener('change', (e) => { if (e.target.matches('[data-qty]')) { const k = e.target.closest('.card').dataset.k; setQty(k, e.target.value, cardIdx.get(k)); } });

  // ---------- кошик ----------
  function renderCart() {
    const keys = Object.keys(cart);
    $('#cartForm').hidden = !keys.length;
    if (!keys.length) { $('#cartBody').innerHTML = '<p class="muted cart-empty">Кошик порожній. Додайте товари кнопкою «В кошик».</p>'; return; }
    let total = 0; let noPrice = 0;
    const rows = keys.map((k, i) => {
      const it = cart[k]; const l = line(it); if (l.sum == null) noPrice++; else total += l.sum;
      return `<tr data-k="${esc(k)}"><td>${i + 1}</td><td>${esc(it.p.name)}<div class="muted">${[it.p.sku && 'арт. ' + esc(it.p.sku), it.p.perBox && it.p.perBox + ' шт/ящ'].filter(Boolean).join(' · ')}</div></td>
        <td class="num"><div class="qty sm"><button type="button" data-dec>−</button><input type="number" min="0" value="${it.qty}" data-qty><small>${it.p.perBox ? 'ящ' : 'шт'}</small><button type="button" data-inc>+</button></div></td>
        <td class="num">${fmt(l.units)} шт</td><td class="num">${l.price == null ? '—' : fmt(l.price)}</td><td class="num"><b>${l.sum == null ? 'уточн.' : fmt(l.sum)}</b></td>
        <td><button type="button" class="x" data-rm title="Прибрати">×</button></td></tr>`;
    }).join('');
    $('#cartBody').innerHTML = `<div class="cart-scroll"><table class="cart-table"><thead><tr><th>№</th><th>Товар</th><th class="num">Кількість</th><th class="num">Штук</th><th class="num">Ціна, грн/шт</th><th class="num">Сума, грн</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
      <div class="cart-total"><span>Разом${noPrice ? ` <small class="muted">(${noPrice} без ціни)</small>` : ''}</span><b>${fmt(Math.round(total * 100) / 100)} грн</b></div>`;
  }
  const client = load('gc.client', {});
  $('#openCart').onclick = () => { $('#cName').value = client.name || ''; $('#cPhone').value = client.phone || ''; $('#cNote').value = client.note || ''; renderCart(); $('#dlgCart').showModal(); };
  $('#cartBody').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-k]'); if (!tr) return; const k = tr.dataset.k;
    if (e.target.closest('[data-rm]')) setQty(k, 0);
    else if (e.target.closest('[data-inc]')) setQty(k, cart[k].qty + qStep(cart[k].p.perBox));
    else if (e.target.closest('[data-dec]')) setQty(k, cart[k].qty - qStep(cart[k].p.perBox));
  });
  $('#cartBody').addEventListener('change', (e) => { if (e.target.matches('[data-qty]')) setQty(e.target.closest('tr').dataset.k, e.target.value); });
  $('#cartForm').addEventListener('input', () => { client.name = $('#cName').value; client.phone = $('#cPhone').value; client.note = $('#cNote').value; localStorage.setItem('gc.client', JSON.stringify(client)); });
  $('#cartClear').onclick = () => { if (!confirm('Очистити кошик?')) return; Object.keys(cart).forEach((k) => delete cart[k]); saveCart(); renderCart(); renderGrid(); };
  $('#cartExport').onclick = () => {
    const now = new Date();
    const rows = [['Замовлення egastronom'], ['Дата', now.toLocaleString('uk-UA')], ['Замовник', client.name || ''], ['Телефон', client.phone || ''], ['Коментар', client.note || ''], [],
      ['№', 'Назва', 'Артикул', 'Штрихкод', 'Шт/ящ', 'Ящиків', 'Кількість, шт', 'Ціна, грн/шт', 'Сума, грн']];
    let total = 0;
    Object.values(cart).forEach((it, i) => {
      const l = line(it); if (l.sum != null) total += l.sum;
      rows.push([i + 1, it.p.name, it.p.sku, it.p.barcode, it.p.perBox || '', it.p.perBox ? it.qty : '', l.units, l.price == null ? 'уточнюйте' : l.price, l.sum == null ? '' : l.sum]);
    });
    rows.push([], ['', '', '', '', '', '', '', 'Разом', Math.round(total * 100) / 100]);
    const ws = XLSX.utils.aoa_to_sheet(rows);
    ws['!cols'] = [{ wch: 5 }, { wch: 60 }, { wch: 14 }, { wch: 16 }, { wch: 8 }, { wch: 8 }, { wch: 13 }, { wch: 13 }, { wch: 13 }];
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Замовлення');
    const d = now.toLocaleDateString('uk-UA').replace(/\./g, '-');
    XLSX.writeFile(wb, `Замовлення_${(client.name || '').replace(/[\\/:*?"<>|]+/g, '').trim().slice(0, 40) || 'egastronom'}_${d}.xlsx`);
  };

  $('#fPhoto').onchange = (e) => { state.photo = e.target.checked; state.shown = PAGE; renderGrid(); };
  $('#fPrice').onchange = (e) => { state.priced = e.target.checked; state.shown = PAGE; renderGrid(); };
  $('#sort').onchange = (e) => { state.sort = e.target.value; renderGrid(); };
  $('#more').onclick = () => { state.shown += PAGE; renderGrid(1); };
  // вибрана категорія живе в адресі (#Сири/Крем-сир): переживає перезавантаження, нею можна поділитись
  const readHash = () => { const [g = '', c = ''] = decodeURIComponent(location.hash.slice(1)).replace(/[?&]admin(=\w+)?\W*$/i, '').split('/'); state.group = Groups.TAXONOMY[g] ? g : ''; state.cat = state.group && Groups.TAXONOMY[g].includes(c) ? c : ''; };
  const writeHash = () => history.replaceState(null, '', state.group ? '#' + encodeURIComponent(state.group) + (state.cat ? '/' + encodeURIComponent(state.cat) : '') : location.pathname + location.search);
  window.addEventListener('hashchange', () => { readHash(); state.shown = PAGE; renderCats(); renderGrid(); });
  $('#cats').onclick = (e) => { const li = e.target.closest('li'); if (!li) return; state.group = li.dataset.group || ''; state.cat = li.dataset.cat || ''; state.shown = PAGE; writeHash(); renderCats(); renderGrid(); window.scrollTo({ top: 0, behavior: 'smooth' }); };
  $('#sources').onclick = async (e) => {
    const un = e.target.closest('[data-unpub]');
    if (un) {
      const s = state.sources.find((x) => x.id === un.dataset.unpub);
      if (!s || !confirm(`Прибрати «${s.fileName}» з сайту для всіх клієнтів?`)) return;
      try { un.disabled = true; await Publisher.unpublishSource(settings.ghToken, s.id); state.sources = state.sources.filter((x) => x.id !== s.id); renderAll(); toast('Прибрано з сайту'); } catch (err) { un.disabled = false; toast('Не вдалось: ' + err.message); }
      return;
    }
    const del = e.target.closest('[data-del]');
    if (del) {
      const id = del.dataset.del; const b = books.get(id);
      if (b) b.imgUrls.forEach((u) => URL.revokeObjectURL(u));
      books.delete(id); state.sources = state.sources.filter((s) => s.id !== id); await idb.del(id).catch(() => {});
        renderAll();
    }
  };
  $('#clearAll').onclick = async () => {
    const btn = $('#clearAll'); const onSite = state.sources.some((s) => s.mode === 'static');
    if (onSite && !settings.ghToken) return toast('Спершу вставте токен GitHub і натисніть «Зберегти»');
    const n = state.sources.reduce((a, s) => a + s.products.length, 0);
    if (!confirm(`Прибрати з сайту ВСІ товари (${n}) усіх постачальників? Каталог для клієнтів буде порожній, доки не завантажите нові прайси.`)) return;
    btn.disabled = true; btn.textContent = 'Обнуляю…';
    try {
      if (onSite) await Publisher.clearAll(settings.ghToken);
      for (const [id, b] of books) { b.imgUrls.forEach((u) => URL.revokeObjectURL(u)); await idb.del(id).catch(() => {}); }
      books.clear(); state.sources = []; state.group = ''; state.cat = ''; state.shown = PAGE; writeHash(); renderAll();
      toast('Усі товари прибрано. Клієнти побачать зміни приблизно за хвилину.');
    } catch (err) { toast('Не вдалось: ' + err.message); }
    btn.disabled = false; btn.textContent = 'Обнулити всі товари';
  };
  $('#mappingBar').onchange = (e) => {
    const sel = e.target.closest('select[data-map]'); if (!sel) return;
    const s = state.sources.find((x) => x.id === state.active); const sm = s.mapping.sheets[+sel.dataset.map];
    if (sel.dataset.f === 'currency') sm.currency = sel.value; else sm.columns[sel.dataset.f] = sel.value || null;
    reapply(s.id);
  };

  // збільшення фото по кліку: FLIP-анімація з мініатюри (лише transform/opacity)
  const dlgPhoto = $('#dlgPhoto'); const photoImg = $('#photoImg');
  const EASE_OUT = 'cubic-bezier(.2, .8, .2, 1)'; const EASE_IN = 'cubic-bezier(.4, 0, 1, 1)';
  let thumb = null; let busy = false;
  const flipFrom = (from, to) => {
    const dx = from.left + from.width / 2 - (to.left + to.width / 2);
    const dy = from.top + from.height / 2 - (to.top + to.height / 2);
    return `translate(${dx}px, ${dy}px) scale(${from.width / to.width})`;
  };
  const visible = (rc) => rc.width > 0 && rc.bottom > 0 && rc.top < innerHeight;

  async function openPhoto(img) {
    if (busy) return; busy = true; thumb = img;
    photoImg.src = img.src; photoImg.alt = img.alt; $('#photoName').textContent = img.alt;
    try { await photoImg.decode(); } catch (e) { /* покажемо як є */ }
    // розмір під пропорції фото, щоб рамка = зображення (тоді FLIP точний)
    const maxW = Math.min(innerWidth * 0.86, 720), maxH = innerHeight - 140;
    const ratio = (photoImg.naturalWidth || 1) / (photoImg.naturalHeight || 1);
    let w = maxW, h = w / ratio; if (h > maxH) { h = maxH; w = h * ratio; }
    photoImg.style.width = w + 'px'; photoImg.style.height = h + 'px';
    dlgPhoto.showModal();
    requestAnimationFrame(() => dlgPhoto.classList.add('shown'));
    const from = img.getBoundingClientRect(), to = photoImg.getBoundingClientRect();
    const anim = reduceMotion.matches
      ? photoImg.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 150 })
      : photoImg.animate([{ transform: flipFrom(from, to), borderRadius: '0px' }, { transform: 'none', borderRadius: '10px' }], { duration: 340, easing: EASE_OUT });
    img.style.visibility = 'hidden'; // «той самий» об'єкт летить, а не копія
    await anim.finished.catch(() => {}); busy = false;
  }

  async function closePhoto() {
    if (busy || !dlgPhoto.open) return; busy = true;
    dlgPhoto.classList.remove('shown');
    const to = photoImg.getBoundingClientRect(); const from = thumb && thumb.getBoundingClientRect();
    const anim = reduceMotion.matches || !from || !visible(from)
      ? photoImg.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: reduceMotion.matches ? 'none' : 'scale(.94)' }], { duration: 160, easing: EASE_IN })
      : photoImg.animate([{ transform: 'none' }, { transform: flipFrom(from, to) }], { duration: 240, easing: EASE_IN });
    await anim.finished.catch(() => {});
    dlgPhoto.close(); if (thumb) thumb.style.visibility = ''; thumb = null; busy = false;
  }

  $('#grid').addEventListener('click', (e) => { const img = e.target.closest('.pic img'); if (img) openPhoto(img); });
  dlgPhoto.addEventListener('click', closePhoto); // клік будь-де — закрити
  dlgPhoto.addEventListener('cancel', (e) => { e.preventDefault(); closePhoto(); }); // Esc — теж з анімацією

  $('#grid').addEventListener('load', (e) => {
    if (e.target.tagName === 'IMG') { e.target.classList.add('loaded'); e.target.parentElement.classList.add('ready'); }
  }, true);
  $('#grid').addEventListener('error', (e) => { if (e.target.tagName === 'IMG') e.target.parentElement.classList.add('ready'); }, true);

  // ---------- старт ----------
  (async () => {
    try {
      const r = await fetch('data/catalog.json', { cache: 'no-cache' });
      if (r.ok) {
        const cat = await r.json();
        for (const s of cat.sources || []) state.sources.push(Object.assign({ mode: 'static' }, s));
      }
    } catch (e) { /* демо-каталогу немає — не страшно */ }
    readHash(); renderAll(); updateCounts();
    loadEur().then(() => { if (autoEur) renderGrid(); });
    try { for (const rec of (await idb.all()).sort((a, b) => a.at - b.at)) await processFile(null, rec); } catch (e) { /* без IndexedDB */ }
  })();
})();
