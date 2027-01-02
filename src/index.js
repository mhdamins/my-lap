import { json, fail, must, readJson, secretMatches, HttpError } from './util.js';
import { staff, blob } from './staff.js';
import page from './page.html';
export { PhotoStore } from './photos.js';

const ID = /^[\x21-\x7e]{1,200}$/;

// API_READ_TOKEN may list products and run dry runs. API_TOKEN may also reserve, release and record sales.
// Neither reaches staff pages, photos, prices changes, returns or accounts.
async function tokenScope(request, env) {
  const given = /^Bearer (\S+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (await secretMatches(given, env.API_TOKEN, 32)) return 'sale';
  if (await secretMatches(given, env.API_READ_TOKEN, 32)) return 'read';
  return null;
}

function pageSize(url) {
  const limit = Number(url.searchParams.get('limit') ?? 200);
  must(Number.isInteger(limit) && limit >= 1 && limit <= 1000, 'invalid_limit', 'limit must be an integer from 1 to 1000');
  return limit;
}

async function listProducts(url, env) {
  const limit = pageSize(url);
  const sku = url.searchParams.get('sku');
  const { results } = await env.DB.prepare(
    `SELECT v.sku, v.model, m.name, m.category, v.color_code AS colorCode, v.color, v.size,
            m.price, m.sale_price AS salePrice, v.quantity, v.reserved, v.quantity - v.reserved AS available
     FROM variants v JOIN models m ON m.model = v.model
     WHERE v.active = 1 AND ${sku === null ? 'v.sku > ?' : 'v.sku = ?'} ORDER BY v.sku LIMIT ?`,
  ).bind(sku ?? url.searchParams.get('cursor') ?? '', limit + 1).all();
  const items = results.slice(0, limit);
  return json(200, { currency: 'JOD', items, nextCursor: results.length > limit ? items.at(-1).sku : null });
}

// Reservations that still hold stock, so the order system can compare them with its own.
async function listReservations(url, env) {
  const limit = pageSize(url);
  const { results } = await env.DB.prepare(
    `SELECT id AS reservationId, sku, quantity, sold, released, quantity - sold - released AS open, at FROM reservations
     WHERE id > ? AND quantity > sold + released ORDER BY id LIMIT ?`,
  ).bind(url.searchParams.get('cursor') ?? '', limit + 1).all();
  const items = results.slice(0, limit);
  return json(200, { items, nextCursor: results.length > limit ? items.at(-1).reservationId : null });
}

const DONE = { reserve: 'reserved', release: 'released', sale: 'deducted' };

// Returns a response if this event or key was already used, otherwise null.
async function replay(env, key, e) {
  const { results } = await env.DB.prepare(
    'SELECT * FROM online_events WHERE id = ? OR idempotency_key = ?',
  ).bind(e.eventId, key).all();
  if (!results.length) return null;
  const same = results.every((r) => r.id === e.eventId && r.action === e.action && r.reservation_id === e.reservationId && r.sku === e.sku && r.quantity === e.quantity);
  return same
    ? json(200, { eventId: e.eventId, sku: e.sku, status: 'already_' + DONE[e.action] })
    : fail(409, 'idempotency_conflict', 'eventId or Idempotency-Key was already used for a different operation');
}

// reserve holds available stock; release gives it back; sale deducts a reserved piece.
async function onlineEvent(request, url, env, scope, actions) {
  const key = request.headers.get('Idempotency-Key') ?? '';
  must(ID.test(key), 'invalid_idempotency_key', 'Idempotency-Key header is required (1-200 visible ASCII characters)');
  const body = await readJson(request, 4096);
  const { eventId, sku, quantity, action } = body;
  must(typeof eventId === 'string' && ID.test(eventId), 'invalid_event_id', 'eventId must be a string of 1-200 visible ASCII characters');
  must(typeof sku === 'string' && ID.test(sku), 'invalid_sku', 'sku must be a non-empty string');
  must(Number.isInteger(quantity) && quantity >= 1 && quantity <= 1000, 'invalid_quantity', 'quantity must be an integer from 1 to 1000');
  must(actions.includes(action), 'invalid_action', `action must be ${actions.map((a) => `"${a}"`).join(' or ')}`);
  if (action === 'reserve') must(body.reservationId === undefined, 'invalid_reservation_id', 'A reserve event names its own reservation; do not send reservationId');
  else must(typeof body.reservationId === 'string' && ID.test(body.reservationId), 'reservation_required', 'reservationId must be the eventId of the reserve event');

  const dryRunParam = url.searchParams.get('dryRun');
  must(dryRunParam === null || dryRunParam === 'true', 'invalid_dry_run', 'dryRun, when sent, must be "true"');
  const dryRun = dryRunParam === 'true';
  if (!dryRun) {
    must(scope === 'sale', 'forbidden', 'This token may only read and run dry runs', 403);
    // Online stock changes must not start while staff still sell from the old page.
    must(env.DEDUCTIONS_ENABLED === 'true' && env.STAFF_WRITES_ENABLED === 'true',
      'deductions_disabled', 'Real stock changes are switched off. Use ?dryRun=true to test', 503);
  }

  const e = { eventId, action, sku, quantity, reservationId: action === 'reserve' ? eventId : body.reservationId };
  const earlier = await replay(env, key, e);
  if (earlier) return earlier;
  if (!dryRun) {
    // The check and the change are one statement, so nothing can slip in between them.
    const allowed = action === 'reserve'
      ? 'SELECT 1 FROM variants WHERE sku = ?5 AND active = 1 AND quantity - reserved >= ?6'
      : 'SELECT 1 FROM reservations WHERE id = ?4 AND sku = ?5 AND quantity - sold - released >= ?6';
    const { results } = await env.DB.prepare(
      `INSERT INTO online_events (id, idempotency_key, action, reservation_id, sku, quantity, at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE EXISTS (${allowed}) ON CONFLICT DO NOTHING RETURNING id`,
    ).bind(eventId, key, action, e.reservationId, sku, quantity, new Date().toISOString()).all();
    if (results.length) return json(200, { eventId, sku, status: DONE[action] });
    const raced = await replay(env, key, e);
    if (raced) return raced;
  }
  if (action === 'reserve') {
    const v = await env.DB.prepare('SELECT quantity - reserved AS available FROM variants WHERE sku = ? AND active = 1').bind(sku).first();
    must(v, 'unknown_sku', 'sku does not exist', 404);
    must(dryRun && v.available >= quantity, 'insufficient_stock', 'Not enough available stock', 409);
  } else {
    const r = await env.DB.prepare('SELECT sku, quantity - sold - released AS open FROM reservations WHERE id = ?').bind(e.reservationId).first();
    must(r, 'unknown_reservation', 'reservationId does not exist', 404);
    must(r.sku === sku, 'reservation_mismatch', 'This reservation is for a different sku', 409);
    must(dryRun && r.open >= quantity, 'reservation_closed', 'The reservation does not hold that many pieces any more', 409);
  }
  return json(200, { eventId, sku, status: 'dry_run_ok' });
}

const ROUTES = {
  'GET /v1/products': (r, u, env) => listProducts(u, env),
  'GET /v1/reservations': (r, u, env) => listReservations(u, env),
  'POST /v1/reservations': (r, u, env, scope) => onlineEvent(r, u, env, scope, ['reserve', 'release']),
  'POST /v1/sales': (r, u, env, scope) => onlineEvent(r, u, env, scope, ['sale']),
};

async function api(request, url, env) {
  const allow = ['GET', 'POST'].filter((m) => ROUTES[`${m} ${url.pathname}`]).join(', ');
  if (!allow) return fail(404, 'not_found', 'Unknown path');
  const scope = await tokenScope(request, env);
  if (!scope) return fail(401, 'unauthorized', 'Missing or invalid bearer token', { 'WWW-Authenticate': 'Bearer' });
  const route = ROUTES[`${request.method} ${url.pathname}`];
  if (!route) return fail(405, 'method_not_allowed', `Use ${allow}`, { Allow: allow });
  return route(request, url, env, scope);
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
