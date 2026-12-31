import { json, fail, must, readJson, secretMatches, recordSale, ammanDay, HttpError } from './util.js';
import { staff, blob } from './staff.js';
import page from './page.html';
export { PhotoStore } from './photos.js';

const ID = /^[\x21-\x7e]{1,200}$/;

// API_READ_TOKEN may list products and run dry runs. API_TOKEN may also record sales.
// Neither reaches staff pages, photos, prices changes, returns or accounts.
async function tokenScope(request, env) {
  const given = /^Bearer (\S+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (await secretMatches(given, env.API_TOKEN, 32)) return 'sale';
  if (await secretMatches(given, env.API_READ_TOKEN, 32)) return 'read';
  return null;
}

async function listProducts(url, env) {
  const limit = Number(url.searchParams.get('limit') ?? 200);
  must(Number.isInteger(limit) && limit >= 1 && limit <= 1000, 'invalid_limit', 'limit must be an integer from 1 to 1000');
  const sku = url.searchParams.get('sku');
  const { results } = await env.DB.prepare(
    `SELECT v.sku, v.model, m.name, m.category, v.color_code AS colorCode, v.color, v.size,
            m.price, m.sale_price AS salePrice, v.quantity
     FROM variants v JOIN models m ON m.model = v.model
     WHERE v.active = 1 AND ${sku === null ? 'v.sku > ?' : 'v.sku = ?'} ORDER BY v.sku LIMIT ?`,
  ).bind(sku ?? url.searchParams.get('cursor') ?? '', limit + 1).all();
  const items = results.slice(0, limit);
  return json(200, { currency: 'JOD', items, nextCursor: results.length > limit ? items.at(-1).sku : null });
}

// Returns a response if this event or key was already used, otherwise null.
async function replay(env, key, { eventId, sku, quantity }) {
  const { results } = await env.DB.prepare(
    'SELECT id, sku, quantity FROM sales WHERE id = ? OR idempotency_key = ?',
  ).bind('online:' + eventId, key).all();
  if (!results.length) return null;
  const same = results.every((r) => r.id === 'online:' + eventId && r.sku === sku && r.quantity === quantity);
  return same
    ? json(200, { eventId, sku, status: 'already_deducted' })
    : fail(409, 'idempotency_conflict', 'eventId or Idempotency-Key was already used for a different sale');
}

async function createSale(request, url, env, scope) {
  const key = request.headers.get('Idempotency-Key') ?? '';
  must(ID.test(key), 'invalid_idempotency_key', 'Idempotency-Key header is required (1-200 visible ASCII characters)');
  const { eventId, sku, quantity, action } = await readJson(request, 4096);
  must(typeof eventId === 'string' && ID.test(eventId), 'invalid_event_id', 'eventId must be a string of 1-200 visible ASCII characters');
  must(typeof sku === 'string' && ID.test(sku), 'invalid_sku', 'sku must be a non-empty string');
  must(Number.isInteger(quantity) && quantity >= 1 && quantity <= 1000, 'invalid_quantity', 'quantity must be an integer from 1 to 1000');
  must(action === 'sale', 'invalid_action', 'action must be "sale"');

  const dryRunParam = url.searchParams.get('dryRun');
  must(dryRunParam === null || dryRunParam === 'true', 'invalid_dry_run', 'dryRun, when sent, must be "true"');
  const dryRun = dryRunParam === 'true';
  if (!dryRun) {
    must(scope === 'sale', 'forbidden', 'This token may only read and run dry runs', 403);
    // Online sales must not start while staff still sell from the old page.
    must(env.DEDUCTIONS_ENABLED === 'true' && env.STAFF_WRITES_ENABLED === 'true',
      'deductions_disabled', 'Real deductions are switched off. Use ?dryRun=true to test', 503);
  }

  const sale = { eventId, sku, quantity };
  const earlier = await replay(env, key, sale);
  if (earlier) return earlier;
  if (!dryRun) {
    if (await recordSale(env, { id: 'online:' + eventId, key, channel: 'online', sku, quantity, day: ammanDay(), actor: 'نظام الطلبات' }))
      return json(200, { eventId, sku, status: 'deducted' });
    const raced = await replay(env, key, sale);
    if (raced) return raced;
  }
  const variant = await env.DB.prepare('SELECT quantity FROM variants WHERE sku = ? AND active = 1').bind(sku).first();
  must(variant, 'unknown_sku', 'sku does not exist', 404);
  must(dryRun && variant.quantity >= quantity, 'insufficient_stock', 'Not enough stock for this sale', 409);
  return json(200, { eventId, sku, status: 'dry_run_ok' });
}

async function api(request, url, env) {
  const method = { '/v1/products': 'GET', '/v1/sales': 'POST' }[url.pathname];
  if (!method) return fail(404, 'not_found', 'Unknown path');
  const scope = await tokenScope(request, env);
  if (!scope) return fail(401, 'unauthorized', 'Missing or invalid bearer token', { 'WWW-Authenticate': 'Bearer' });
  if (request.method !== method) return fail(405, 'method_not_allowed', `Use ${method}`, { Allow: method });
  return method === 'GET' ? listProducts(url, env) : createSale(request, url, env, scope);
}

function servePage() {
  const nonce = crypto.randomUUID();
  return new Response(page.replace('__NONCE__', nonce), {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}' https://cdn.jsdelivr.net/npm/exceljs@4.4.0/dist/exceljs.min.js; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' blob: data:; media-src blob:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Strict-Transport-Security': 'max-age=31536000',
    },
  });
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1')
        return fail(400, 'https_required', 'Use HTTPS');
      if (url.pathname === '/' && request.method === 'GET') return servePage();
      if (url.pathname.startsWith('/staff/')) return await staff(request, url, env);
      if (url.pathname.startsWith('/_blob/')) return await blob(request, url, env);
      return await api(request, url, env);
    } catch (e) {
      if (e instanceof HttpError) return fail(e.status, e.code, e.message);
      console.error(e);
      return fail(500, 'internal_error', 'Unexpected error. It is safe to retry with the same Idempotency-Key');
    }
  },
};
