import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const sandbox = (flags, script) => spawnSync(process.execPath, ['scripts/sandbox.js', ...flags, '--', process.execPath, '--input-type=module', '-e', script], { encoding: 'utf8' });
const client = `
const call = async (path, b) => { for (let i = 0; i < 3; i++) try {
  const r = await fetch(process.env.SANDBOX_URL + path, { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.DANAT_STOCK_TOKEN, 'Idempotency-Key': b.eventId }, body: JSON.stringify(b) });
  return (await r.json());
} catch {} };
const line = { sku: 'TEST-0001-BLK-1', quantity: 1 };
console.log((await call('/v1/reservations', { ...line, eventId: 'r', action: 'reserve' })).status);
console.log((await call('/v1/sales', { ...line, eventId: 's', action: 'sale', reservationId: 'r' })).status);`;

test('the sandbox serves the real Worker, survives lost replies and never prints its tokens', () => {
  const r = sandbox(['--lose-replies'], client);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^already_reserved\nalready_deducted\n/);
  assert.match(r.stdout, /POST \/v1\/sales 200 deducted \(reply lost\)/);
  assert.match(r.stdout, /TEST-0001-BLK-1 {2}received 1 {2}0 \/ 0 \/ 0/);
  assert.doesNotMatch(r.stdout + r.stderr, /[0-9a-f]{64}/);
});

test('the sandbox fails when the command never used it', () => {
  assert.equal(sandbox([], '').status, 1);
});
