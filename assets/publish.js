/* Публікація прайсу на сайт: браузер адміна → GitHub API (Canedius/egastronom) одним комітом.
   data/catalog.json — каталог усіх постачальників, data/img/<id>/<sha>.<ext> — фото.
   Повторний прайс того ж постачальника (більшість товарів збігається за штрихкодом/артикулом/назвою)
   ЗАМІНЮЄ його старий прайс, а не додає дублі. Незмінені фото повторно не вантажаться. */
(function (root) {
  'use strict';
  const REPO = 'Canedius/egastronom', BRANCH = 'main';

  async function gh(token, path, opt = {}) {
    const r = await fetch(`https://api.github.com/repos/${REPO}${path}`, {
      method: opt.method || 'GET',
      headers: Object.assign({ Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' }, opt.body ? { 'Content-Type': 'application/json' } : {}),
      body: opt.body ? JSON.stringify(opt.body) : undefined,
    });
    if (!r.ok) {
      const t = await r.text();
      if (r.status === 401) throw new Error('токен GitHub недійсний або прострочений');
      if (r.status === 403 || r.status === 404) throw new Error('токен не має права запису в ' + REPO);
      throw new Error(`GitHub ${r.status}: ${t.slice(0, 120)}`);
    }
    return r.json();
  }

  const toB64 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); };
  const fromB64Utf8 = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, '')), (c) => c.charCodeAt(0)));
  async function gitSha(bytes) { // sha1 git-блоба: збігається з тим, що вже лежить у репо → не вантажимо вдруге
    const head = new TextEncoder().encode(`blob ${bytes.length}\0`);
    const all = new Uint8Array(head.length + bytes.length); all.set(head); all.set(bytes, head.length);
    return [...new Uint8Array(await crypto.subtle.digest('SHA-1', all))].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-zа-яіїєґ0-9]+/gi, ' ').trim();
  const keyOf = (p) => (p.barcode && /^\d{8,14}$/.test(p.barcode) ? 'b' + p.barcode : p.sku ? 's' + norm(p.sku) : 'n' + norm(p.name));
  const slug = (f) => f.normalize('NFC').replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}]+/gu, '_').toLowerCase().slice(0, 50);

  // той самий постачальник = ≥40% товарів збігаються з уже опублікованим прайсом
  function matchSource(catalog, products) {
    const keys = new Set(products.map(keyOf)); let best = null;
    for (const s of catalog.sources) {
      const old = new Set(s.products.map(keyOf)); let hit = 0;
      keys.forEach((k) => { if (old.has(k)) hit++; });
      const score = hit / Math.max(1, Math.min(keys.size, old.size));
      if (score >= 0.4 && (!best || score > best.score)) best = { s, score, hit };
    }
    return best;
  }

  async function pool(items, n, fn) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } })); }

  async function base(token) {
    const ref = await gh(token, `/git/ref/heads/${BRANCH}`);
    const commit = await gh(token, `/git/commits/${ref.object.sha}`);
    const tree = await gh(token, `/git/trees/${commit.tree.sha}?recursive=1`);
    const paths = new Map(tree.tree.filter((t) => t.type === 'blob').map((t) => [t.path, t.sha]));
    const catSha = paths.get('data/catalog.json');
    const catalog = catSha ? JSON.parse(fromB64Utf8((await gh(token, `/git/blobs/${catSha}`)).content)) : { sources: [] };
    return { head: ref.object.sha, treeSha: commit.tree.sha, paths, catalog };
  }
  async function commit(token, b, entries, message) {
    const tree = await gh(token, '/git/trees', { method: 'POST', body: { base_tree: b.treeSha, tree: entries } });
    const c = await gh(token, '/git/commits', { method: 'POST', body: { message, tree: tree.sha, parents: [b.head] } });
    await gh(token, `/git/refs/heads/${BRANCH}`, { method: 'PATCH', body: { sha: c.sha } });
    return c.sha;
  }

  /* src: { fileName, products, categories }, getImage(p) → Uint8Array|null; log(text) — прогрес */
  async function publishSource(token, src, getImage, log = () => {}) {
    log('читаю каталог на сайті');
    const b = await base(token);
    const m = matchSource(b.catalog, src.products);
    const id = m ? m.s.id : 'src_' + slug(src.fileName);
    const dir = `data/img/${id}/`;

    // дублі всередині файлу: лишаємо перший рядок
    const seen = new Set(); const products = [];
    for (const p of src.products) { const k = keyOf(p); if (seen.has(k)) continue; seen.add(k); products.push(p); }

    const entries = []; const keep = new Set(); let uploaded = 0, reused = 0, done = 0;
    const withImg = products.filter((p) => p.image);
    await pool(withImg, 6, async (p) => {
      const bytes = await getImage(p);
      if (!bytes) { p._url = null; return; }
      const sha = await gitSha(bytes);
      const ext = (p.image.mime || '').includes('png') ? 'png' : (p.image.mime || '').includes('gif') ? 'gif' : 'jpg';
      const path = dir + sha.slice(0, 16) + '.' + ext;
      p._url = path;
      if (!keep.has(path)) {
        keep.add(path);
        if (b.paths.get(path) === sha) reused++;
        else { const blob = await gh(token, '/git/blobs', { method: 'POST', body: { content: toB64(bytes), encoding: 'base64' } }); entries.push({ path, mode: '100644', type: 'blob', sha: blob.sha }); uploaded++; }
      }
      if (++done % 50 === 0) log(`фото ${done}/${withImg.length}`);
    });
    if (m) for (const op of m.s.products) { const u = op.image && op.image.url; if (u && b.paths.has(u) && !keep.has(u)) { keep.add(u); entries.push({ path: u, mode: '100644', type: 'blob', sha: null }); } } // фото старої версії прайсу (могли лежати в іншій папці)
    for (const path of b.paths.keys()) if (path.startsWith(dir) && !keep.has(path)) entries.push({ path, mode: '100644', type: 'blob', sha: null }); // старі фото цього постачальника

    const clean = products.map((p) => {
      const o = {}; for (const k of Object.keys(p)) if (!k.startsWith('_') && k !== 'image') o[k] = p[k];
      if (p._url) o.image = { url: p._url };
      return o;
    });
    const entry = { id, fileName: src.fileName, builtAt: new Date().toISOString(), products: clean, categories: src.categories };
    b.catalog.sources = b.catalog.sources.filter((s) => s.id !== id).concat(entry);
    entries.push({ path: 'data/catalog.json', mode: '100644', type: 'blob', content: JSON.stringify(b.catalog) });

    log('зберігаю на сайт');
    await commit(token, b, entries, `${m ? 'Оновлено' : 'Додано'} прайс: ${src.fileName} (${clean.length} товарів)`);
    return { id, replaced: m ? m.s.fileName : null, matched: m ? m.hit : 0, count: clean.length, uploaded, reused, entry };
  }

  async function unpublishSource(token, id) {
    const b = await base(token);
    const s = b.catalog.sources.find((x) => x.id === id); if (!s) return;
    b.catalog.sources = b.catalog.sources.filter((x) => x.id !== id);
    const entries = [...b.paths.keys()].filter((p) => p.startsWith(`data/img/${id}/`)).map((path) => ({ path, mode: '100644', type: 'blob', sha: null }));
    entries.push({ path: 'data/catalog.json', mode: '100644', type: 'blob', content: JSON.stringify(b.catalog) });
    await commit(token, b, entries, `Прибрано прайс: ${s.fileName}`);
  }

  // обнулити каталог: прибирає прайси всіх постачальників і їхні фото одним комітом (відновити можна з історії git)
  async function clearAll(token) {
    const b = await base(token);
    const count = b.catalog.sources.reduce((a, s) => a + s.products.length, 0);
    const entries = [...b.paths.keys()].filter((p) => p.startsWith('data/img/')).map((path) => ({ path, mode: '100644', type: 'blob', sha: null }));
    entries.push({ path: 'data/catalog.json', mode: '100644', type: 'blob', content: JSON.stringify(Object.assign({}, b.catalog, { sources: [] })) });
    await commit(token, b, entries, `Обнулено каталог: прибрано ${count} товарів`);
    return { count };
  }

  root.Publisher = { publishSource, unpublishSource, clearAll, keyOf };
})(typeof self !== 'undefined' ? self : this);
