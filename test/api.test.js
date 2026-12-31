// Runs the real Worker against a throwaway local D1 database with made-up products.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { buildRows, toSql } from '../scripts/build-import.js';

const TOKEN = 'test-token-that-is-long-enough-000000';
const file = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
let mf, db;

async function start(bindings = {}) {
  mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: file('../src/index.js'), compatibilityDate: '2026-01-01',
    d1Databases: ['DB'], bindings: { API_TOKEN: TOKEN, DEDUCTIONS_ENABLED: 'true', ...bindings },
  }));
  db = await mf.getD1Database('DB');
  const [tables, trigger] = file('../migrations/0001_init.sql').split(/(?=CREATE TRIGGER)/);
  for (const s of tables.replace(/--.*$/gm, '').split(';').filter((x) => x.trim())) await db.prepare(s).run();
  await db.prepare(trigger).run();
  const rows = buildRows(
    [{ model: 'T-1', name: "O'Test", cat: 'c', price: 20, colors: [{ code: 'BLK', name: 'أسود' }], sizes: ['1', '2'],
       qty: { 'BLK|1': 6, 'BLK|2': 1 }, skus: { 'BLK|1': 'T-1-BLK-1', 'BLK|2': 'T-1-BLK-2' } }],
    [{ items: [{ model: 'T-1', color: 'BLK', size: '1', qty: 1 }] }],
    [{ model: 'T-1', salePrice: 15 }],
  );
  for (const s of toSql(rows).trim().split('\n')) await db.prepare(s).run();
}
beforeEach(() => start());
afterEach(() => mf.dispose());

const call = async (path, init = {}) => {
  const r = await mf.dispatchFetch('https://api.test' + path, { ...init, headers: { Authorization: `Bearer ${TOKEN}`, ...init.headers } });
  return [r.status, await r.json()];
};
const sale = (over = {}, key = 'k1', query = '') => call('/v1/sales' + query, {
  method: 'POST', headers: { 'Idempotency-Key': key },
  body: JSON.stringify({ eventId: 'e1', sku: 'T-1-BLK-1', quantity: 2, action: 'sale', ...over }),
});
const stock = async (sku = 'T-1-BLK-1') => (await db.prepare('SELECT quantity FROM variants WHERE sku=?').bind(sku).first()).quantity;

test('deducts once; retries report already_deducted', async () => {
  assert.deepEqual(await sale(), [200, { eventId: 'e1', sku: 'T-1-BLK-1', status: 'deducted' }]);
  assert.deepEqual(await sale(), [200, { eventId: 'e1', sku: 'T-1-BLK-1', status: 'already_deducted' }]);
  assert.equal((await sale({}, 'another-key'))[1].status, 'already_deducted');
  assert.equal(await stock(), 3);
});

test('reusing a key or event for a different sale is a conflict', async () => {
  await sale();
  for (const r of [await sale({ quantity: 1 }), await sale({ eventId: 'e2' }), await sale({ sku: 'T-1-BLK-2' }, 'k2')])
    assert.deepEqual([r[0], r[1].error], [409, 'idempotency_conflict']);
  assert.equal(await stock(), 3);
});

test('concurrent duplicates deduct once and concurrent sales never oversell', async () => {
  const dup = await Promise.all(Array.from({ length: 10 }, () => sale({ quantity: 1 })));
  assert.equal(dup.filter((r) => r[1].status === 'deducted').length, 1);
  assert.equal(dup.filter((r) => r[1].status === 'already_deducted').length, 9);
  const many = await Promise.all(Array.from({ length: 10 }, (_, i) => sale({ eventId: 'm' + i, quantity: 1 }, 'm' + i)));
  assert.equal(many.filter((r) => r[1].status === 'deducted').length, 4);
  assert.equal(many.filter((r) => r[1].error === 'insufficient_stock').length, 6);
  assert.equal(await stock(), 0);
});

test('dry run never changes anything, even with deductions enabled', async () => {
  assert.equal((await sale({}, 'k1', '?dryRun=true'))[1].status, 'dry_run_ok');
  assert.equal((await sale({ quantity: 99 }, 'k1', '?dryRun=true'))[1].error, 'insufficient_stock');
  assert.equal((await sale({}, 'k1', '?dryRun=1'))[0], 400);
  assert.equal(await stock(), 5);
  assert.equal((await db.prepare('SELECT count(*) n FROM sale_events').first()).n, 0);
});

test('real deductions are refused while disabled', async () => {
  await mf.dispose();
  await start({ DEDUCTIONS_ENABLED: 'false' });
  assert.equal((await sale())[0], 503);
  assert.equal((await sale({}, 'k1', '?dryRun=true'))[0], 200);
  assert.equal(await stock(), 5);
});

test('rejects bad auth, weak server secret and invalid input', async () => {
  for (const Authorization of ['', 'Bearer wrong', TOKEN]) {
    assert.equal((await call('/v1/products', { headers: { Authorization } }))[0], 401);
    assert.equal((await call('/v1/sales', { method: 'POST', headers: { Authorization } }))[0], 401);
  }
  for (const bad of [{ quantity: 0 }, { quantity: -1 }, { quantity: 1.5 }, { quantity: '2' }, { action: 'return' }, { eventId: '' }, { sku: null }])
    assert.equal((await sale(bad))[0], 400, JSON.stringify(bad));
  assert.equal((await sale({}, ''))[0], 400);
  assert.equal((await sale({ sku: 'NOPE' }))[0], 404);
  assert.equal((await call('/v1/sales'))[0], 405);
  assert.equal(await stock(), 5);
  await mf.dispose();
  await start({ API_TOKEN: '' });
  assert.equal((await call('/v1/products'))[0], 401);
});

test('lists variants page by page', async () => {
  const [, first] = await call('/v1/products?limit=1');
  assert.deepEqual(first, {
    currency: 'JOD', nextCursor: 'T-1-BLK-1',
    items: [{ sku: 'T-1-BLK-1', model: 'T-1', name: "O'Test", category: 'c', colorCode: 'BLK', color: 'أسود', size: '1', price: 20, salePrice: 15, quantity: 5 }],
  });
  const [, second] = await call('/v1/products?limit=1&cursor=T-1-BLK-1');
  assert.equal(second.items[0].sku, 'T-1-BLK-2');
  assert.equal(second.nextCursor, null);
});
