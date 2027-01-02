# Online orders: reservations and sales

Status: **proposal, running on staging only.** Production still runs commit `4bf6e7e`, which has no reservations, and its online stock changes are off.

## Stock numbers

`GET /v1/products` returns three numbers per SKU:

| Field | Meaning |
| --- | --- |
| `quantity` | On hand: owned and not sold, including pieces with the courier |
| `reserved` | Held for online orders |
| `available` | `quantity - reserved`: what the shop or a new order can take |

Staff can only sell `available`. The database refuses `reserved` below 0 or above `quantity`.

## Operations

Send one event per order line, with `Authorization: Bearer <token>` and `Idempotency-Key: <eventId>`.

| When | Request | `quantity` | `reserved` | `available` |
| --- | --- | --- | --- | --- |
| Order confirmed, before the piece leaves | `POST /v1/reservations`, `action: "reserve"` | same | +n | -n |
| Customer paid for the piece and the order was settled | `POST /v1/sales`, `action: "sale"` | -n | -n | same |
| Shop physically received the piece back, or the order was cancelled before dispatch | `POST /v1/reservations`, `action: "release"` | same | -n | +n |
| Customer paid only the delivery fee | Send nothing | same | same | same |

```json
{ "eventId": "order-1001-line-1-reserve", "sku": "DN-0001-OLV-1", "quantity": 1, "action": "reserve" }
{ "eventId": "order-1001-line-1-sale", "reservationId": "order-1001-line-1-reserve", "sku": "DN-0001-OLV-1", "quantity": 1, "action": "sale" }
{ "eventId": "order-1001-line-1-release", "reservationId": "order-1001-line-1-reserve", "sku": "DN-0001-OLV-1", "quantity": 1, "action": "release" }
```

Success is `200` with `{ "eventId", "sku", "status" }`:

| Action | First time | Retry |
| --- | --- | --- |
| reserve | `reserved` | `already_reserved` |
| release | `released` | `already_released` |
| sale | `deducted` | `already_deducted` |

Rules:

- `reservationId` is the `eventId` of the reserve event. Every sale needs one.
- Every operation needs its own `eventId`. Save it before sending, and retry with the same one.
- Part of a line can be sold and the rest released: use the quantity of each part.
- Do not release when the courier reports a refusal. Release when the shop has the piece.
- A customer return after the sale is recorded on the staff page, which adds the piece back.
- `?dryRun=true` checks any of the three and never writes.
- `GET /v1/reservations` lists reservations that still hold stock, page by page, to compare with the orders that are out.

| Error | Meaning | Action |
| --- | --- | --- |
| 400 `reservation_required` | Sale or release without `reservationId` | Fix the request |
| 404 `unknown_reservation` | The reserve never arrived | Send the reserve, then retry |
| 409 `insufficient_stock` | Not enough available pieces | Do not dispatch; a person decides |
| 409 `reservation_closed` | Already sold or released | Do not retry; a person checks |
| 409 `reservation_mismatch` | The reservation is for another SKU | Fix the request |
| 409 `idempotency_conflict` | The `eventId` was used for something else | Fix the request |
| 500 or timeout | Unknown outcome | Retry with the same `eventId` |
| 503 `deductions_disabled` | Real changes are off | Retry after activation |

## Changes needed in the order system

1. Send `reserve` and wait for `reserved` before the piece goes to the courier.
2. Save the reserve `eventId` on each line, and send it as `reservationId`.
3. From activation, read `available` and stop subtracting local holds. Doing both counts a hold twice.
4. Add a per-line mark for how stock was handled: `manual`, `api` or `none`. Send nothing for `manual` lines.

A `sale` without `reservationId`, which production accepts in a dry run today, is refused once this version is deployed.

## Cutoff for existing orders

Nothing is migrated automatically. At an agreed time, a person puts each open or recent order line in one group:

| Line at the cutoff | Mark | At the cutoff | Later |
| --- | --- | --- | --- |
| Settled and recorded by staff | `manual` | Nothing | Returns on the staff page |
| With the courier, already recorded as a sale by staff | `manual` | Nothing | If it comes back: a return on the staff page |
| With the courier, not recorded | `api` | `reserve` | `sale` or `release` |
| Settled, not recorded | `manual` | Staff record it once on the page | Nothing |
| Cancelled and physically back, never recorded | `none` | Nothing | Nothing |
| New order | `api` | | The normal flow |

The server cannot tell that an API sale repeats one that staff typed by hand. In the rehearsal that mistake took two pieces for one order. The per-line mark is the only protection, so staff must stop recording online orders by hand at the cutoff.

## Joint test with the real Worker

Run the order system's own code against this Worker, not against a simulation of it.

### Stage 1: local, no shared secret

`scripts/sandbox.js` starts the same Worker code and database schema that staging runs, in Cloudflare's own local runtime, with made-up stock in memory. It then runs your command and reports what the Worker recorded. It needs Node 22 or later and access to GitHub and npm, but no Cloudflare account.

```sh
git clone --branch claude/happy-carson-d1cgiu https://github.com/mhdamins/my-lap.git
cd my-lap && npm ci
node scripts/sandbox.js -- sh -c 'cd ../orders && npm run test:stock'
node scripts/sandbox.js --lose-replies -- sh -c 'cd ../orders && npm run test:stock'
```

Replace `../orders` and `test:stock` with your folder and test command. The command receives:

| Variable | Use |
| --- | --- |
| `SANDBOX_URL` | Base URL, `http://127.0.0.1:<port>`. The order system must take its base URL from configuration |
| `DANAT_STOCK_TOKEN` | A random token for this run only. It is not printed or saved. Do not print it from your tests |
| `SANDBOX_ADMIN_CODE` | Staff sign-in, needed only to sell from the shop during a test |

Stock: one piece of each `TEST-0001-{BLK,RED,NVY}-{1,2}`, five of each `TEST-0002-{BLK,RED,NVY}-{1,2}`. Every run starts fresh.

`--lose-replies` cuts the first successful reply to each change after the Worker saved it, so the client has to retry with the same `eventId`. `--deductions-off` answers real changes with 503, as production does today.

Scenarios, each through the order system's own screens or handlers:

| # | Scenario | Expected from the Worker |
| --- | --- | --- |
| 1 | Dispatch A, B, C | 3 `reserved`; each SKU 1 / 1 / 0 |
| 2 | Settle A, then settle it again | One `deducted`; A 0 / 0 / 0 |
| 3 | Delivery fee only on B | No request |
| 4 | Courier reports B refused | No request; B stays 1 / 1 / 0 |
| 5 | Shop receives B, twice | One `released`; B 1 / 0 / 1 |
| 6 | C still out | C stays 1 / 1 / 0 and is the only open reservation |
| 7 | Dispatch a piece that is not available | 409; the order does not go out |
| 8 | Repeat 1 to 6 with `--lose-replies` | Same final stock; `already_*` answers |
| 9 | A line marked `manual` | No request |
| 10 | Two pieces on a line, one sold and one returned | One `deducted`, one `released`; the SKU ends at 4 / 0 / 4 |
| 11 | Run with `--deductions-off` | 503; the order is not marked reserved or settled |

Scenario 10 uses a `TEST-0002` SKU, which starts at 5 / 0 / 5. Levels are on hand / reserved / available.

### Stage 2: staging, over the internet

`https://inventory-api-staging.inventory-b0e56fa0.workers.dev` runs the same code on its own database. It proves the deployed order system can reach a deployed Worker. Use only its `DN-0062` and `DN-0063` test models. Its catalogue is a copy of real products, but the stock counts there are not real.

Its token is separate from production's. The owner creates a new random value and enters it in two places only: Cloudflare (`inventory-api-staging` > Settings > Variables and Secrets > `API_TOKEN`) and the secret store of a **test** deployment of the order system. Never use production's value there, and never point the live order system at staging.

## Activation order

1. The order system makes the changes above and passes both stages of the joint test.
2. Take a database backup, then apply `0003_reservations.sql` to production. It only adds tables, one column and triggers; the version now in production passes its tests on the migrated tables.
3. Deploy this version with `DEDUCTIONS_ENABLED` still `"false"`, and repeat the dry run.
4. At the cutoff, staff stop recording online orders by hand, and the list above is agreed.
5. Set `DEDUCTIONS_ENABLED` to `"true"` and deploy.
6. Send the `reserve` events for lines that are with the courier, then compare `GET /v1/reservations` with the list before taking new orders.

To stop, set `DEDUCTIONS_ENABLED` to `"false"`. Open reservations keep holding their pieces.
