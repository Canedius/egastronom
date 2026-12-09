// Тест n8n AI-схеми: node tools/test-ai.js <webhook> <файли.xlsx...>
const fs = require('fs'), XLSX = require('xlsx'), JSZip = require('jszip'), P = require('../assets/parser.js');
(async () => {
  const [hook, ...files] = process.argv.slice(2);
  await Promise.all(files.map(async (f) => {
    const name = f.split(/[\\/]/).pop();
    const book = await P.parseWorkbook(new Uint8Array(fs.readFileSync(f)), { XLSX, JSZip });
    const t = Date.now();
    const r = await fetch(hook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fileName: name, sample: P.buildSample(book) }) });
    const txt = await r.text(); let m; try { m = JSON.parse(txt); } catch { m = null; }
    let out = `\n=== ${name}  HTTP ${r.status} ${((Date.now() - t) / 1000).toFixed(1)}s`;
    if (!m || !m.sheets) { console.log(out + '\n' + txt.slice(0, 400)); return; }
    const { products, categories } = P.applyMapping(book, m);
    out += `\n note: ${m.note}\n schema: ${JSON.stringify(m.sheets.map((s) => ({ sh: s.sheet, h: s.headerRow, d: s.firstDataRow, cur: s.currency, ...Object.fromEntries(Object.entries(s.columns).filter(([, v]) => v)) })))}`;
    out += `\n products ${products.length}, з ціною ${products.filter((p) => p.price != null).length}, з фото ${products.filter((p) => p.image).length}, шт/ящ ${products.filter((p) => p.perBox).length}, категорій ${categories.length}`;
    const p = products[Math.min(3, products.length - 1)];
    if (p) out += `\n приклад: ${p.name.slice(0, 55)} | ${p.price} ${p.currency} | ${p.perBox} шт/ящ | арт ${p.sku} | ${p.barcode} | ${p.category}`;
    console.log(out);
  }));
})();
