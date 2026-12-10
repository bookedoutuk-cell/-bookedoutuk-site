-- Created automatically by src/index.js on first use. Kept here for reference.

CREATE TABLE IF NOT EXISTS customers (id TEXT PRIMARY KEY, checkout_session TEXT UNIQUE, stripe_customer TEXT, subscription TEXT, name TEXT, email TEXT, phone TEXT, business_name TEXT, plan TEXT, amount INTEGER, mode TEXT, status TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);

CREATE INDEX IF NOT EXISTS customers_stripe ON customers(stripe_customer);

CREATE TABLE IF NOT EXISTS onboarding (id TEXT PRIMARY KEY, checkout_session TEXT, customer_id TEXT, business_name TEXT, email TEXT, data TEXT, files TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);

CREATE INDEX IF NOT EXISTS onboarding_session ON onboarding(checkout_session);

CREATE TABLE IF NOT EXISTS stripe_events (id TEXT PRIMARY KEY, type TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
