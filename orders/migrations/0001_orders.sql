CREATE TABLE orders (
  payment_id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed','cancelled')),
  items_json TEXT NOT NULL,
  customer_json TEXT NOT NULL,
  shipping_json TEXT NOT NULL,
  subtotal INTEGER NOT NULL CHECK (subtotal > 0),
  shipping_fee INTEGER NOT NULL CHECK (shipping_fee >= 0),
  total INTEGER NOT NULL CHECK (total = subtotal + shipping_fee),
  consent_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX orders_status_date ON orders(status, consent_at);
