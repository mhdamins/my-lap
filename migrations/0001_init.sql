CREATE TABLE variants (
  sku TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  color_code TEXT NOT NULL,
  color TEXT NOT NULL,
  size TEXT NOT NULL,
  price REAL,
  sale_price REAL,
  quantity INTEGER NOT NULL CHECK (quantity >= 0)
);

CREATE TABLE sale_events (
  event_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  sku TEXT NOT NULL REFERENCES variants (sku),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Recording an event and deducting its stock are one atomic statement:
-- neither can happen without the other.
CREATE TRIGGER deduct_stock AFTER INSERT ON sale_events
BEGIN
  UPDATE variants SET quantity = quantity - NEW.quantity WHERE sku = NEW.sku;
END;
