// Runs a command against the real Worker with made-up stock, then reports what the Worker recorded.
// Usage: node scripts/sandbox.js [--lose-replies] [--deductions-off] -- <command> [args...]
//
// Everything is local and in memory: no Cloudflare account, no real data, 127.0.0.1 only.
// The command gets these variables. The tokens are random, last for one run and are never printed or saved.
//   SANDBOX_URL         base URL of the Worker
//   DANAT_STOCK_TOKEN   sale token (replaces any value already set)
//   SANDBOX_ADMIN_CODE  sign-in code for staff requests, to sell from the shop during a test
// --lose-replies: the first accepted reply to each change is cut off after the Worker saved it, so the client must retry.
// --deductions-off: real changes get 503, as in production today.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { start } from '../test/helpers.js';

const cut = process.argv.indexOf('--');
const [flags, command] = cut < 0 ? [[], []] : [process.argv.slice(2, cut), process.argv.slice(cut + 1)];
if (!command.length || flags.some((f) => !['--lose-replies', '--deductions-off'].includes(f))) {
  console.error('Usage: node scripts/sandbox.js [--lose-replies] [--deductions-off] -- <command> [args...]');
  process.exit(2);
}

// TEST-0001: one piece of each SKU. TEST-0002: five of each.
const product = (model, count) => {
  const colors = [['BLK', 'Black'], ['RED', 'Red'], ['NVY', 'Navy']].map(([code, name]) => ({ code, name })), sizes = ['1', '2'];
  const keys = colors.flatMap((c) => sizes.map((s) => [`${c.code}|${s}`, `${model}-${c.code}-${s}`]));
  return { model, name: 'Made-up product', cat: 'Test', fabric: 'Test', price: 20, photos: {}, by: 'Test', createdAt: '2027-01-01T00:00:00Z', createdDay: '2027-01-01',
    colors, sizes, qty: Object.fromEntries(keys.map(([k]) => [k, count])), skus: Object.fromEntries(keys) };
};

const token = randomBytes(32).toString('hex'), admin = randomBytes(32).toString('hex');
const t = await start({ API_TOKEN: token, API_READ_TOKEN: '', ADMIN_CODE: admin, DEDUCTIONS_ENABLED: String(!flags.includes('--deductions-off')) });
await t.load([[product('TEST-0001', 1), product('TEST-0002', 5)], [], [], []]);

const seen = {}, lost = new Set();
const server = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const { host, connection, 'transfer-encoding': _, ...headers } = req.headers;
    const r = await t.mf.dispatchFetch(url + req.url, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined });
    const body = Buffer.from(await r.arrayBuffer());
    const { pathname, searchParams } = new URL(req.url, url);
    const dry = searchParams.has('dryRun'), key = headers['idempotency-key'];
    const status = (() => { try { const b = JSON.parse(body); return b.status ?? b.error ?? ''; } catch { return ''; } })();
    const lose = flags.includes('--lose-replies') && req.method === 'POST' && pathname.startsWith('/v1/') && !dry && r.ok && !lost.has(key);
    const line = [req.method, pathname + (dry ? '?dryRun' : ''), r.status, status, lose ? '(reply lost)' : ''].filter(Boolean).join(' ');
    seen[line] = (seen[line] ?? 0) + 1;
    if (lose) { lost.add(key); return req.socket.destroy(); }
    res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => !['content-length', 'content-encoding', 'transfer-encoding'].includes(k)))).end(body);
  } catch { res.writeHead(502).end(); }
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const url = `http://127.0.0.1:${server.address().port}`;

const child = spawn(command[0], command.slice(1), { stdio: 'inherit', env: { ...process.env, SANDBOX_URL: url, DANAT_STOCK_TOKEN: token, SANDBOX_ADMIN_CODE: admin } });
const code = await new Promise((ok) => { child.on('error', (e) => { console.error(e.message); ok(127); }); child.on('exit', (c) => ok(c ?? 1)); });

const rows = async (sql) => (await t.db.prepare(sql).all()).results;
console.log('\n=== What the Worker recorded ===\nRequests:');
for (const [line, n] of Object.entries(seen)) console.log(`  ${n} x ${line}`);
console.log('Changed SKUs (on hand / reserved / available):');
for (const v of await rows('SELECT * FROM variants WHERE sku IN (SELECT sku FROM online_events UNION SELECT sku FROM sales)'))
  console.log(`  ${v.sku}  received ${v.received}  ${v.quantity} / ${v.reserved} / ${v.quantity - v.reserved}`);
console.log('Reservations (quantity / sold / released / open):');
for (const r of await rows('SELECT * FROM reservations ORDER BY at')) console.log(`  ${r.id}  ${r.sku}  ${r.quantity} / ${r.sold} / ${r.released} / ${r.quantity - r.sold - r.released}`);
const balanced = await t.balanced(), used = Object.keys(seen).some((l) => l.includes(' /v1/'));
console.log(`Stock, ledger and reservations agree: ${balanced ? 'yes' : 'NO'}`);
if (!used) console.log('NO REQUEST REACHED THE WORKER: the command did not use SANDBOX_URL.');
console.log(`Command exit code: ${code}`);
server.close(); server.closeAllConnections();
await t.mf.dispose();
process.exit(code || (balanced && used ? 0 : 1));
