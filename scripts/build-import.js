// Turns an export of the old inventory page's database into SQL that loads this service.
// Usage: node scripts/build-import.js products.jsonl sales.jsonl salePrices.jsonl colorPhotos.jsonl > data/import.sql
// It only reads the export. The SQL replaces an earlier import, and the database refuses it
// once any real sale, return or edit has been recorded here.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const parse = (path) =>
  readFileSync(path, 'utf8').split('\n').filter((l) => l.trim().startsWith('{')).map((l) => ({ id: JSON.parse(l).id, ...JSON.parse(l).data }));

const q = (v) => {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return String(v);
  return `'${(typeof v === 'object' ? JSON.stringify(v) : String(v)).replaceAll("'", "''")}'`;
};
const row = (table, o) => `INSERT INTO ${table} (${Object.keys(o).join(', ')}) VALUES (${Object.values(o).map(q).join(', ')});`;
const int = (v, where) => {
  const n = Number(v || 0);
  if (!Number.isInteger(n) || n < 0) throw new Error(`Not a whole number: ${where}`);
  return n;
};

export function readInventory(products, sales, salePrices, colorPhotos) {
  const discounts = new Map(salePrices.map((s) => [s.model, Number(s.salePrice)]));
  const models = [], variants = new Map(), sold = [];
  for (const p of products) {
    const price = Number(p.price) > 0 ? Number(p.price) : null;
    const d = discounts.get(p.model);
    models.push({
      model: p.model, name: p.name ?? '', category: p.cat ?? '', fabric: p.fabric ?? '', price,
      // Same rule as the old page: a discount counts only when below the price.
      sale_price: price && d > 0 && d < price ? d : null,
      notes: p.notes ?? '', photos: p.photos ?? {}, colors: p.colors, sizes: p.sizes.map(String), size_set: p.sizeSet || 'custom',
      created_by: p.by ?? '', created_at: p.createdAt, created_day: p.createdDay,
      updated_by: p.updatedBy ?? p.by ?? '', updated_at: p.updatedAt ?? p.createdAt,
    });
    for (const c of p.colors) for (const size of p.sizes.map(String)) {
      const sku = p.skus?.[`${c.code}|${size}`];
      if (sku !== `${p.model}-${c.code}-${size}`) throw new Error(`Unexpected SKU: ${p.model} ${c.code} ${size} ${sku}`);
      if (variants.has(sku)) throw new Error(`Duplicate SKU: ${sku}`);
      const received = int(p.qty?.[`${c.code}|${size}`], sku);
      variants.set(sku, { sku, model: p.model, code: c.code, color: c.name, size, received, quantity: received, by: p.by ?? '', at: p.createdAt });
    }
  }
  for (const day of sales) (day.items ?? []).forEach((i, n) => {
    const sku = `${i.model}-${i.color}-${i.size}`, v = variants.get(sku), quantity = int(i.qty, sku);
    if (!v) throw new Error(`Sale of an unknown SKU: ${sku}`);
    if (!quantity) return;
    v.quantity -= quantity;
    if (v.quantity < 0) throw new Error(`Sold more than received: ${sku}`);
    sold.push({ id: `old:${day.id}:${i.id ?? n}`, channel: 'import', sku, quantity, day: day.date, unit_price: i.unitPrice ?? null, list_price: i.listPrice ?? null, actor: i.by ?? '', at: i.at ?? day.date });
  });
  sold.sort((a, b) => a.at.localeCompare(b.at));
  return { models, variants: [...variants.values()], sales: sold, colorPhotos };
}

export function toSql({ models, variants, sales, colorPhotos }) {
  return [
    // Fails, and so stops the whole import, if the inventory is already live.
    'UPDATE meta SET epoch = epoch + 1, rev = rev + 1;',
    ...['stock_movements', 'sale_returns', 'sales', 'stock_adjustments', 'color_photos', 'variants', 'models'].map((t) => `DELETE FROM ${t};`),
    ...models.map((m) => row('models', m)),
    ...variants.map((v) => row('variants', { sku: v.sku, model: v.model, color_code: v.code, color: v.color, size: v.size })),
    ...variants.filter((v) => v.received).map((v) => row('stock_adjustments', { id: `opening:${v.sku}`, sku: v.sku, kind: 'opening', delta: v.received, actor: v.by, at: v.at })),
    ...sales.map((s) => row('sales', s)),
    ...colorPhotos.map(({ id, ...r }) => row('color_photos', { model: r.model, code: r.code, data: r })),
    'UPDATE meta SET rev = rev + 1;',
    'UPDATE models SET rev = (SELECT rev FROM meta);',
    'UPDATE color_photos SET rev = (SELECT rev FROM meta);',
  ].join('\n') + '\n';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 6) throw new Error('Expected four files: products sales salePrices colorPhotos');
  const inv = readInventory(...process.argv.slice(2).map(parse));
  process.stdout.write(toSql(inv));
  const sum = (k) => inv.variants.reduce((a, v) => a + v[k], 0);
  console.error(`${inv.models.length} models, ${inv.variants.length} SKUs, ${sum('received')} received, ${sum('quantity')} left, ${inv.sales.length} sales, ${inv.colorPhotos.length} colour photos`);
}
