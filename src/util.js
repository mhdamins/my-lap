export const json = (status, body, headers = {}) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
export const fail = (status, error, message, headers) => json(status, { error, message }, headers);

export class HttpError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
export const must = (ok, code, message, status = 400) => { if (!ok) throw new HttpError(status, code, message); };

export async function readJson(request, max) {
  const text = await request.text();
  must(text.length <= max, 'body_too_large', 'Body is too large', 413);
  let body;
  try { body = JSON.parse(text); } catch { must(false, 'invalid_json', 'Body must be valid JSON'); }
  must(body && typeof body === 'object' && !Array.isArray(body), 'invalid_json', 'Body must be a JSON object');
  return body;
}

export async function sha256(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Compares digests in constant time. A missing or short secret never matches.
export async function secretMatches(given, secret, minLength) {
  if (!secret || secret.length < minLength || !given) return false;
  const [a, b] = await Promise.all([sha256(given), sha256(secret)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Jordan is UTC+3 all year.
export const ammanDay = (now = Date.now()) => new Date(now + 3 * 3600e3).toISOString().slice(0, 10);

// Records a staff sale. The stock check, the sale and the deduction (by trigger) are one
// statement, so concurrent sales cannot oversell or take a piece reserved for an online order.
// Returns false when nothing was recorded: already used id or key, unknown SKU, or no stock.
export async function recordSale(env, { id, sku, quantity, day, actor }) {
  const { results } = await env.DB.prepare(
    `INSERT INTO sales (id, channel, sku, quantity, day, unit_price, list_price, actor, at)
     SELECT ?1, 'staff', v.sku, ?3, ?4, COALESCE(m.sale_price, m.price), m.price, ?5, ?6
     FROM variants v JOIN models m ON m.model = v.model
     WHERE v.sku = ?2 AND v.active = 1 AND v.quantity - v.reserved >= ?3
     ON CONFLICT DO NOTHING RETURNING id`,
  ).bind(id, sku, quantity, day, actor, new Date().toISOString()).all();
  return results.length === 1;
}
