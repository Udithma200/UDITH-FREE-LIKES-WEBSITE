CREATE TABLE IF NOT EXISTS claims (
  day_key TEXT NOT NULL,
  uid TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processing', 'success')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (day_key, uid)
);

CREATE INDEX IF NOT EXISTS idx_claims_day_key ON claims(day_key);
