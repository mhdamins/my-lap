const ID = /^[\x21-\x7e]{1,200}$/;
const MAX_BODY = 4096;

const json = (status, body, headers = {}) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
const fail = (status, error, message, headers) => json(status, { error, message }, headers);

const digest = async (s) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));

async function authorized(request, env) {
  // Fail closed when the secret is missing or too weak.
  if (!env.API_TOKEN || env.API_TOKEN.length < 32) return false;
  const given = /^Bearer (\S+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (!given) return false;
  const [a, b] = await Promise.all([digest(given), digest(env.API_TOKEN)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function listProducts(url, env) {
  const limit = Number(url.searchParams.get('limit') ?? 200);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
    return fail(400, 'invalid_limit', 'limit must be an integer from 1 to 1000');
  const { results } = await env.DB.prepare(
    `SELECT sku, model, name, category, color_code AS colorCode, color, size,
            price, sale_price AS salePrice, quantity
     FROM variants WHERE sku > ? ORDER BY sku LIMIT ?`,
  ).bind(url.searchParams.get('cursor') ?? '', limit + 1).all();
  const items = results.slice(0, limit);
  return json(200, {
    currency: 'JOD',
    items,
    nextCursor: results.length > limit ? items.at(-1).sku : null,
  });
}

// Returns a response if this event or key was already used, otherwise null.
async function replay(env, key, { eventId, sku, quantity }) {
  const { results } = await env.DB.prepare(
    'SELECT * FROM sale_events WHERE event_id = ? OR idempotency_key = ?',
  ).bind(eventId, key).all();
  if (!results.length) return null;
  const same = results.every(
    (r) => r.event_id === eventId && r.sku === sku && r.quantity === quantity,
  );
  return same
    ? json(200, { eventId, sku, status: 'already_deducted' })
    : fail(409, 'idempotency_conflict', 'eventId or Idempotency-Key was already used for a different sale');
}

async function createSale(request, url, env) {
  const key = request.headers.get('Idempotency-Key') ?? '';
  if (!ID.test(key)) return fail(400, 'invalid_idempotency_key', 'Idempotency-Key header is required (1-200 visible ASCII characters)');

  const text = await request.text();
  if (text.length > MAX_BODY) return fail(413, 'body_too_large', 'Body is too large');
  let body;
  try { body = JSON.parse(text); } catch { return fail(400, 'invalid_json', 'Body must be valid JSON'); }

  const { eventId, sku, quantity, action } = body ?? {};
  if (typeof eventId !== 'string' || !ID.test(eventId)) return fail(400, 'invalid_event_id', 'eventId must be a string of 1-200 visible ASCII characters');
  if (typeof sku !== 'string' || !ID.test(sku)) return fail(400, 'invalid_sku', 'sku must be a non-empty string');
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) return fail(400, 'invalid_quantity', 'quantity must be an integer from 1 to 1000');
  if (action !== 'sale') return fail(400, 'invalid_action', 'action must be "sale"');

  const dryRunParam = url.searchParams.get('dryRun');
  if (dryRunParam !== null && dryRunParam !== 'true') return fail(400, 'invalid_dry_run', 'dryRun, when sent, must be "true"');
  const dryRun = dryRunParam === 'true';
  if (!dryRun && env.DEDUCTIONS_ENABLED !== 'true')
    return fail(503, 'deductions_disabled', 'Real deductions are switched off. Use ?dryRun=true to test');

  const sale = { eventId, sku, quantity };
  const earlier = await replay(env, key, sale);
  if (earlier) return earlier;

  if (!dryRun) {
    // The stock check, event record and deduction (by trigger) are one statement,
    // so concurrent requests cannot oversell or deduct twice.
    const { results } = await env.DB.prepare(
      `INSERT INTO sale_events (event_id, idempotency_key, sku, quantity)
       SELECT ?1, ?2, sku, ?4 FROM variants WHERE sku = ?3 AND quantity >= ?4
       ON CONFLICT DO NOTHING RETURNING event_id`,
    ).bind(eventId, key, sku, quantity).all();
    if (results.length) return json(200, { eventId, sku, status: 'deducted' });
    const raced = await replay(env, key, sale);
    if (raced) return raced;
  }

  const variant = await env.DB.prepare('SELECT quantity FROM variants WHERE sku = ?').bind(sku).first();
  if (!variant) return fail(404, 'unknown_sku', 'sku does not exist');
  if (!dryRun || variant.quantity < quantity)
    return fail(409, 'insufficient_stock', 'Not enough stock for this sale');
  return json(200, { eventId, sku, status: 'dry_run_ok' });
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1')
        return fail(400, 'https_required', 'Use HTTPS');
      const route = { '/v1/products': 'GET', '/v1/sales': 'POST' }[url.pathname];
      if (!route) return fail(404, 'not_found', 'Unknown path');
      if (!(await authorized(request, env)))
        return fail(401, 'unauthorized', 'Missing or invalid bearer token', { 'WWW-Authenticate': 'Bearer' });
      if (request.method !== route) return fail(405, 'method_not_allowed', `Use ${route}`, { Allow: route });
      return route === 'GET' ? await listProducts(url, env) : await createSale(request, url, env);
    } catch (e) {
      console.error(e);
      return fail(500, 'internal_error', 'Unexpected error. It is safe to retry with the same Idempotency-Key');
    }
  },
};
