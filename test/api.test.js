import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { start, TOKEN, READ_TOKEN } from './helpers.js';

let t;
beforeEach(async () => { t = await start(); });
afterEach(() => t.mf.dispose());

const call = async (path, init = {}) => {
  const r = await t.call(path, { ...init, headers: { Authorization: `Bearer ${TOKEN}`, ...init.headers } });
  return [r.status, r.body];
};
const sale = (over = {}, key = 'k1', query = '') => call('/v1/sales' + query, {
  method: 'POST', headers: { 'Idempotency-Key': key },
  body: JSON.stringify({ eventId: 'e1', sku: 'DN-0001-BLK-1', quantity: 2, action: 'sale', ...over }),
});
const stock = () => t.stock();

test('deducts once; retries report already_deducted', async () => {
  assert.deepEqual(await sale(), [200, { eventId: 'e1', sku: 'DN-0001-BLK-1', status: 'deducted' }]);
  assert.deepEqual(await sale(), [200, { eventId: 'e1', sku: 'DN-0001-BLK-1', status: 'already_deducted' }]);
  assert.equal((await sale({}, 'another-key'))[1].status, 'already_deducted');
  assert.equal(await stock(), 3);
});

test('reusing a key or event for a different sale is a conflict', async () => {
  await sale();
  for (const r of [await sale({ quantity: 1 }), await sale({ eventId: 'e2' }), await sale({ sku: 'DN-0001-BLK-2' }, 'k2')])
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
  assert.equal((await t.one("SELECT count(*) n FROM sales WHERE channel = 'online'")).n, 0);
});

test('real deductions need both switches', async () => {
  for (const off of ['DEDUCTIONS_ENABLED', 'STAFF_WRITES_ENABLED']) {
    await t.mf.dispose();
    t = await start({ [off]: 'false' });
    assert.equal((await sale())[0], 503);
    assert.equal((await sale({}, 'k1', '?dryRun=true'))[0], 200);
    assert.equal(await stock(), 5);
  }
});

test('the read token reads and dry-runs but cannot deduct, and no token opens staff pages', async () => {
  const headers = { Authorization: `Bearer ${READ_TOKEN}`, 'Idempotency-Key': 'r1' };
  const body = JSON.stringify({ eventId: 'r1', sku: 'DN-0001-BLK-1', quantity: 1, action: 'sale' });
  assert.equal((await call('/v1/products', { headers }))[0], 200);
  assert.equal((await call('/v1/sales?dryRun=true', { method: 'POST', headers, body }))[0], 200);
  assert.equal((await call('/v1/sales', { method: 'POST', headers, body }))[0], 403);
  assert.equal((await call('/staff/state'))[0], 401);
  assert.equal((await call('/_blob/' + 'a'.repeat(32)))[0], 401);
  assert.equal(await stock(), 5);
});

test('reads one SKU', async () => {
  const [, r] = await call('/v1/products?sku=DN-0001-BLK-2');
  assert.deepEqual([r.items.length, r.items[0].quantity, r.nextCursor], [1, 1, null]);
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
  await t.mf.dispose();
  t = await start({ API_TOKEN: '', API_READ_TOKEN: 'short' });
  assert.equal((await call('/v1/products'))[0], 401);
});

test('lists variants page by page', async () => {
  const [, first] = await call('/v1/products?limit=1');
  assert.deepEqual(first, {
    currency: 'JOD', nextCursor: 'DN-0001-BLK-1',
    items: [{ sku: 'DN-0001-BLK-1', model: 'DN-0001', name: "O'Test", category: 'c', colorCode: 'BLK', color: 'أسود', size: '1', price: 20, salePrice: 15, quantity: 5 }],
  });
  const [, second] = await call('/v1/products?limit=1&cursor=DN-0001-BLK-1');
  assert.equal(second.items[0].sku, 'DN-0001-BLK-2');
  assert.equal(second.nextCursor, null);
});
