-- 003_signed_tx_and_paid_at.sql
-- Two-phase payment safety: persist the signed transaction before broadcast
-- so a crash after broadcast can rebroadcast the identical raw transaction
-- instead of signing (and paying) a second time. paid_at backs the
-- persistent daily spend cap across restarts.

ALTER TABLE purchases ADD COLUMN signed_tx_hex TEXT;
ALTER TABLE purchases ADD COLUMN paid_at TEXT;

UPDATE purchases SET paid_at = updated_at WHERE txid IS NOT NULL AND paid_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_purchases_paid_at ON purchases(paid_at);
