import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { start, TOKEN, READ_TOKEN, ADMIN_CODE } from './helpers.js';

let t;
beforeEach(async () => { t = await start(); });
afterEach(async () => { try { assert.ok(await t.balanced(), 'stock, ledger and reservations disagree'); } finally { await t.mf.dispose(); } });

const call = async (path, init = {}) => {
  const r = await t.call(path, { ...init, headers: { Authorization: `Bearer ${TOKEN}`, ...init.headers } });
  return [r.status, r.body];
};
const post = (path, body, key, query = '') => call(path + query, { method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify(body) });
const sale = (over = {}, key = 'k1', query = '') =>
  post('/v1/sales', { eventId: 'e1', sku: 'DN-0001-BLK-1', quantity: 2, action: 'sale', reservationId: 'r1', ...over }, key, query);
const hold = (over = {}, key, query = '') => {
  const body = { eventId: 'r1', sku: 'DN-0001-BLK-1', quantity: 5, action: 'reserve', ...over };
  return post('/v1/reservations', body, key ?? body.eventId, query);
};
const release = (over = {}, key, query) => hold({ eventId: 'l1', quantity: 1, action: 'release', reservationId: 'r1', ...over }, key, query);
// [on hand, reserved, available]
const levels = async (sku = 'DN-0001-BLK-1') => { const i = (await call('/v1/products?sku=' + sku))[1].items[0]; return [i.quantity, i.reserved, i.available]; };
const stock = () => t.stock();
// Adds model DN-0002 with one piece each of A, B and C.
const addABC = async () => {
  const who = await t.signIn(ADMIN_CODE), qty = { 'A|1': 1, 'B|1': 1, 'C|1': 1 };
  const r = await who.post('/staff/models', { requestId: 'abc-model', name: 'n', cat: 'c', fabric: 'f', price: 10, photos: {}, colors: ['A', 'B', 'C'].map((c) => ({ name: c, code: c })), sizes: ['1'], qty, base: {} });
  assert.equal(r.body.model, 'DN-0002');
};

test('deducts once; retries report already_deducted', async () => {
  await hold();
  assert.deepEqual(await sale(), [200, { eventId: 'e1', sku: 'DN-0001-BLK-1', status: 'deducted' }]);
  assert.deepEqual(await sale(), [200, { eventId: 'e1', sku: 'DN-0001-BLK-1', status: 'already_deducted' }]);
  assert.equal((await sale({}, 'another-key'))[1].status, 'already_deducted');
  assert.equal(await stock(), 3);
});

test('reusing a key or event for a different sale is a conflict', async () => {
  await hold();
  await sale();
  for (const r of [await sale({ quantity: 1 }), await sale({ eventId: 'e2' }), await sale({ sku: 'DN-0001-BLK-2' }, 'k2')])
    assert.deepEqual([r[0], r[1].error], [409, 'idempotency_conflict']);
  assert.equal(await stock(), 3);
});

test('concurrent duplicates count once, and concurrent reservations never exceed stock', async () => {
  const tally = (rs) => rs.reduce((a, r) => { const k = r[1].status ?? r[1].error; return { ...a, [k]: (a[k] ?? 0) + 1 }; }, {});
  const ten = (f) => Promise.all(Array.from({ length: 10 }, (_, i) => f(i))).then(tally);
  assert.deepEqual(await ten(() => hold({ quantity: 1 })), { reserved: 1, already_reserved: 9 });
  assert.deepEqual(await ten(() => sale({ quantity: 1 })), { deducted: 1, already_deducted: 9 });
  assert.deepEqual(await ten((i) => hold({ eventId: 'm' + i, quantity: 1 })), { reserved: 4, insufficient_stock: 6 });
  assert.deepEqual(await levels(), [4, 4, 0]);
  // Ten different sales and releases compete for one reserved piece.
  const open = (await call('/v1/reservations'))[1].items[0].reservationId;
  const race = await ten((i) => (i % 2 ? sale : release)({ eventId: 'x' + i, quantity: 1, reservationId: open }, 'x' + i));
  assert.equal(race.reservation_closed, 9);
});

test('three pieces with the courier: A is paid for, B comes back, C stays out', async () => {
  await addABC();
  const at = async () => [await levels('DN-0002-A-1'), await levels('DN-0002-B-1'), await levels('DN-0002-C-1')];
  const sku = (x) => ({ sku: `DN-0002-${x}-1`, quantity: 1 });
  assert.deepEqual(await at(), [[1, 0, 1], [1, 0, 1], [1, 0, 1]]);
  for (const x of 'ABC') assert.equal((await hold({ eventId: 'r' + x, ...sku(x) }))[1].status, 'reserved');
  assert.deepEqual(await at(), [[1, 1, 0], [1, 1, 0], [1, 1, 0]]);
  // A delivery fee is not a stock operation.
  assert.equal((await sale({ eventId: 'fee', reservationId: 'rB', ...sku('B'), action: 'fee' }, 'fee'))[0], 400);
  for (const status of ['deducted', 'already_deducted'])
    assert.equal((await sale({ eventId: 'sA', reservationId: 'rA', ...sku('A') }, 'sA'))[1].status, status);
  assert.deepEqual(await at(), [[0, 0, 0], [1, 1, 0], [1, 1, 0]]);
  for (const status of ['released', 'already_released'])
    assert.equal((await release({ eventId: 'lB', reservationId: 'rB', ...sku('B') }))[1].status, status);
  assert.deepEqual(await at(), [[0, 0, 0], [1, 0, 1], [1, 1, 0]]);
  // What was sold cannot be released, and what was released cannot be sold or released again.
  assert.equal((await release({ eventId: 'lA', reservationId: 'rA', ...sku('A') }))[1].error, 'reservation_closed');
  assert.equal((await release({ eventId: 'lB2', reservationId: 'rB', ...sku('B') }))[1].error, 'reservation_closed');
  assert.equal((await sale({ eventId: 'sB', reservationId: 'rB', ...sku('B') }, 'sB'))[1].error, 'reservation_closed');
  assert.deepEqual((await call('/v1/reservations'))[1].items.map((i) => [i.reservationId, i.open]), [['rC', 1]]);
});

test('part of a line can be sold and the rest released', async () => {
  await hold({ quantity: 3 });
  await sale({ quantity: 2 });
  assert.deepEqual(await levels(), [3, 1, 2]);
  assert.equal((await release({ quantity: 2 }))[1].error, 'reservation_closed');
  await release();
  assert.deepEqual(await levels(), [3, 0, 3]);
});

test('an event must match its reservation', async () => {
  await hold();
  assert.equal((await sale({ reservationId: 'nope' }))[1].error, 'unknown_reservation');
  assert.equal((await sale({ sku: 'DN-0001-BLK-2' }))[1].error, 'reservation_mismatch');
  assert.equal((await sale({ reservationId: undefined }))[1].error, 'reservation_required');
  assert.equal((await hold({ eventId: 'r2', reservationId: 'r1' }))[1].error, 'invalid_reservation_id');
  assert.equal((await release({ eventId: 'r1' }))[1].error, 'idempotency_conflict');
  assert.deepEqual(await levels(), [5, 5, 0]);
});

test('dry run never changes anything, even with deductions enabled', async () => {
  const dry = '?dryRun=true';
  assert.equal((await hold({}, 'k0', dry))[1].status, 'dry_run_ok');
  assert.equal((await hold({ quantity: 99 }, 'k0', dry))[1].error, 'insufficient_stock');
  await hold();
  assert.equal((await sale({}, 'k1', dry))[1].status, 'dry_run_ok');
  assert.equal((await release({}, 'k1', dry))[1].status, 'dry_run_ok');
  assert.equal((await sale({ quantity: 99 }, 'k1', dry))[1].error, 'reservation_closed');
  assert.equal((await sale({}, 'k1', '?dryRun=1'))[0], 400);
  assert.deepEqual(await levels(), [5, 5, 0]);
  assert.equal((await t.one('SELECT count(*) n FROM online_events')).n, 1);
});

test('real stock changes need both switches', async () => {
  for (const off of ['DEDUCTIONS_ENABLED', 'STAFF_WRITES_ENABLED']) {
    await t.mf.dispose();
    t = await start({ [off]: 'false' });
    for (const change of [hold, release, sale]) assert.equal((await change())[0], 503);
    assert.equal((await hold({}, 'k0', '?dryRun=true'))[0], 200);
    assert.deepEqual(await levels(), [5, 0, 5]);
  }
});

test('the read token reads and dry-runs but cannot deduct, and no token opens staff pages', async () => {
  const headers = { Authorization: `Bearer ${READ_TOKEN}`, 'Idempotency-Key': 'r1' };
  const body = JSON.stringify({ eventId: 'r1', sku: 'DN-0001-BLK-1', quantity: 1, action: 'sale' });
  assert.equal((await call('/v1/products', { headers }))[0], 200);
  const hold = body.replace('"sale"', '"reserve"');
  assert.equal((await call('/v1/reservations', { headers }))[0], 200);
  assert.equal((await call('/v1/reservations?dryRun=true', { method: 'POST', headers, body: hold }))[0], 200);
  assert.equal((await call('/v1/reservations', { method: 'POST', headers, body: hold }))[0], 403);
  assert.equal((await call('/v1/sales', { method: 'POST', headers, body: body.replace('}', ',"reservationId":"x"}') }))[0], 403);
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
  await hold();
  for (const bad of [{ quantity: 0 }, { quantity: -1 }, { quantity: 1.5 }, { quantity: '2' }, { action: 'return' }, { eventId: '' }, { sku: null }])
    assert.equal((await sale(bad))[0], 400, JSON.stringify(bad));
  assert.equal((await sale({}, ''))[0], 400);
  assert.equal((await hold({ eventId: 'r9', sku: 'NOPE' }))[0], 404);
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
    items: [{ sku: 'DN-0001-BLK-1', model: 'DN-0001', name: "O'Test", category: 'c', colorCode: 'BLK', color: 'أسود', size: '1', price: 20, salePrice: 15, quantity: 5, reserved: 0, available: 5 }],
  });
  const [, second] = await call('/v1/products?limit=1&cursor=DN-0001-BLK-1');
  assert.equal(second.items[0].sku, 'DN-0001-BLK-2');
  assert.equal(second.nextCursor, null);
});
