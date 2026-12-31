# my-lap

## Inventory API

A Cloudflare Worker with a D1 database. It receives sale deductions from the online order system and lists stock for matching.

Address: `https://inventory-api.inventory-b0e56fa0.workers.dev`

**Real deductions are off** (`DEDUCTIONS_ENABLED` is `"false"`). The original inventory lives inside a Claude artifact, whose database has no public HTTP endpoint, so this service holds a separate copy of the stock. Once deductions are on, it must be the only place stock is changed. Recording sales in both places makes the two counts drift apart.

### Requests

Every request needs `Authorization: Bearer <API_TOKEN>` over HTTPS.

`POST /v1/sales` also needs an `Idempotency-Key` header. Use `eventId` as the key.

```json
{ "eventId": "order-1001-line-1", "sku": "DN-0001-OLV-1", "quantity": 1, "action": "sale" }
```

Success is `200`:

```json
{ "eventId": "order-1001-line-1", "sku": "DN-0001-OLV-1", "status": "deducted" }
```

- A retry of the same sale returns `already_deducted` and changes nothing.
- An `eventId` covers one SKU, so give each order line its own.
- `?dryRun=true` checks everything, returns `dry_run_ok` and never writes.

`GET /v1/products?limit=200&cursor=<nextCursor>` lists one item per SKU with colour, size, price, sale price and remaining quantity. Repeat until `nextCursor` is `null`.

| Status | Meaning | Retry? |
| --- | --- | --- |
| 400, 404, 413 | Invalid request or unknown SKU | No, fix the request |
| 401 | Wrong or missing token | No |
| 409 | `insufficient_stock` or `idempotency_conflict` | No, needs a person |
| 500 or timeout | Unknown outcome | Yes, with the same key |
| 503 | Real deductions are switched off | After they are enabled |

### Setup

```sh
npm ci
npm test                                   # throwaway database, made-up products
npx wrangler login
npx wrangler d1 create inventory           # new account only; put the id in wrangler.jsonc
npx wrangler d1 migrations apply inventory --remote
npx wrangler deploy                        # prints the API address
openssl rand -hex 32                       # generate the token
npx wrangler secret put API_TOKEN          # paste it here; never commit it
```

The copy imported on 2026-12-31 goes stale as staff record sales. Just before switching over, empty `variants` and import again; a second import over existing rows fails on purpose. Export the artifact's `products`, `sales` and `salePrices` collections as JSON lines into `data/` (ignored by git, since this repository is public):

```sh
node scripts/build-import.js data/products.jsonl data/sales.jsonl data/salePrices.jsonl > data/import.sql
npx wrangler d1 execute inventory --remote --file data/import.sql
```

Set `DEDUCTIONS_ENABLED` to `"true"` in `wrangler.jsonc` and deploy again only when the counts match and staff sales go through this service too.
