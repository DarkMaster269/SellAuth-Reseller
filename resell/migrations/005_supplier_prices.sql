-- 005_supplier_prices.sql
-- Last-known supplier price per mapped variant, used by stock sync to alert
-- on supplier price changes and fail stock closed on margin breach.

CREATE TABLE IF NOT EXISTS supplier_prices (
    our_variant_id INTEGER PRIMARY KEY,
    supplier_price_usd TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
