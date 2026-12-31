-- Replaces the first draft (an import copy with no recorded sales) with the full inventory:
-- models, stock, sales, returns, adjustments, an append-only ledger and staff accounts.
DROP TRIGGER deduct_stock;
DROP TABLE sale_events;
DROP TABLE variants;

-- rev: goes up on every change, so pages fetch only what changed.
-- epoch: changes on every import, so pages reload everything.
-- live: becomes 1 at the first real change; after that an import is refused.
CREATE TABLE meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  rev INTEGER NOT NULL,
  epoch INTEGER NOT NULL,
  live INTEGER NOT NULL CHECK (live IN (0, 1))
);
INSERT INTO meta VALUES (1, 1, 1, 0);

CREATE TABLE models (
  model TEXT PRIMARY KEY,
  request_id TEXT UNIQUE,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  fabric TEXT NOT NULL,
  price REAL CHECK (price > 0),
  sale_price REAL CHECK (sale_price > 0 AND sale_price < price),
  notes TEXT NOT NULL,
  photos TEXT NOT NULL,
  colors TEXT NOT NULL,
  sizes TEXT NOT NULL,
  size_set TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_day TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX models_rev ON models (rev);

CREATE TABLE variants (
  sku TEXT PRIMARY KEY,
  model TEXT NOT NULL REFERENCES models (model),
  color_code TEXT NOT NULL,
  color TEXT NOT NULL,
  size TEXT NOT NULL,
  received INTEGER NOT NULL DEFAULT 0 CHECK (received >= 0),
  quantity INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active = 1 OR (active = 0 AND quantity = 0))
);
CREATE INDEX variants_model ON variants (model);

CREATE TABLE sales (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE,
  channel TEXT NOT NULL CHECK (channel IN ('staff', 'online', 'import')),
  sku TEXT NOT NULL REFERENCES variants (sku),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  returned INTEGER NOT NULL DEFAULT 0 CHECK (returned BETWEEN 0 AND quantity),
  cancelled INTEGER NOT NULL DEFAULT 0,
  day TEXT NOT NULL,
  unit_price REAL,
  list_price REAL,
  actor TEXT NOT NULL,
  at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX sales_rev ON sales (rev);

CREATE TABLE sale_returns (
  id TEXT PRIMARY KEY,
  sale_id TEXT NOT NULL REFERENCES sales (id),
  kind TEXT NOT NULL CHECK (kind IN ('return', 'cancel')),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  note TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL,
  at TEXT NOT NULL
);

CREATE TABLE stock_adjustments (
  id TEXT PRIMARY KEY,
  sku TEXT NOT NULL REFERENCES variants (sku),
  kind TEXT NOT NULL CHECK (kind IN ('opening', 'adjust')),
  delta INTEGER NOT NULL CHECK (delta <> 0),
  actor TEXT NOT NULL,
  at TEXT NOT NULL
);

CREATE TABLE stock_movements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sku TEXT NOT NULL,
  kind TEXT NOT NULL,
  delta INTEGER NOT NULL,
  balance INTEGER NOT NULL,
  channel TEXT NOT NULL,
  ref TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX movements_sku ON stock_movements (sku, id);

CREATE TABLE color_photos (
  model TEXT NOT NULL REFERENCES models (model),
  code TEXT NOT NULL,
  data TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (model, code)
);
CREATE INDEX color_photos_rev ON color_photos (rev);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  before TEXT,
  after TEXT,
  actor TEXT NOT NULL,
  at TEXT NOT NULL
);

CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('viewer', 'staff', 'admin')),
  code_hash TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

-- user_id is NULL for the owner, who signs in with the ADMIN_CODE secret.
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER REFERENCES users (id),
  expires_at TEXT NOT NULL
);

-- Stock changes only through the triggers below. Each runs inside the statement that caused
-- it, so stock, ledger and source record always change together or not at all.
CREATE TRIGGER sale_added AFTER INSERT ON sales
BEGIN
  UPDATE variants SET quantity = quantity - NEW.quantity WHERE sku = NEW.sku;
  INSERT INTO stock_movements (sku, kind, delta, balance, channel, ref, actor, at)
    SELECT sku, 'sale', -NEW.quantity, quantity, NEW.channel, NEW.id, NEW.actor, NEW.at FROM variants WHERE sku = NEW.sku;
  UPDATE meta SET rev = rev + 1, live = CASE WHEN NEW.channel = 'import' THEN live ELSE 1 END;
  UPDATE sales SET rev = (SELECT rev FROM meta) WHERE id = NEW.id;
  UPDATE models SET rev = (SELECT rev FROM meta) WHERE model = (SELECT model FROM variants WHERE sku = NEW.sku);
END;

CREATE TRIGGER return_added AFTER INSERT ON sale_returns
BEGIN
  UPDATE meta SET rev = rev + 1, live = 1;
  UPDATE sales SET returned = returned + NEW.quantity, cancelled = (NEW.kind = 'cancel'), rev = (SELECT rev FROM meta) WHERE id = NEW.sale_id;
  UPDATE variants SET quantity = quantity + NEW.quantity WHERE sku = (SELECT sku FROM sales WHERE id = NEW.sale_id);
  INSERT INTO stock_movements (sku, kind, delta, balance, channel, ref, note, actor, at)
    SELECT v.sku, NEW.kind, NEW.quantity, v.quantity, 'staff', NEW.sale_id, NEW.note, NEW.actor, NEW.at
    FROM sales s JOIN variants v ON v.sku = s.sku WHERE s.id = NEW.sale_id;
  UPDATE models SET rev = (SELECT rev FROM meta)
    WHERE model = (SELECT v.model FROM sales s JOIN variants v ON v.sku = s.sku WHERE s.id = NEW.sale_id);
END;

CREATE TRIGGER adjustment_added AFTER INSERT ON stock_adjustments
BEGIN
  UPDATE variants SET received = received + NEW.delta, quantity = quantity + NEW.delta WHERE sku = NEW.sku;
  INSERT INTO stock_movements (sku, kind, delta, balance, channel, ref, actor, at)
    SELECT sku, NEW.kind, NEW.delta, quantity, CASE NEW.kind WHEN 'opening' THEN 'import' ELSE 'staff' END, NEW.id, NEW.actor, NEW.at
    FROM variants WHERE sku = NEW.sku;
  UPDATE meta SET rev = rev + 1, live = CASE NEW.kind WHEN 'opening' THEN live ELSE 1 END;
  UPDATE models SET rev = (SELECT rev FROM meta) WHERE model = (SELECT model FROM variants WHERE sku = NEW.sku);
END;

-- Once live, history cannot be rewritten or removed.
CREATE TRIGGER movements_no_update BEFORE UPDATE ON stock_movements
BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;
CREATE TRIGGER movements_no_delete BEFORE DELETE ON stock_movements WHEN (SELECT live FROM meta) = 1
BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;
CREATE TRIGGER sales_no_delete BEFORE DELETE ON sales WHEN (SELECT live FROM meta) = 1
BEGIN SELECT RAISE(ABORT, 'sales are never deleted'); END;
CREATE TRIGGER models_no_delete BEFORE DELETE ON models WHEN (SELECT live FROM meta) = 1
BEGIN SELECT RAISE(ABORT, 'models are never deleted'); END;
CREATE TRIGGER meta_stays_live BEFORE UPDATE OF epoch ON meta WHEN OLD.live = 1
BEGIN SELECT RAISE(ABORT, 'live inventory cannot be re-imported'); END;
