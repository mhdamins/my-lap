// Compares a fresh export of the old page with what the API serves, SKU by SKU.
// Usage: API_TOKEN=... node scripts/compare.js https://host products.jsonl sales.jsonl salePrices.jsonl colorPhotos.jsonl
import { parse, readInventory } from './build-import.js';

const [base, ...files] = process.argv.slice(2);
const { models, variants } = readInventory(...files.map(parse));
const byModel = new Map(models.map((m) => [m.model, m]));
const expected = new Map(variants.map((v) => {
  const m = byModel.get(v.model);
  return [v.sku, JSON.stringify([v.model, m.name, m.category, v.code, v.color, v.size, m.price, m.sale_price, v.quantity])];
}));
let cursor = '', served = 0, pieces = 0;
const problems = [];
do {
  const r = await fetch(`${base}/v1/products?limit=1000&cursor=${encodeURIComponent(cursor)}`, { headers: { Authorization: `Bearer ${process.env.API_TOKEN}` } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const page = await r.json();
  for (const i of page.items) {
    served++; pieces += i.quantity;
    const got = JSON.stringify([i.model, i.name, i.category, i.colorCode, i.color, i.size, i.price, i.salePrice, i.quantity]);
    if (expected.get(i.sku) !== got) problems.push(`${i.sku}: old ${expected.get(i.sku) ?? 'missing'} new ${got}`);
    expected.delete(i.sku);
  }
  cursor = page.nextCursor;
} while (cursor);
for (const sku of expected.keys()) problems.push(`${sku}: missing from the API`);
console.log(`${served} SKUs, ${pieces} pieces, ${problems.length} differences`);
problems.slice(0, 50).forEach((p) => console.log(p));
process.exitCode = problems.length ? 1 : 0;
