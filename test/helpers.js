// Starts the real Worker on throwaway local storage with made-up products.
import { readFileSync, readdirSync } from 'node:fs';
import { buildSync } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_splitSqlQuery as split } from 'wrangler';
import { readInventory, toSql } from '../scripts/build-import.js';

export const TOKEN = 'sale-token-that-is-long-enough-00000000';
export const READ_TOKEN = 'read-token-that-is-long-enough-00000000';
export const ADMIN_CODE = 'admin-code-long-enough-for-tests';
export const ORIGIN = 'https://api.test';
const root = new URL('../', import.meta.url).pathname;
const script = buildSync({ entryPoints: [root + 'src/index.js'], bundle: true, format: 'esm', write: false, external: ['cloudflare:workers'], loader: { '.html': 'text' } }).outputFiles[0].text;

export const OLD = [
  [{ model: 'DN-0001', name: "O'Test", cat: 'c', fabric: 'f', price: 20, notes: '', photos: {}, by: 'رنا', createdAt: '2026-12-21T10:00:00Z', createdDay: '2026-12-21',
     colors: [{ code: 'BLK', name: 'أسود' }], sizes: ['1', '2'], qty: { 'BLK|1': 6, 'BLK|2': 1 }, skus: { 'BLK|1': 'DN-0001-BLK-1', 'BLK|2': 'DN-0001-BLK-2' } }],
  [{ id: 'd1', date: '2026-12-22', items: [{ id: 'a', model: 'DN-0001', color: 'BLK', size: '1', qty: 1, by: 'رنا', at: '2026-12-22T10:00:00Z' }] }],
  [{ model: 'DN-0001', salePrice: 15 }],
  [{ id: 'x', model: 'DN-0001', code: 'BLK', photo: 'a'.repeat(32), confirmed: true, confirmedName: 'أسود', prev: [] }],
];

export async function start(bindings = {}) {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script, compatibilityDate: '2026-01-01', d1Databases: ['DB'],
    durableObjects: { PHOTOS: { className: 'PhotoStore', useSQLite: true } },
    bindings: { API_TOKEN: TOKEN, API_READ_TOKEN: READ_TOKEN, ADMIN_CODE, STAGE: 'test', STAFF_WRITES_ENABLED: 'true', DEDUCTIONS_ENABLED: 'true', ...bindings },
  }));
  const db = await mf.getD1Database('DB');
  const run = async (sql) => db.batch(split(sql).map((s) => db.prepare(s)));
  for (const f of readdirSync(root + 'migrations').sort()) await run(readFileSync(root + 'migrations/' + f, 'utf8'));
  const load = (old = OLD) => run(toSql(readInventory(...old)));
  await load();

  const call = async (path, init = {}) => {
    const r = await mf.dispatchFetch(ORIGIN + path, init);
    const type = r.headers.get('content-type') ?? '';
    return { status: r.status, headers: r.headers, body: type.includes('json') ? await r.json() : await r.arrayBuffer() };
  };
  const signIn = async (code) => {
    const r = await call('/staff/login', { method: 'POST', headers: { Origin: ORIGIN }, body: JSON.stringify({ code }) });
    if (r.status !== 200) return r;
    const Cookie = r.headers.get('set-cookie').split(';')[0];
    return {
      get: (p) => call(p, { headers: { Cookie } }),
      post: (p, body, headers = {}) => call(p, { method: 'POST', headers: { Cookie, Origin: ORIGIN, ...headers }, body: body instanceof Uint8Array ? body : JSON.stringify(body) }),
    };
  };
  const one = (sql, ...args) => db.prepare(sql).bind(...args).first();
  const stock = async (sku = 'DN-0001-BLK-1') => (await one('SELECT quantity FROM variants WHERE sku = ?', sku)).quantity;
  // Stock must always equal the ledger's sum, its last balance, and received minus net sales.
  // Reserved stock must always equal what the reservations still hold.
  const balanced = async () => (await one(`SELECT count(*) n FROM variants v WHERE quantity <> COALESCE((SELECT SUM(delta) FROM stock_movements WHERE sku = v.sku), 0)
    OR quantity <> COALESCE((SELECT balance FROM stock_movements WHERE sku = v.sku ORDER BY id DESC LIMIT 1), 0)
    OR quantity <> received - COALESCE((SELECT SUM(quantity - returned) FROM sales WHERE sku = v.sku), 0)
    OR reserved <> COALESCE((SELECT SUM(quantity - sold - released) FROM reservations WHERE sku = v.sku), 0)`)).n === 0;
  return { mf, db, call, signIn, one, stock, balanced, load };
}
