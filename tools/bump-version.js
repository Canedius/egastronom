// Ставить ?v=<час> на локальні css/js в index.html, щоб браузери клієнтів не тримали стару версію з кешу.
// Запускати перед кожним push: node tools/bump-version.js
const fs = require('fs'), path = require('path');
const f = path.join(__dirname, '..', 'index.html');
const v = new Date().toISOString().replace(/\D/g, '').slice(0, 12);
const s = fs.readFileSync(f, 'utf8').replace(/((?:src|href)="assets\/[^"?]+\.(?:js|css|svg|png|ico))(?:\?v=\w+)?"/g, `$1?v=${v}"`);
fs.writeFileSync(f, s);
console.log('version', v);
