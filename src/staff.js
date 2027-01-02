import { json, must, readJson, sha256, secretMatches, recordSale, ammanDay } from './util.js';
import { photoStore, imageType } from './photos.js';

const COOKIE = '__Host-session';
const ROLE = { viewer: 1, staff: 2, admin: 3 };
const OWNER = 'المدير';
const REQ = /^[A-Za-z0-9-]{8,64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PHOTO = /^[0-9a-f]{32}$/;
const now = () => new Date().toISOString();
const text = (v, max) => { must(v == null || typeof v === 'string', 'invalid_text', 'Expected text'); return (v ?? '').trim().slice(0, max); };
const randomHex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
// 20 characters from 32 unambiguous symbols: 100 random bits, so a fast hash is enough.
const newCode = () => [...crypto.getRandomValues(new Uint8Array(20))].map((b) => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b & 31]).join('').replace(/.{5}(?=.)/g, '$&-');

/* ---------- Accounts ---------- */
async function login(request, env) {
  const code = text((await readJson(request, 1000)).code, 200);
  let userId = null, days = 0.5;
  if (!(await secretMatches(code, env.ADMIN_CODE, 24))) {
    const user = await env.DB.prepare('SELECT id FROM users WHERE code_hash = ? AND active = 1')
      .bind(await sha256(code.toUpperCase().replace(/[^A-Z0-9]/g, ''))).first();
    must(user, 'bad_code', 'رمز الدخول غلط أو موقوف', 401);
    userId = user.id; days = 60;
  }
  const token = randomHex(32);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now()),
    env.DB.prepare('INSERT INTO sessions VALUES (?, ?, ?)').bind(await sha256(token), userId, new Date(Date.now() + days * 864e5).toISOString()),
  ]);
  return json(200, { ok: true }, { 'Set-Cookie': `${COOKIE}=${token}; Path=/; Max-Age=${days * 86400}; Secure; HttpOnly; SameSite=Strict` });
}

const sessionToken = (request) => /(?:^|;\s*)__Host-session=([0-9a-f]{64})/.exec(request.headers.get('Cookie') ?? '')?.[1];

async function currentUser(request, env) {
  const token = sessionToken(request);
  const row = token && await env.DB.prepare(
    `SELECT s.user_id, u.name, u.role FROM sessions s LEFT JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ? AND (s.user_id IS NULL OR u.active = 1)`,
  ).bind(await sha256(token), now()).first();
  must(row, 'signed_out', 'سجّلي الدخول', 401);
  return row.user_id === null ? { name: OWNER, role: 'admin' } : { name: row.name, role: row.role };
}

async function logout(request, env) {
  const token = sessionToken(request);
  if (token) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(token)).run();
  return json(200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Strict` });
}

const audit = (env, user, action, target, before, after) =>
  env.DB.prepare('INSERT INTO audit_log (action, target, before, after, actor, at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(action, target, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, user.name, now());

async function listUsers(env) {
  const { results } = await env.DB.prepare('SELECT id, name, role, active, created_at AS createdAt FROM users ORDER BY active DESC, name').all();
  return json(200, { users: results });
}

async function saveUser(request, env, user) {
  const b = await readJson(request, 2000);
  if (b.id === undefined) {
    const name = text(b.name, 40);
    must(name && name !== OWNER && ROLE[b.role], 'invalid_user', 'اكتبي الاسم واختاري الصلاحية');
    must(!(await env.DB.prepare('SELECT 1 FROM users WHERE name = ?').bind(name).first()), 'name_taken', 'الاسم مستخدم', 409);
    const code = newCode();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO users (name, role, code_hash, created_at) VALUES (?, ?, ?, ?)').bind(name, b.role, await sha256(code.replaceAll('-', '')), now()),
      audit(env, user, 'user_added', name, null, { role: b.role }),
    ]);
    return json(200, { code });
  }
  const old = await env.DB.prepare('SELECT id, name, role, active FROM users WHERE id = ?').bind(Number(b.id) || 0).first();
  must(old, 'unknown_user', 'الحساب مش موجود', 404);
  const role = b.role ?? old.role, active = b.active === undefined ? old.active : b.active ? 1 : 0;
  must(ROLE[role], 'invalid_user', 'صلاحية غير معروفة');
  const code = b.newCode === true ? newCode() : null;
  const steps = [
    env.DB.prepare('UPDATE users SET role = ?, active = ? WHERE id = ?').bind(role, active, old.id),
    audit(env, user, code ? 'user_code_reset' : 'user_changed', old.name, { role: old.role, active: old.active }, { role, active }),
  ];
  if (code) steps.push(env.DB.prepare('UPDATE users SET code_hash = ? WHERE id = ?').bind(await sha256(code.replaceAll('-', '')), old.id));
  if (code || !active) steps.push(env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(old.id));
  await env.DB.batch(steps);
  return json(200, { code });
}

/* ---------- Reading ---------- */
async function state(url, env) {
  let since = Number(url.searchParams.get('since')) || 0;
  const epoch = Number(url.searchParams.get('epoch')) || 0;
  // Most polls find nothing new; answer those by reading one row.
  const meta = await env.DB.prepare('SELECT rev, epoch FROM meta').first();
  if (meta.epoch === epoch && meta.rev === since) return json(200, { rev: since, epoch, full: false, products: [], sales: [], colorPhotos: [] });
  if (meta.epoch !== epoch) since = 0;
  const [m, models, variants, sales, photos] = (await env.DB.batch([
    env.DB.prepare('SELECT rev, epoch FROM meta'),
    env.DB.prepare('SELECT * FROM models WHERE rev > ?').bind(since),
    env.DB.prepare('SELECT * FROM variants WHERE model IN (SELECT model FROM models WHERE rev > ?)').bind(since),
    env.DB.prepare('SELECT s.*, v.model, v.color_code, v.color, v.size FROM sales s JOIN variants v ON v.sku = s.sku WHERE s.rev > ?').bind(since),
    env.DB.prepare('SELECT data FROM color_photos WHERE rev > ?').bind(since),
  ])).map((r) => r.results);
  const products = new Map(models.map((r) => [r.model, {
    model: r.model, name: r.name, cat: r.category, fabric: r.fabric, price: r.price, salePrice: r.sale_price, notes: r.notes,
    photos: JSON.parse(r.photos), colors: JSON.parse(r.colors), sizes: JSON.parse(r.sizes), sizeSet: r.size_set,
    qty: {}, stock: {}, reserved: {}, skus: {}, by: r.created_by, createdAt: r.created_at, createdDay: r.created_day, updatedAt: r.updated_at, updatedBy: r.updated_by,
  }]));
  for (const v of variants) {
    const p = products.get(v.model), k = `${v.color_code}|${v.size}`;
    p.qty[k] = v.received; p.stock[k] = v.quantity; p.reserved[k] = v.reserved; p.skus[k] = v.sku;
  }
  return json(200, {
    rev: m[0].rev, epoch: m[0].epoch, full: since === 0, products: [...products.values()],
    sales: sales.map((s) => ({
      id: s.id, model: s.model, sku: s.sku, color: s.color_code, colorName: s.color, size: s.size, qty: s.quantity - s.returned,
      soldQty: s.quantity, returned: s.returned, cancelled: !!s.cancelled, channel: s.channel, date: s.day, by: s.actor, at: s.at, unitPrice: s.unit_price, listPrice: s.list_price,
    })),
    colorPhotos: photos.map((r) => JSON.parse(r.data)),
  });
}

async function history(url, env) {
  const before = Number(url.searchParams.get('before')) || Number.MAX_SAFE_INTEGER;
  const q = `%${text(url.searchParams.get('q'), 60).replace(/[\\%_]/g, '\\$&')}%`;
  const sql = url.pathname === '/staff/audit'
    ? "SELECT * FROM audit_log WHERE id < ? AND target LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT 100"
    : "SELECT * FROM stock_movements WHERE id < ? AND sku LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT 100";
  return json(200, { items: (await env.DB.prepare(sql).bind(before, q).all()).results });
}

/* ---------- Models ---------- */
function readModel(b) {
  const m = { name: text(b.name, 200), category: text(b.cat, 100), fabric: text(b.fabric, 100), notes: text(b.notes, 2000), sizeSet: text(b.sizeSet, 30) || 'custom' };
  must(m.name && m.category && m.fabric, 'missing_fields', 'عبّي الاسم والقسم ونوع القماش');
  const price = (v) => { if (v == null || v === '') return null; const n = Number(v); must(Number.isFinite(n) && n > 0 && n < 1e6, 'invalid_price', 'السعر لازم يكون رقم أكبر من صفر'); return n; };
  m.price = price(b.price); m.salePrice = price(b.salePrice);
  must(m.salePrice === null || (m.price !== null && m.salePrice < m.price), 'invalid_sale_price', 'سعر الخصم لازم يكون أقل من السعر الأصلي');
  m.photos = {};
  for (const [side, id] of Object.entries(b.photos ?? {})) {
    must(/^(front|back|side1?|side2)$/.test(side) && PHOTO.test(id), 'invalid_photo', 'صورة غير صالحة');
    m.photos[side] = id;
  }
  must(Array.isArray(b.colors) && b.colors.length >= 1 && b.colors.length <= 60, 'invalid_colors', 'اختاري لون واحد على الأقل');
  m.colors = b.colors.map((c) => {
    const o = { name: text(c?.name, 60), code: c?.code, custom: !!c?.custom };
    must(o.name && /^[A-Z0-9]{1,6}$/.test(o.code), 'invalid_colors', 'لون غير صالح');
    return o;
  });
  must(Array.isArray(b.sizes) && b.sizes.length >= 1 && b.sizes.length <= 30 && b.sizes.every((s) => typeof s === 'string' && /^[A-Za-z0-9+.]{1,10}$/.test(s)), 'invalid_sizes', 'اختاري مقاس واحد على الأقل');
  m.sizes = b.sizes;
  must(new Set(m.colors.map((c) => c.code)).size === m.colors.length && new Set(m.sizes).size === m.sizes.length, 'duplicate_variant', 'في لون أو مقاس مكرر');
  return m;
}

const snapshot = (m) => ({ name: m.name, category: m.category, fabric: m.fabric, price: m.price, salePrice: m.salePrice, notes: m.notes, photos: m.photos, colors: m.colors.map((c) => c.name), sizes: m.sizes });

async function saveModel(request, env, user) {
  const b = await readJson(request, 60000);
  must(REQ.test(b.requestId), 'invalid_request_id', 'requestId is required');
  const m = readModel(b);
  // Stock is changed by the difference from what the page showed, so a sale made
  // meanwhile is never overwritten.
  const count = (v) => { const n = v === '' || v == null ? 0 : Number(v); must(Number.isInteger(n) && n >= 0 && n <= 100000, 'invalid_quantity', 'العدد لازم يكون رقم صحيح'); return n; };
  const deltas = m.colors.flatMap((c) => m.sizes.map((s) => ({ code: c.code, color: c.name, size: s, delta: count(b.qty?.[`${c.code}|${s}`]) - count(b.base?.[`${c.code}|${s}`]) })));

  const editing = typeof b.model === 'string' && b.model !== '';
  const done = () => env.DB.prepare(
    `SELECT target FROM audit_log WHERE action IN ('model_added', 'model_changed') AND json_extract(after, '$.requestId') = ?`).bind(b.requestId).first();
  const repeated = await done();
  if (repeated) return json(200, { model: repeated.target });
  const old = editing ? await env.DB.prepare('SELECT * FROM models WHERE model = ?').bind(b.model).first() : null;
  must(!editing || old, 'unknown_model', 'الموديل مش موجود', 404);

  for (let attempt = 0; ; attempt++) {
    let model = b.model;
    if (!editing) {
      const last = await env.DB.prepare("SELECT MAX(CAST(SUBSTR(model, 4) AS INTEGER)) AS n FROM models WHERE model LIKE 'DN-%'").first();
      model = 'DN-' + String((last.n ?? 0) + 1).padStart(4, '0');
    }
    const rows = JSON.stringify(deltas.map((d) => ({ ...d, sku: `${model}-${d.code}-${d.size}` })));
    const at = now();
    const values = [m.name, m.category, m.fabric, m.price, m.salePrice, m.notes, JSON.stringify(m.photos), JSON.stringify(m.colors), JSON.stringify(m.sizes), m.sizeSet, user.name, at];
    const before = old && snapshot({ ...old, salePrice: old.sale_price, photos: JSON.parse(old.photos), colors: JSON.parse(old.colors), sizes: JSON.parse(old.sizes) });
    try {
      await env.DB.batch([
        editing
          ? env.DB.prepare('UPDATE models SET name=?, category=?, fabric=?, price=?, sale_price=?, notes=?, photos=?, colors=?, sizes=?, size_set=?, updated_by=?, updated_at=? WHERE model=?').bind(...values, model)
          : env.DB.prepare(`INSERT INTO models (name, category, fabric, price, sale_price, notes, photos, colors, sizes, size_set, updated_by, updated_at, model, request_id, created_by, created_at, created_day)
              VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?11, ?12, ?15)`).bind(...values, model, b.requestId, ammanDay()),
        env.DB.prepare(`INSERT INTO variants (sku, model, color_code, color, size)
            SELECT value ->> 'sku', ?1, value ->> 'code', value ->> 'color', value ->> 'size' FROM json_each(?2) WHERE true
            ON CONFLICT (sku) DO UPDATE SET color = excluded.color, active = 1`).bind(model, rows),
        env.DB.prepare(`INSERT INTO stock_adjustments (id, sku, kind, delta, actor, at)
            SELECT ?1 || ':' || (value ->> 'sku'), value ->> 'sku', 'adjust', value ->> 'delta', ?2, ?3 FROM json_each(?4) WHERE value ->> 'delta' <> 0`).bind(b.requestId, user.name, at, rows),
        env.DB.prepare(`UPDATE variants SET active = 0 WHERE model = ?1 AND active = 1 AND sku NOT IN (SELECT value ->> 'sku' FROM json_each(?2))`).bind(model, rows),
        env.DB.prepare('UPDATE meta SET rev = rev + 1, live = 1'),
        env.DB.prepare('UPDATE models SET rev = (SELECT rev FROM meta) WHERE model = ?').bind(model),
        audit(env, user, editing ? 'model_changed' : 'model_added', model, before, { ...snapshot(m), requestId: b.requestId }),
      ]);
      return json(200, { model });
    } catch (e) {
      const msg = String(e?.message);
      // Two people added a model at once, or this request arrived twice.
      if (/UNIQUE/.test(msg)) {
        const twin = await done();
        if (twin) return json(200, { model: twin.target });
        if (!editing && attempt < 5) continue;
      }
      must(!/active = 1 OR/.test(msg), 'removed_has_stock', 'في قطع ضايلة من لون أو مقاس شلتيه. صفّري كميته أول.', 409);
      must(!/CHECK[^]*reserved/.test(msg), 'reserved_stock', 'في قطع محجوزة لطلبات أونلاين. الكمية ما بتنزل تحت المحجوز.', 409);
      must(!/CHECK/.test(msg), 'negative_stock', 'الكمية الجديدة أقل من اللي انباع. المخزون ما بصير بالسالب.', 409);
      throw e;
    }
  }
}

async function saveColorPhoto(request, env, user) {
  const b = await readJson(request, 5000);
  const row = await env.DB.prepare('SELECT colors FROM models WHERE model = ?').bind(String(b.model)).first();
  const color = row && JSON.parse(row.colors).find((c) => c.code === b.code);
  must(color, 'unknown_color', 'اللون مش موجود بالموديل', 404);
  must(PHOTO.test(b.photo) && await photoStore(env, b.photo).has(b.photo), 'invalid_photo', 'الصورة ما انرفعت');
  const name = text(b.confirmedName, 60);
  must(name, 'missing_name', 'اختاري اسم اللون');
  const saved = await env.DB.prepare('SELECT data FROM color_photos WHERE model = ? AND code = ?').bind(b.model, b.code).first();
  const old = saved && JSON.parse(saved.data);
  const prev = old?.photo ? [{ photo: old.photo, confirmedName: old.confirmedName, by: old.by, at: old.at }, ...(old.prev ?? [])] : [];
  const rec = { model: b.model, code: b.code, variantName: color.name, photo: b.photo, confirmed: true, confirmedName: name, auto: b.auto ?? null, mismatch: name !== color.name, by: user.name, at: now(), prev };
  await env.DB.batch([
    env.DB.prepare('UPDATE meta SET rev = rev + 1, live = 1'),
    env.DB.prepare(`INSERT INTO color_photos VALUES (?, ?, ?, (SELECT rev FROM meta))
      ON CONFLICT (model, code) DO UPDATE SET data = excluded.data, rev = excluded.rev`).bind(b.model, b.code, JSON.stringify(rec)),
    audit(env, user, 'color_photo', `${b.model}-${b.code}`, old && { photo: old.photo, confirmedName: old.confirmedName }, { photo: rec.photo, confirmedName: name }),
  ]);
  return json(200, rec);
}

/* ---------- Sales and returns ---------- */
async function addSale(request, env, user) {
  const { id, sku, quantity, date } = await readJson(request, 2000);
  must(REQ.test(id), 'invalid_request_id', 'id is required');
  must(typeof sku === 'string' && Number.isInteger(quantity) && quantity >= 1 && quantity <= 1000, 'invalid_sale', 'اختاري القطعة والعدد');
  must(DAY.test(date) && !Number.isNaN(Date.parse(date)) && date <= ammanDay(), 'invalid_date', 'التاريخ مش صحيح');
  if (!(await recordSale(env, { id, sku, quantity, day: date, actor: user.name }))) {
    const same = await env.DB.prepare('SELECT sku, quantity FROM sales WHERE id = ?').bind(id).first();
    must(!same || (same.sku === sku && same.quantity === quantity), 'idempotency_conflict', 'رقم العملية مستخدم', 409);
    must(same, 'insufficient_stock', 'المتاح ما بكفي', 409);
  }
  return json(200, { ok: true });
}

async function addReturn(request, env, user) {
  const { id, saleId, kind, quantity, note } = await readJson(request, 2000);
  must(REQ.test(id) && typeof saleId === 'string' && ['return', 'cancel'].includes(kind), 'invalid_return', 'طلب غير صالح');
  must(kind === 'cancel' || (Number.isInteger(quantity) && quantity >= 1), 'invalid_quantity', 'العدد مش صحيح');
  const { results } = await env.DB.prepare(
    `INSERT INTO sale_returns (id, sale_id, kind, quantity, note, actor, at)
     SELECT ?1, id, ?3, COALESCE(?4, quantity - returned), ?5, ?6, ?7 FROM sales
     WHERE id = ?2 AND quantity - returned >= COALESCE(?4, 1) AND (?3 = 'return' OR channel <> 'online')
     ON CONFLICT DO NOTHING RETURNING id`,
  ).bind(id, saleId, kind, kind === 'cancel' ? null : quantity, text(note, 300), user.name, now()).all();
  if (!results.length) {
    const same = await env.DB.prepare('SELECT 1 FROM sale_returns WHERE id = ? AND sale_id = ?').bind(id, saleId).first();
    must(same, 'nothing_to_return', 'ما في كمية ترجع من هالبيعة', 409);
  }
  return json(200, { ok: true });
}

/* ---------- Photos ---------- */
// Body: the thumbnail followed by the original; X-Thumb-Length says where to cut.
async function addPhoto(request, env, id = randomHex(16)) {
  const body = await request.arrayBuffer();
  const cut = Number(request.headers.get('X-Thumb-Length'));
  must(Number.isInteger(cut) && cut > 0 && cut <= 300_000 && body.byteLength > cut && body.byteLength <= 25_000_000, 'invalid_photo', 'الصورة كبيرة زيادة أو غير صالحة');
  const thumb = body.slice(0, cut), photo = body.slice(cut), type = imageType(photo);
  must(type && imageType(thumb) === 'image/jpeg', 'invalid_photo', 'الملف مش صورة');
  must(await photoStore(env, id).add(id, type, photo, thumb), 'try_again', 'جربي كمان مرة', 409);
  return json(200, { id });
}

// Photos the inventory refers to that have not been copied from the old page yet.
async function missingPhotos(env) {
  const { results } = await env.DB.prepare(
    `SELECT m.model, p.key AS side, p.value AS id FROM models m, json_each(m.photos) p
     UNION ALL SELECT model, 'color-' || code, data ->> 'photo' FROM color_photos`).all();
  const shards = Map.groupBy(results, (r) => r.id[0]);
  const lists = await Promise.all([...shards.values()].map((rows) => photoStore(env, rows[0].id).missing(rows.map((r) => r.id))));
  const missing = new Set(lists.flat());
  return results.filter((r) => missing.has(r.id));
}

async function importPhoto(request, env) {
  const id = request.headers.get('X-Photo-Id');
  must((await missingPhotos(env)).some((r) => r.id === id), 'not_missing', 'الصورة موجودة أو مش مطلوبة', 409);
  return addPhoto(request, env, id);
}

export async function blob(request, url, env) {
  must(request.method === 'GET', 'method_not_allowed', 'Use GET', 405);
  await currentUser(request, env);
  const id = url.pathname.slice('/_blob/'.length);
  must(PHOTO.test(id), 'not_found', 'Unknown photo', 404);
  const store = photoStore(env, id);
  const found = url.searchParams.has('thumb') ? { type: 'image/jpeg', data: await store.thumb(id) } : await store.read(id);
  must(found?.data, 'not_found', 'Unknown photo', 404);
  return new Response(found.data, { headers: { 'Content-Type': found.type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=31536000, immutable' } });
}

/* ---------- Routes: [minimum role, handler, changes stock data] ---------- */
const ROUTES = {
  'GET /staff/me': ['viewer', (r, u, env, user) => json(200, { ...user, writable: env.STAFF_WRITES_ENABLED === 'true' && ROLE[user.role] >= ROLE.staff, stage: env.STAGE })],
  'GET /staff/state': ['viewer', (r, u, env) => state(u, env)],
  'GET /staff/movements': ['viewer', (r, u, env) => history(u, env)],
  'GET /staff/audit': ['admin', (r, u, env) => history(u, env)],
  'GET /staff/users': ['admin', (r, u, env) => listUsers(env)],
  'POST /staff/users': ['admin', (r, u, env, user) => saveUser(r, env, user)],
  'GET /staff/missing-photos': ['admin', async (r, u, env) => json(200, { missing: await missingPhotos(env) })],
  'POST /staff/import-photo': ['admin', (r, u, env) => importPhoto(r, env)],
  'POST /staff/models': ['staff', (r, u, env, user) => saveModel(r, env, user), true],
  'POST /staff/color-photos': ['staff', (r, u, env, user) => saveColorPhoto(r, env, user), true],
  'POST /staff/sales': ['staff', (r, u, env, user) => addSale(r, env, user), true],
  'POST /staff/returns': ['staff', (r, u, env, user) => addReturn(r, env, user), true],
  'POST /staff/photos': ['staff', (r, u, env) => addPhoto(r, env), true],
};

export async function staff(request, url, env) {
  // The session cookie is SameSite=Strict; this also refuses any cross-site form or script.
  if (request.method !== 'GET') must(request.headers.get('Origin') === url.origin, 'bad_origin', 'Cross-site request refused', 403);
  const path = `${request.method} ${url.pathname}`;
  if (path === 'POST /staff/login') return login(request, env);
  if (path === 'POST /staff/logout') return logout(request, env);
  const route = ROUTES[path];
  must(route, 'not_found', 'Unknown path', 404);
  const [role, handler, changesData] = route;
  const user = await currentUser(request, env);
  must(ROLE[user.role] >= ROLE[role], 'forbidden', 'ما عندك صلاحية لهالعملية', 403);
  must(!changesData || env.STAFF_WRITES_ENABLED === 'true', 'read_only', 'الصفحة للمعاينة بس. سجّلوا على صفحة الجرد القديمة.', 503);
  return handler(request, url, env, user);
}
