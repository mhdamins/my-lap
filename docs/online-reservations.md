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

## Activation order

1. The order system makes the changes above and passes a rehearsal.
2. Take a database backup, then apply `0003_reservations.sql` to production. It only adds tables, one column and triggers; the version now in production passes its tests on the migrated tables.
3. Deploy this version with `DEDUCTIONS_ENABLED` still `"false"`, and repeat the dry run.
4. At the cutoff, staff stop recording online orders by hand, and the list above is agreed.
5. Set `DEDUCTIONS_ENABLED` to `"true"` and deploy.
6. Send the `reserve` events for lines that are with the courier, then compare `GET /v1/reservations` with the list before taking new orders.

To stop, set `DEDUCTIONS_ENABLED` to `"false"`. Open reservations keep holding their pieces.
