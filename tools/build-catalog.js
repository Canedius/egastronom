// Збирає статичний каталог для сторінки: node tools/build-catalog.js <файл.xlsx> [mapping.json]
// Результат: data/catalog.json + data/img/<файл>/*.{png,jpg}
// Без mapping.json використовує локальну евристику (той самий parser.js, що й у браузері).
const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const JSZip = require('jszip');
const P = require('../assets/parser.js');
const G = require('../assets/groups.js');

(async () => {
  const file = process.argv[2];
  if (!file) { console.error('Вкажіть xlsx'); process.exit(1); }
  const book = await P.parseWorkbook(new Uint8Array(fs.readFileSync(file)), { XLSX, JSZip });
  const mapping = process.argv[3] ? JSON.parse(fs.readFileSync(process.argv[3], 'utf8')) : P.heuristicMapping(book);
  const { products, categories } = P.applyMapping(book, mapping);
  const groupMap = process.argv[4] ? JSON.parse(fs.readFileSync(process.argv[4], 'utf8')) : null; // {категорія: група} від AI
  for (const p of products) Object.assign(p, G.classify(p.name, p.category, groupMap));

  const root = path.join(__dirname, '..', 'data');
  const slug = path.basename(file).normalize('NFC').replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}]+/gu, '_').toLowerCase();
  const imgDir = path.join(root, 'img', slug);
  fs.rmSync(imgDir, { recursive: true, force: true });
  fs.mkdirSync(imgDir, { recursive: true });
  for (const p of products) {
    if (!p.image) continue;
    const name = path.basename(p.image.path);
    const out = path.join(imgDir, name);
    if (!fs.existsSync(out)) fs.writeFileSync(out, await book.getImage(p.image.path));
    p.image = { url: `data/img/${slug}/${name}` };
  }

  const catPath = path.join(root, 'catalog.json');
  const cat = fs.existsSync(catPath) ? JSON.parse(fs.readFileSync(catPath, 'utf8')) : { sources: [] };
  const id = 'demo_' + slug;
  cat.sources = cat.sources.filter((s) => s.id !== id).concat({ id, fileName: path.basename(file), builtAt: new Date().toISOString(), products, categories });
  fs.writeFileSync(catPath, JSON.stringify(cat));
  console.log(`${products.length} товарів, ${products.filter((p) => p.image).length} з фото, ${categories.length} категорій → ${catPath}`);
})();
