-- Pieces promised to an online order: still owned (quantity), but not for sale (available = quantity - reserved).
ALTER TABLE variants ADD COLUMN reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved BETWEEN 0 AND quantity);

CREATE TABLE reservations (
  id TEXT PRIMARY KEY,
  sku TEXT NOT NULL REFERENCES variants (sku),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  sold INTEGER NOT NULL DEFAULT 0 CHECK (sold >= 0),
  released INTEGER NOT NULL DEFAULT 0 CHECK (released >= 0),
  at TEXT NOT NULL,
  CHECK (sold + released <= quantity)
);

-- Every change from the order system, once each. A reserve event's id names its reservation.
CREATE TABLE online_events (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  action TEXT NOT NULL CHECK (action IN ('reserve', 'release', 'sale')),
  reservation_id TEXT NOT NULL,
  sku TEXT NOT NULL REFERENCES variants (sku),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  at TEXT NOT NULL
);

-- Each trigger runs inside the insert that caused it, so an event and its effect happen together or not at all.
CREATE TRIGGER online_reserve AFTER INSERT ON online_events WHEN NEW.action = 'reserve'
BEGIN
  INSERT INTO reservations (id, sku, quantity, at) VALUES (NEW.id, NEW.sku, NEW.quantity, NEW.at);
  UPDATE variants SET reserved = reserved + NEW.quantity WHERE sku = NEW.sku;
  UPDATE meta SET rev = rev + 1, live = 1;
  UPDATE models SET rev = (SELECT rev FROM meta) WHERE model = (SELECT model FROM variants WHERE sku = NEW.sku);
END;

CREATE TRIGGER online_release AFTER INSERT ON online_events WHEN NEW.action = 'release'
BEGIN
  UPDATE reservations SET released = released + NEW.quantity WHERE id = NEW.reservation_id;
  UPDATE variants SET reserved = reserved - NEW.quantity WHERE sku = NEW.sku;
  UPDATE meta SET rev = rev + 1, live = 1;
  UPDATE models SET rev = (SELECT rev FROM meta) WHERE model = (SELECT model FROM variants WHERE sku = NEW.sku);
END;

-- The reservation ends first, then sale_added deducts the piece and writes the ledger.
CREATE TRIGGER online_sale AFTER INSERT ON online_events WHEN NEW.action = 'sale'
BEGIN
  UPDATE reservations SET sold = sold + NEW.quantity WHERE id = NEW.reservation_id;
  UPDATE variants SET reserved = reserved - NEW.quantity WHERE sku = NEW.sku;
  INSERT INTO sales (id, idempotency_key, channel, sku, quantity, day, unit_price, list_price, actor, at)
    SELECT 'online:' || NEW.id, NEW.idempotency_key, 'online', v.sku, NEW.quantity, date(NEW.at, '+3 hours'), COALESCE(m.sale_price, m.price), m.price, 'نظام الطلبات', NEW.at
    FROM variants v JOIN models m ON m.model = v.model WHERE v.sku = NEW.sku;
END;

CREATE TRIGGER online_events_no_update BEFORE UPDATE ON online_events
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
CREATE TRIGGER online_events_no_delete BEFORE DELETE ON online_events
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
CREATE TRIGGER reservations_no_delete BEFORE DELETE ON reservations
BEGIN SELECT RAISE(ABORT, 'reservations are never deleted'); END;
