# my-lap

## Danat inventory

A Cloudflare Worker that serves the staff inventory page and the sales API for the online order system. Both read and change the same D1 database, so stock has one count.

| | Address | State |
| --- | --- | --- |
| Production | `https://inventory-api.inventory-b0e56fa0.workers.dev` | Preview: the page and the API can read; nothing changes stock |
| Staging | `https://inventory-api-staging.inventory-b0e56fa0.workers.dev` | Separate database for rehearsals; sales are deducted there |

Staff still record sales on the old page (a Claude artifact) until the switch described below. The old page is kept as it is.

### API

Every request needs `Authorization: Bearer <token>` over HTTPS. Call it from a server, never from a browser.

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
- `?dryRun=true` checks everything, returns `dry_run_ok` and never writes. It works while real deductions are off.
- Returns and cancellations are recorded on the staff page, not through the API.

`GET /v1/products?limit=200&cursor=<nextCursor>` lists one item per SKU. Repeat until `nextCursor` is `null`. `limit` goes up to 1000. `?sku=<sku>` returns one SKU.

```json
{
  "currency": "JOD",
  "items": [
    { "sku": "DN-0001-OLV-1", "model": "DN-0001", "name": "Example", "category": "Example", "colorCode": "OLV", "color": "Olive", "size": "1", "price": 35, "salePrice": null, "quantity": 3 }
  ],
  "nextCursor": "DN-0001-OLV-1"
}
```

Errors look like `{ "error": "insufficient_stock", "message": "..." }`.

| Status | Meaning | Retry? |
| --- | --- | --- |
| 400, 404, 405, 413 | Invalid request or unknown SKU | No, fix the request |
| 401 | Wrong or missing token | No |
| 403 | A read-only token tried a real sale | No |
| 409 | `insufficient_stock` or `idempotency_conflict` | No, needs a person |
| 500 or timeout | Unknown outcome | Yes, with the same key |
| 503 | Real deductions are switched off | After they are enabled |

### Secrets

Set these in Cloudflare under Workers & Pages > `inventory-api` > Settings > Variables and Secrets, with type Secret, or with `npx wrangler secret put <NAME> --env=""`. Never commit them.

| Name | Length | Allows |
| --- | --- | --- |
| `API_TOKEN` | 32 or more | Listing products and recording sales. The order system stores the same value as `DANAT_STOCK_TOKEN` in its server secrets |
| `API_READ_TOKEN` (optional) | 32 or more | Listing products and dry runs only |
| `ADMIN_CODE` | 24 or more | The owner's sign-in on the page |

### Staff accounts

The owner signs in with `ADMIN_CODE` and creates accounts in the page's accounts tab. Each account has its own code, shown once.

| Role | Read | Sales, returns, edits, photos | Accounts and edit history |
| --- | --- | --- | --- |
| viewer | Yes | No | No |
| staff | Yes | Yes | No |
| admin | Yes | Yes | Yes |

The database refuses negative stock, and once the inventory is live it refuses to delete sales or movements.

### Development

```sh
npm ci
npm test                             # throwaway database, made-up products
npx wrangler deploy --env staging
npx wrangler deploy --env=""         # production
```

### Switching from the old page

1. The order system reads products and gets `dry_run_ok` from production.
2. Staff stop recording on the old page.
3. Export the old page's `products`, `sales`, `salePrices` and `colorPhotos` collections as JSON lines into `data/` (ignored by git, since this repository is public), then import and compare. The comparison must report 0 differences:

   ```sh
   node scripts/build-import.js data/products.jsonl data/sales.jsonl data/salePrices.jsonl data/colorPhotos.jsonl > data/import.sql
   npx wrangler d1 execute inventory --env="" --remote --file data/import.sql
   API_TOKEN=... node scripts/compare.js https://inventory-api.inventory-b0e56fa0.workers.dev data/products.jsonl data/sales.jsonl data/salePrices.jsonl data/colorPhotos.jsonl
   ```

4. If photos were added since the last copy, the accounts tab lists how many are missing and takes the old page's full ZIP download.
5. In `wrangler.jsonc` set production's `STAGE` to `"live"` and `STAFF_WRITES_ENABLED` to `"true"`, and deploy. Staff now use the new page.
6. Set `DEDUCTIONS_ENABLED` to `"true"` and deploy. Online sales are now deducted.

The first real change makes the inventory live, and the database then refuses another import.
