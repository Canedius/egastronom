/* XlsxCatalog — розбір прайсу xlsx у картки товарів.
 * Працює і в браузері (window.XlsxCatalog), і в Node (module.exports).
 * Залежності передаються ззовні: { XLSX (SheetJS), JSZip }.
 *
 * parseWorkbook(buf, deps)     → { sheets:[{name, grid, maxCol, images:[{row,col,path,mime}]}], getImage(path) }
 * buildSample(book)            → компактний зразок для AI (перші рядки кожного аркуша)
 * heuristicMapping(book)       → схема колонок без AI (запасний варіант)
 * applyMapping(book, mapping)  → { products:[...], categories:[...] }
 *
 * Схема (mapping), яку повертає AI або евристика:
 * { sheets: [{ sheet, headerRow, firstDataRow, currency, priceUnit,
 *     columns: { name, price, oldPrice, unit, sku, barcode, pack, weight, stock, status, expiry, brand, category } }] }
 * Колонки — літери Excel ("C"), рядки — номери Excel (з 1).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.XlsxCatalog = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const FIELDS = ['name', 'price', 'oldPrice', 'unit', 'sku', 'barcode', 'pack', 'weight', 'stock', 'status', 'expiry', 'brand', 'category'];

  // ---------- утиліти ----------
  const colLetter = (c) => { let s = ''; c++; while (c > 0) { const m = (c - 1) % 26; s = String.fromCharCode(65 + m) + s; c = Math.floor((c - 1) / 26); } return s; };
  const colIndex = (l) => { if (l == null || l === '') return -1; if (typeof l === 'number') return l; const L = String(l).toUpperCase().trim(); if (!/^[A-Z]{1,3}$/.test(L)) return -1; let n = 0; for (const ch of L) { const k = ch.charCodeAt(0) - 64; if (k < 1 || k > 26) return -1; n = n * 26 + k; } return n - 1; };
  const clean = (s) => String(s == null ? '' : s).replace(/\r/g, '').replace(/[ \t ]+/g, ' ').trim();
  const tag = (name) => `(?:[\\w-]+:)?${name}`;
  const attr = (xml, name) => { const m = xml.match(new RegExp(`\\b(?:[\\w-]+:)?${name}="([^"]*)"`)); return m ? m[1] : null; };
  const relsMap = (xml) => {
    const out = {};
    if (!xml) return out;
    for (const m of xml.matchAll(/<(?:\w+:)?Relationship\b[^>]*>/g)) out[attr(m[0], 'Id')] = attr(m[0], 'Target');
    return out;
  };
  const resolvePath = (base, target) => {
    if (!target) return null;
    if (target.startsWith('/')) return target.slice(1);
    const parts = base.split('/'); parts.pop();
    for (const seg of target.split('/')) { if (seg === '..') parts.pop(); else if (seg !== '.') parts.push(seg); }
    return parts.join('/');
  };
  const relsPathFor = (p) => { const i = p.lastIndexOf('/'); return `${p.slice(0, i)}/_rels/${p.slice(i + 1)}.rels`; };
  const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp', emf: 'image/emf', wmf: 'image/wmf', tif: 'image/tiff', tiff: 'image/tiff' };

  const parseNumber = (v) => {
    if (typeof v === 'number') return isFinite(v) ? v : null;
    const s = clean(v).replace(/грн\.?|uah|₴|€|eur|\$|usd/gi, '').replace(/\s/g, '');
    if (!/^-?\d+([.,]\d+)?$/.test(s)) return null;
    return parseFloat(s.replace(',', '.'));
  };

  // ---------- читання книги ----------
  async function parseWorkbook(buf, deps) {
    const { XLSX, JSZip } = deps;
    const wb = XLSX.read(buf, { type: 'array', cellDates: false, dense: false });
    let zip = null;
    try { zip = await JSZip.loadAsync(buf); } catch (e) { zip = null; }
    const readText = async (p) => (zip && zip.file(p) ? zip.file(p).async('string') : null);

    // аркуш → шлях до sheetN.xml
    const sheetPaths = {};
    const wbXml = await readText('xl/workbook.xml');
    const wbRels = relsMap(await readText('xl/_rels/workbook.xml.rels'));
    if (wbXml) {
      for (const m of wbXml.matchAll(new RegExp(`<${tag('sheet')}\\b[^>]*>`, 'g'))) {
        const name = attr(m[0], 'name'); const rid = attr(m[0], 'id');
        if (name && rid && wbRels[rid]) sheetPaths[decodeXml(name)] = resolvePath('xl/workbook.xml', wbRels[rid]);
      }
    }

    const sheets = [];
    for (const name of wb.SheetNames) {
      const ws = wb.Sheets[name];
      const grid = [];
      let maxCol = 0;
      if (ws && ws['!ref']) {
        const range = XLSX.utils.decode_range(ws['!ref']);
        for (let r = range.s.r; r <= range.e.r; r++) {
          let row = null;
          for (let c = range.s.c; c <= range.e.c; c++) {
            const cell = ws[XLSX.utils.encode_cell({ r, c })];
            if (!cell || cell.v == null || cell.v === '') continue;
            const text = clean(cell.w != null ? cell.w : cell.v);
            if (!text) continue;
            (row || (row = []))[c] = { v: cell.v, t: text };
            if (c > maxCol) maxCol = c;
          }
          grid[r] = row;
        }
      }
      const images = zip && sheetPaths[name] ? await readSheetImages(zip, sheetPaths[name], readText) : [];
      sheets.push({ name, grid, maxCol, images });
    }

    const cache = {};
    const getImage = async (path) => {
      if (!zip || !zip.file(path)) return null;
      if (!cache[path]) cache[path] = zip.file(path).async('uint8array');
      return cache[path];
    };
    return { sheets, getImage };
  }

  function decodeXml(s) { return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'"); }

  async function readSheetImages(zip, sheetPath, readText) {
    const sheetRels = relsMap(await readText(relsPathFor(sheetPath)));
    const sheetXml = (await readText(sheetPath)) || '';
    const images = [];
    for (const m of sheetXml.matchAll(new RegExp(`<${tag('drawing')}\\b[^>]*>`, 'g'))) {
      const rid = attr(m[0], 'id');
      const drawingPath = resolvePath(sheetPath, sheetRels[rid]);
      const dXml = drawingPath && (await readText(drawingPath));
      if (!dXml) continue;
      const dRels = relsMap(await readText(relsPathFor(drawingPath)));
      // кожен якір: twoCellAnchor / oneCellAnchor
      const chunks = dXml.split(new RegExp(`<${tag('(?:twoCellAnchor|oneCellAnchor)')}\\b`)).slice(1);
      for (const ch of chunks) {
        const from = ch.match(new RegExp(`<${tag('from')}>([\\s\\S]*?)</${tag('from')}>`));
        if (!from) continue;
        const num = (n) => { const x = from[1].match(new RegExp(`<${tag(n)}>\\s*(-?\\d+)\\s*<`)); return x ? +x[1] : 0; };
        const to = ch.match(new RegExp(`<${tag('to')}>([\\s\\S]*?)</${tag('to')}>`));
        const toRow = to ? +((to[1].match(new RegExp(`<${tag('row')}>\\s*(\\d+)`)) || [0, num('row')])[1]) : num('row');
        const blip = ch.match(new RegExp(`<${tag('blip')}\\b[^>]*>`));
        if (!blip) continue;
        const target = resolvePath(drawingPath, dRels[attr(blip[0], 'embed')]);
        if (!target) continue;
        const ext = (target.split('.').pop() || '').toLowerCase();
        images.push({ row: num('row'), col: num('col'), toRow, path: target, mime: MIME[ext] || 'application/octet-stream', ext });
      }
    }
    return images.filter((i) => !/emf|wmf/.test(i.ext));
  }

  // ---------- зразок для AI ----------
  function buildSample(book, opts = {}) {
    const maxRows = opts.maxRows || 45; const maxLen = opts.maxLen || 70;
    return {
      sheets: book.sheets.filter((s) => s.grid.some(Boolean)).slice(0, 6).map((s) => {
        const rows = [];
        for (let r = 0; r < s.grid.length && rows.length < maxRows; r++) {
          const row = s.grid[r]; if (!row) continue;
          const cells = {};
          row.forEach((cell, c) => { if (cell) cells[colLetter(c)] = cell.t.length > maxLen ? cell.t.slice(0, maxLen) + '…' : cell.t; });
          rows.push({ r: r + 1, cells });
        }
        const imgCols = {};
        s.images.forEach((i) => { const k = colLetter(i.col); imgCols[k] = (imgCols[k] || 0) + 1; });
        return { sheet: s.name, totalRows: s.grid.length, imageColumns: imgCols, rows };
      }),
    };
  }

  // ---------- евристика (без AI) ----------
  const HDR = {
    name: /найменуван|номенклатур|назва|товар|продукц|асортимент/i,
    price: /ціна|прайс|price|вартість|vip|опт/i,
    oldPrice: /стара ціна|old/i,
    sku: /артикул|^код$|код товару|sku/i,
    barcode: /штрих|barcode|ean/i,
    pack: /ящ|упаков|пакуван|кільк|в ящику|шт\/|кратн/i,
    weight: /вага|об['’]?єм|грам|маса/i,
    stock: /залишок|наявн|склад/i,
    status: /статус/i,
    expiry: /придат|термін|срок/i,
    brand: /марка|бренд|виробник|тм\b/i,
    unit: /од\.?\s*вим|одиниц/i,
  };

  function heuristicMapping(book) {
    const out = [];
    for (const s of book.sheets) {
      const rowsIdx = []; s.grid.forEach((r, i) => { if (r) rowsIdx.push(i); });
      if (rowsIdx.length < 3) continue;
      // рядок заголовків
      let headerRow = -1, best = 0;
      for (const r of rowsIdx.slice(0, 40)) {
        const row = s.grid[r]; let score = 0;
        row.forEach((cell) => { if (cell && cell.t.length < 60) for (const k in HDR) if (HDR[k].test(cell.t)) { score++; break; } });
        if (score > best) { best = score; headerRow = r; }
      }
      const headerText = (c) => [headerRow, headerRow + 1].map((r) => (s.grid[r] && s.grid[r][c] ? s.grid[r][c].t : '')).join(' ');
      const data = rowsIdx.filter((r) => r > headerRow).slice(0, 400);
      const cols = [];
      for (let c = 0; c <= s.maxCol; c++) {
        let filled = 0, num = 0, dec = 0, len = 0, letters = 0, bar = 0, unitLike = 0, seq = 0, prev = null;
        for (const r of data) {
          const cell = s.grid[r] && s.grid[r][c]; if (!cell) continue;
          filled++; len += cell.t.length;
          const n = parseNumber(cell.v);
          if (n != null) { num++; if (Math.round(n) !== n) dec++; if (prev != null && n === prev + 1) seq++; prev = n; }
          if (/[a-zа-яіїєґ]{3,}/i.test(cell.t)) letters++;
          if (/^\d{8,14}(\s+\d{8,14})*$/.test(cell.t.replace(/\n/g, ' '))) bar++;
          if (/^(шт|кг|г|л|уп|ящ|пач|бан|пл)\.?$/i.test(cell.t)) unitLike++;
        }
        cols.push({ c, filled, num, dec, avgLen: filled ? len / filled : 0, letters, bar, unitLike, seq, h: headerText(c) });
      }
      const used = new Set();
      const pick = (fn) => { const c = cols.filter((x) => !used.has(x.c) && x.filled).sort((a, b) => fn(b) - fn(a))[0]; if (c && fn(c) > 0) { used.add(c.c); return colLetter(c.c); } return null; };
      const m = {};
      m.barcode = pick((x) => (x.bar / x.filled > 0.5 ? x.bar + (HDR.barcode.test(x.h) ? 50 : 0) : 0));
      m.name = pick((x) => (x.letters / x.filled > 0.6 ? x.letters * x.avgLen + (HDR.name.test(x.h) ? 1e5 : 0) : 0));
      m.unit = pick((x) => (x.unitLike / x.filled > 0.6 ? x.unitLike : 0));
      m.price = pick((x) => {
        if (x.num / x.filled < 0.5 || x.seq / x.filled > 0.5 || x.bar) return 0;
        let sc = x.num + x.dec * 2;
        if (HDR.price.test(x.h)) sc += 1000;
        if (/грн|гривн/i.test(x.h)) sc += 500;
        if (/євро|eur|€|usd|\$/i.test(x.h)) sc -= 300;
        if (HDR.pack.test(x.h) || HDR.stock.test(x.h) || HDR.weight.test(x.h)) sc -= 800;
        return sc;
      });
      for (const k of ['oldPrice', 'sku', 'pack', 'weight', 'stock', 'status', 'expiry', 'brand']) {
        m[k] = pick((x) => (HDR[k].test(x.h) ? x.filled : 0));
      }
      const cur = cols.find((x) => colLetter(x.c) === m.price);
      out.push({
        sheet: s.name,
        headerRow: headerRow + 1,
        firstDataRow: headerRow + 2,
        currency: cur && /євро|eur|€/i.test(cur.h) ? 'EUR' : 'UAH',
        priceUnit: 'шт',
        columns: m,
        source: 'heuristic',
      });
    }
    // лишаємо аркуші, де знайшли назву
    return { sheets: out.filter((x) => x.columns.name), source: 'heuristic' };
  }

  // ---------- побудова карток ----------
  function cleanCategory(t) {
    return clean(t)
      .replace(/·\s*\d+\s*поз\.?/i, '')
      .replace(/^\d{1,3}[\s.)]+/, '')
      .replace(/\s{2,}/g, ' ')
      .replace(/[·:\-–\s]+$/, '')
      .trim();
  }

  function badgesFrom(text) {
    const b = []; const t = (text || '').toLowerCase();
    if (/акці|знижк|sale|розпрод/.test(t)) b.push({ k: 'sale', t: 'Акція' });
    if (/новинк|нов\.|\bnew\b/.test(t)) b.push({ k: 'new', t: 'Новинка' });
    if (/(^|[^а-яі])(топ|хіт)([^а-яі]|$)/.test(t)) b.push({ k: 'top', t: 'Хіт продажу' });
    if (/очікуєт|в дорозі|під замовл/.test(t)) b.push({ k: 'wait', t: 'Очікується' });
    if (/відсутн|немає в наявн|нема в наявн/.test(t)) b.push({ k: 'out', t: 'Немає в наявності' });
    const gift = (text || '').match(/подарун[^\n]*/i); if (gift) b.push({ k: 'gift', t: '🎁 ' + clean(gift[0]).replace(/^подарунок:?\s*/i, 'Подарунок: ') });
    return b;
  }

  // штук в ящику: з колонки пакування або з назви («42шт/ящ», «24 шт/ящ», «12 шт. в ящ»)
  const PER_BOX_RE = /(\d{1,4})\s*шт\.?\s*(?:\/|в|у)\s*(?:ящ|кор|уп)/gi;
  function perBoxFrom(name, packCell) {
    if (packCell) {
      const n = parseNumber(packCell.v);
      if (n != null && n > 0 && n < 10000 && Math.round(n) === n) return n;
      const m = [...packCell.t.matchAll(PER_BOX_RE)][0] || packCell.t.match(/^(\d{1,4})\b/);
      if (m) return +m[1];
    }
    const all = [...String(name || '').matchAll(PER_BOX_RE)];
    return all.length ? +all[all.length - 1][1] : null;
  }

  function applyMapping(book, mapping) {
    const products = []; const catOrder = [];
    for (const sm of mapping.sheets || []) {
      const s = book.sheets.find((x) => x.name === sm.sheet) || (mapping.sheets.length === 1 ? book.sheets[0] : null);
      if (!s) continue;
      const C = {}; FIELDS.forEach((f) => { C[f] = colIndex(sm.columns && sm.columns[f]); });
      if (C.name < 0) continue;
      // від рядка після заголовка: між ним і першим товаром бувають рядки-категорії
      const start = sm.headerRow > 0 ? Math.min(sm.headerRow, Math.max(0, (sm.firstDataRow || 1) - 1)) : Math.max(0, (sm.firstDataRow || 1) - 1);
      const get = (row, f) => (C[f] >= 0 && row[C[f]] ? row[C[f]] : null);
      const keyCols = ['price', 'sku', 'barcode'].map((f) => C[f]).filter((c) => c >= 0);
      let category = sm.defaultCategory || '';
      let pending = '';
      const sheetProducts = [];
      for (let r = start; r < s.grid.length; r++) {
        const row = s.grid[r]; if (!row) continue;
        const nameCell = get(row, 'name');
        const hasKey = keyCols.some((c) => row[c] && row[c].v !== 0 && row[c].t !== '0');
        const filled = row.filter((x) => x && x.v !== 0 && x.t !== '0');
        const pc = get(row, 'price');
        const noPrice = !pc || parseNumber(pc.v) == null || parseNumber(pc.v) === 0;
        if (!hasKey || (noPrice && !nameCell && filled.length <= 2)) {
          // рядок-категорія: 1–2 текстові клітинки
          // окремий рядок-стікер («АКЦІЯ», «НОВИНКА», «ТОП») — переходить на наступний товар
          if (filled.length === 1 && filled[0].t.length < 25 && /^(акці|новинк|топ|хіт|new|sale|розпрод)/i.test(filled[0].t)) { pending = filled[0].t; continue; }
          if (filled.length && filled.length <= 2) {
            const t = cleanCategory(filled.map((x) => x.t).sort((a, b) => b.length - a.length)[0]);
            if (t && t.length < 90 && /[a-zа-яіїєґ]/i.test(t) && !/^прайс|^тел|^email|^сайт/i.test(t)) { category = t; if (!catOrder.includes(t)) catOrder.push(t); continue; }
          }
          if (!nameCell) continue;
        }
        if (!nameCell || !/[a-zа-яіїєґ]/i.test(nameCell.t)) continue;
        if (/^(номенклатура|найменування|назва|товар)(?![а-яіїєґa-z])/i.test(nameCell.t) && !(get(row, 'price') && parseNumber(get(row, 'price').v) != null)) continue;
        if (r === (sm.headerRow || 0) - 1) continue;
        const priceCell = get(row, 'price');
        const price = priceCell ? parseNumber(priceCell.v) : null;
        const oldCell = get(row, 'oldPrice');
        const statusText = [get(row, 'status'), get(row, 'stock')].filter(Boolean).map((x) => x.t).join('\n');
        const catCol = get(row, 'category');
        const cat = (catCol && cleanCategory(catCol.t)) || category || 'Без категорії';
        if (!catOrder.includes(cat)) catOrder.push(cat);
        const val = (f) => { const x = get(row, f); return x ? x.t : ''; };
        const packCell = get(row, 'pack');
        const oldP = oldCell ? parseNumber(oldCell.v) : null;
        sheetProducts.push({
          perBox: perBoxFrom(nameCell.t, packCell),
          id: `${s.name}!${r + 1}`,
          row: r + 1, sheet: s.name,
          name: nameCell.t.replace(/\n+/g, ' '),
          price, priceText: price == null ? (priceCell ? priceCell.t : '') : '',
          oldPrice: oldP != null && price != null && oldP > price ? oldP : null,
          currency: sm.currency || 'UAH', unit: val('unit') || sm.priceUnit || 'шт',
          sku: val('sku'), barcode: val('barcode').split(/\s+/)[0] || '', pack: val('pack'), weight: val('weight'),
          stock: val('stock'), status: val('status'), expiry: val('expiry'), brand: val('brand'),
          badges: badgesFrom(statusText + ' ' + pending + (oldP != null && price != null && oldP > price ? ' акція' : '')),
          category: cat, image: null,
        });
        pending = '';
      }
      // фото: якір належить товару з найбільшим рядком ≤ from.row (до наступного товару)
      const rows = sheetProducts.map((p) => p.row - 1);
      const imgs = s.images.slice().sort((a, b) => a.row - b.row || a.col - b.col);
      for (const img of imgs) {
        let lo = 0, hi = rows.length - 1, idx = -1;
        while (lo <= hi) { const mid = (lo + hi) >> 1; if (rows[mid] <= img.row) { idx = mid; lo = mid + 1; } else hi = mid - 1; }
        // якщо фото починається трохи вище рядка (зсув), пробуємо наступний товар у межах to.row
        if ((idx < 0 || sheetProducts[idx].image) && idx + 1 < rows.length && rows[idx + 1] <= img.toRow) idx = idx + 1;
        if (idx < 0 || sheetProducts[idx].image) continue;
        if (img.row - rows[idx] > 6) continue; // надто далеко — не наше фото
        sheetProducts[idx].image = { path: img.path, mime: img.mime };
      }
      products.push(...sheetProducts);
    }
    return { products, categories: catOrder.filter((c) => products.some((p) => p.category === c)) };
  }

  return { parseWorkbook, buildSample, heuristicMapping, applyMapping, colLetter, colIndex, parseNumber, FIELDS };
});
