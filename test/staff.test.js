import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { start, ADMIN_CODE, TOKEN, OLD } from './helpers.js';

let t, admin, n = 0;
const id = () => `request-${++n}`;
const today = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
const SKU = 'DN-0001-BLK-1';
beforeEach(async () => { t = await start(); admin = await t.signIn(ADMIN_CODE); });
afterEach(async () => { try { assert.ok(await t.balanced(), 'stock, ledger and sales disagree'); } finally { await t.mf.dispose(); } });

const api = (path, eventId, over) => t.call(path, {
  method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Idempotency-Key': eventId }, body: JSON.stringify({ eventId, sku: SKU, ...over }),
});
const online = async (eventId, quantity) => {
  const r = await api('/v1/reservations', 'r-' + eventId, { quantity, action: 'reserve' });
  return r.status === 200 ? api('/v1/sales', eventId, { quantity, action: 'sale', reservationId: 'r-' + eventId }) : r;
};
const form = (over = {}) => ({
  requestId: id(), model: 'DN-0001', name: 'Name', cat: 'c', fabric: 'f', price: 20, salePrice: 15, notes: '', photos: {}, sizeSet: '1-2',
  colors: [{ name: 'أسود', code: 'BLK' }], sizes: ['1', '2'], qty: { 'BLK|1': 6, 'BLK|2': 1 }, base: { 'BLK|1': 6, 'BLK|2': 1 }, ...over,
});
const state = async (who = admin) => (await who.get('/staff/state?since=0&epoch=0')).body;

test('page and API read the same quantity through sales, returns and edits', async () => {
  const same = async (want) => {
    const page = (await state()).products[0].stock['BLK|1'];
    const { body } = await t.call('/v1/products?sku=' + SKU, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.deepEqual([page, body.items[0].quantity], [want, want]);
  };
  await same(5);
  await online('o1', 2); await same(3);
  const sale = { id: id(), sku: SKU, quantity: 2, date: today };
  assert.equal((await admin.post('/staff/sales', sale)).status, 200);
  assert.equal((await admin.post('/staff/sales', sale)).status, 200); // a retry is not a second sale
  await same(1);
  assert.equal((await admin.post('/staff/returns', { id: id(), saleId: 'online:o1', kind: 'return', quantity: 1 })).status, 200); await same(2);
  assert.equal((await admin.post('/staff/models', form({ qty: { 'BLK|1': 10, 'BLK|2': 1 } }))).status, 200); await same(6);
  const log = (await admin.get('/staff/movements?q=' + SKU)).body.items;
  assert.deepEqual(log.map((m) => [m.kind, m.channel, m.delta, m.balance]), [
    ['adjust', 'staff', 4, 6], ['return', 'staff', 1, 2], ['sale', 'staff', -2, 1], ['sale', 'online', -2, 3], ['sale', 'import', -1, 5], ['opening', 'import', 6, 6]]);
});

test('stock never goes negative, by any route or in parallel', async () => {
  assert.equal((await admin.post('/staff/sales', { id: id(), sku: SKU, quantity: 6, date: today })).body.error, 'insufficient_stock');
  const all = await Promise.all(Array.from({ length: 6 }, (_, i) => [online('p' + i, 1), admin.post('/staff/sales', { id: id(), sku: SKU, quantity: 1, date: today })]).flat());
  assert.equal(all.filter((r) => r.status === 200).length, 5);
  assert.equal(await t.stock(), 0);
  // 6 received and all sold: received cannot be cut to 3.
  assert.equal((await admin.post('/staff/models', form({ qty: { 'BLK|1': 3, 'BLK|2': 1 } }))).body.error, 'negative_stock');
  assert.equal(await t.stock(), 0);
});

test('staff cannot sell, or edit away, a piece reserved for an online order', async () => {
  await api('/v1/reservations', 'r1', { quantity: 4, action: 'reserve' });
  const p = (await state()).products[0];
  assert.deepEqual([p.qty['BLK|1'], p.stock['BLK|1'], p.reserved['BLK|1']], [6, 5, 4]);
  const sell = (quantity) => admin.post('/staff/sales', { id: id(), sku: SKU, quantity, date: today });
  assert.equal((await sell(2)).body.error, 'insufficient_stock');
  assert.equal((await sell(1)).status, 200);
  assert.equal((await admin.post('/staff/models', form({ qty: { 'BLK|1': 5, 'BLK|2': 1 } }))).body.error, 'reserved_stock');
  assert.equal(await t.stock(), 4);
});

test('an edit keeps sales made while the form was open', async () => {
  const open = form({ qty: { 'BLK|1': 8, 'BLK|2': 1 } });
  await online('o1', 3);
  assert.equal((await admin.post('/staff/models', open)).status, 200);
  assert.equal(await t.stock(), 4); // 5 - 3 + 2
  assert.equal((await admin.post('/staff/models', open)).status, 200); // retry adds nothing
  assert.equal(await t.stock(), 4);
});

test('returns cannot exceed the sale, and cancelling is once only', async () => {
  await online('o1', 2);
  const ret = (over) => admin.post('/staff/returns', { id: id(), saleId: 'online:o1', kind: 'return', quantity: 1, ...over });
  const first = id();
  assert.equal((await ret({ id: first })).status, 200);
  assert.equal((await ret({ id: first })).status, 200);
  assert.equal(await t.stock(), 4);
  assert.equal((await ret({ quantity: 2 })).status, 409);
  assert.equal((await ret({ kind: 'cancel' })).status, 409); // online orders are returned, not cancelled
  await admin.post('/staff/sales', { id: 'staff-sale-1', sku: SKU, quantity: 2, date: today });
  assert.equal((await ret({ saleId: 'staff-sale-1', kind: 'cancel' })).status, 200);
  assert.equal((await ret({ saleId: 'staff-sale-1', kind: 'cancel' })).status, 409);
  assert.equal(await t.stock(), 4);
});

test('adds models with the next code, and refuses to drop a colour that has stock', async () => {
  const colors = [{ name: 'أسود', code: 'BLK' }, { name: 'فوشي', code: 'C01', custom: true }];
  const add = form({ model: '', colors, sizes: ['S', 'M'], qty: { 'BLK|S': 2 }, base: {} });
  const made = await Promise.all([admin.post('/staff/models', add), admin.post('/staff/models', { ...add, requestId: id() })]);
  assert.deepEqual(made.map((r) => r.body.model).sort(), ['DN-0002', 'DN-0003']);
  assert.equal((await admin.post('/staff/models', add)).body.model, made[0].body.model);
  assert.equal(await t.stock('DN-0002-BLK-S'), 2);
  assert.equal((await admin.post('/staff/models', form({ model: 'DN-0002', colors: [colors[1]], sizes: ['S', 'M'], qty: {}, base: {} }))).body.error, 'removed_has_stock');
  assert.equal((await admin.post('/staff/models', form({ model: 'DN-0002', colors: [colors[0]], sizes: ['S', 'M'], qty: { 'BLK|S': 2 }, base: { 'BLK|S': 2 } }))).status, 200);
  const { body } = await t.call('/v1/products?sku=DN-0002-C01-S', { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(body.items.length, 0);
  for (const bad of [{ price: -1 }, { salePrice: 30 }, { colors: [] }, { sizes: ['1', '1'] }, { qty: { 'BLK|1': -1 } }, { photos: { front: '../x' } }, { name: ' ' }])
    assert.equal((await admin.post('/staff/models', form(bad))).status, 400, JSON.stringify(bad));
});

test('accounts: codes, roles, stopping, and cross-site requests', async () => {
  const add = async (name, role) => (await admin.post('/staff/users', { name, role })).body.code;
  const staff = await t.signIn((await add('رنا', 'staff')).toLowerCase()), viewer = await t.signIn(await add('سلمى', 'viewer'));
  assert.equal((await t.signIn('wrong')).status, 401);
  const sale = () => ({ id: id(), sku: SKU, quantity: 1, date: today });
  assert.equal((await staff.post('/staff/sales', sale())).status, 200);
  assert.equal((await staff.get('/staff/movements')).body.items[0].actor, 'رنا');
  assert.equal((await viewer.post('/staff/sales', sale())).status, 403);
  for (const p of ['/staff/users', '/staff/audit']) assert.equal((await staff.get(p)).status, 403);
  assert.equal((await staff.post('/staff/users', { name: 'x', role: 'admin' })).status, 403);
  assert.equal((await staff.post('/staff/sales', sale(), { Origin: 'https://evil.test' })).status, 403);
  const { users } = (await admin.get('/staff/users')).body;
  assert.ok(!JSON.stringify(users).includes('hash'));
  await admin.post('/staff/users', { id: users.find((u) => u.name === 'رنا').id, active: false });
  assert.equal((await staff.get('/staff/state')).status, 401);
  assert.equal((await t.call('/staff/state')).status, 401);
  assert.equal(await t.stock(), 4);
});

test('nothing changes while the page is in preview', async () => {
  await t.mf.dispose();
  t = await start({ STAFF_WRITES_ENABLED: 'false' });
  admin = await t.signIn(ADMIN_CODE);
  assert.equal((await admin.post('/staff/sales', { id: id(), sku: SKU, quantity: 1, date: today })).status, 503);
  assert.equal((await admin.post('/staff/models', form())).status, 503);
  assert.equal(await t.stock(), 5);
});

test('photos keep their exact bytes and need a sign-in', async () => {
  const thumb = new Uint8Array([0xff, 0xd8, 0xff, 1]), photo = new Uint8Array(2_500_000).map((_, i) => i * 7);
  photo.set([0xff, 0xd8, 0xff]);
  const both = new Uint8Array(thumb.length + photo.length); both.set(thumb); both.set(photo, thumb.length);
  const up = await admin.post('/staff/photos', both, { 'X-Thumb-Length': '4' });
  assert.equal(up.status, 200);
  const full = await admin.get('/_blob/' + up.body.id);
  assert.equal(full.headers.get('content-type'), 'image/jpeg');
  assert.ok(Buffer.from(full.body).equals(Buffer.from(photo)));
  assert.equal((await admin.get(`/_blob/${up.body.id}?thumb=1`)).body.byteLength, 4);
  assert.equal((await t.call('/_blob/' + up.body.id)).status, 401);
  assert.equal((await admin.post('/staff/photos', new Uint8Array([60, 104, 116, 109, 108]), { 'X-Thumb-Length': '2' })).status, 400);
  const rec = await admin.post('/staff/color-photos', { model: 'DN-0001', code: 'BLK', photo: up.body.id, confirmedName: 'أسود' });
  assert.deepEqual([rec.status, rec.body.prev[0].photo], [200, 'a'.repeat(32)]); // the earlier photo stays on record
  assert.equal((await admin.post('/staff/color-photos', { model: 'DN-0001', code: 'BLK', photo: 'b'.repeat(32), confirmedName: 'x' })).status, 400);
});

test('importing old photos fills only the missing ones', async () => {
  const { missing } = (await admin.get('/staff/missing-photos')).body;
  assert.deepEqual(missing, [{ model: 'DN-0001', side: 'color-BLK', id: 'a'.repeat(32) }]);
  const body = new Uint8Array([0xff, 0xd8, 0xff, 1, 0xff, 0xd8, 0xff, 2, 3]);
  const add = (photo) => admin.post('/staff/import-photo', body, { 'X-Thumb-Length': '4', 'X-Photo-Id': photo });
  assert.equal((await add('b'.repeat(32))).status, 409);
  assert.equal((await add('a'.repeat(32))).status, 200);
  assert.equal((await add('a'.repeat(32))).status, 409);
  assert.equal((await admin.get('/_blob/' + 'a'.repeat(32))).body.byteLength, 5);
  assert.equal((await admin.get('/staff/missing-photos')).body.missing.length, 0);
});

test('sync returns only what changed', async () => {
  const s = await state();
  assert.deepEqual([s.full, s.sales.length, s.colorPhotos.length], [true, 1, 1]);
  const next = async () => (await admin.get(`/staff/state?since=${s.rev}&epoch=${s.epoch}`)).body;
  assert.deepEqual([(await next()).full, (await next()).products.length], [false, 0]);
  await online('o1', 1);
  const d = await next();
  assert.deepEqual([d.full, d.products.length, d.sales.length, d.sales[0].channel], [false, 1, 1, 'online']);
});

test('import can repeat before going live, never after, and history cannot be erased', async () => {
  const newer = structuredClone(OLD);
  newer[1][0].items.push({ id: 'b', model: 'DN-0001', color: 'BLK', size: '1', qty: 2, by: 'رنا', at: '2026-12-31T10:00:00Z' });
  await t.load(newer);
  assert.equal(await t.stock(), 3);
  assert.ok(await t.balanced());
  await online('o1', 1);
  await assert.rejects(t.load(newer), /cannot be re-imported/);
  for (const sql of ['DELETE FROM sales', 'DELETE FROM stock_movements', 'UPDATE stock_movements SET delta = 0', 'DELETE FROM models'])
    await assert.rejects(t.db.prepare(sql).run(), sql);
  assert.equal(await t.stock(), 2);
});
