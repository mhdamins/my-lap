# my-lap

## Danat inventory

A Cloudflare Worker that serves the staff inventory page and the sales API for the online order system. Both read and change the same D1 database, so stock has one count.

| | Address | State |
| --- | --- | --- |
| Production | `https://inventory-api.inventory-b0e56fa0.workers.dev` | Live for staff since 2 January 2027. Online deductions are off, so the API can only read and do dry runs |
| Staging | `https://inventory-api-staging.inventory-b0e56fa0.workers.dev` | Separate database for rehearsals; sales are deducted there |

The old page (a Claude artifact) is kept as an archive. Do not record anything there.

### API

This describes production (commit `4bf6e7e`). This branch also holds the proposed reservations, which change the sales request and run on staging only: see [docs/online-reservations.md](docs/online-reservations.md).

**Do not deploy this branch to production until `0003_reservations.sql` has been applied there.** To change a production setting before then, deploy from `4bf6e7e`.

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
node scripts/sandbox.js -- <command> # runs a client's own tests against the real Worker, locally
npx wrangler deploy --env staging
npx wrangler deploy --env=""         # production
```

### Turning on online deductions

Follow the activation order in [docs/online-reservations.md](docs/online-reservations.md).

Change these settings in `wrangler.jsonc`, not in the dashboard: the next deploy overwrites dashboard edits.

### Going back

Set `STAFF_WRITES_ENABLED` to `"false"` and `STAGE` to `"preview"`, then deploy. Nothing is deleted. Anything recorded here must then be entered on the old page by hand from the movement log.

Never run an import on production again. `scripts/build-import.js` and `scripts/compare.js` were for the move from the old page.
