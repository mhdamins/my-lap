// Turns an export of the inventory page's database into a one-time SQL import.
// Usage: node scripts/build-import.js products.jsonl sales.jsonl salePrices.jsonl > data/import.sql
// Reads files only. The SQL uses plain INSERTs, so running it twice fails instead of
// overwriting live stock.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const parse = (path) =>
  readFileSync(path, 'utf8').split('\n').filter((l) => l.trim().startsWith('{')).map((l) => JSON.parse(l).data);
const q = (v) => (v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replaceAll("'", "''")}'`);
const int = (v, where) => {
  const n = Number(v || 0);
  if (!Number.isInteger(n)) throw new Error(`Not a whole number: ${where}`);
  return n;
};

export function buildRows(products, sales, salePrices) {
  const sold = new Map();
  for (const day of sales) for (const i of day.items ?? []) {
    const k = `${i.model}|${i.color}|${i.size}`;
    sold.set(k, (sold.get(k) ?? 0) + int(i.qty, k));
  }
  const discounts = new Map(salePrices.map((s) => [s.model, Number(s.salePrice)]));
  const rows = [];
  for (const p of products) {
    const price = Number(p.price) > 0 ? Number(p.price) : null;
    const d = discounts.get(p.model);
    // Same rule as the inventory page: a discount counts only when below the price.
    const salePrice = price && d > 0 && d < price ? d : null;
    for (const c of p.colors) for (const size of p.sizes) {
      const k = `${c.code}|${size}`;
      const sku = p.skus?.[k];
      if (!sku) throw new Error(`Missing SKU: ${p.model} ${k}`);
      const quantity = int(p.qty?.[k], sku) - (sold.get(`${p.model}|${k}`) ?? 0);
      if (quantity < 0) throw new Error(`Negative stock: ${sku}`);
      rows.push([sku, p.model, p.name ?? '', p.cat ?? '', c.code, c.name, String(size), price, salePrice, quantity]);
    }
  }
  if (new Set(rows.map((r) => r[0])).size !== rows.length) throw new Error('Duplicate SKU');
  return rows;
}

export const toSql = (rows) =>
  rows.map((r) => `INSERT INTO variants (sku, model, name, category, color_code, color, size, price, sale_price, quantity) VALUES (${r.map(q).join(', ')});`).join('\n') + '\n';

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 5) throw new Error('Expected three files: products sales salePrices');
  const rows = buildRows(...process.argv.slice(2).map(parse));
  process.stdout.write(toSql(rows));
  console.error(`${rows.length} SKUs, ${rows.reduce((a, r) => a + r[9], 0)} pieces`);
}
