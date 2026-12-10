-- 004_add_order_custom_fields.sql
-- Persist buyer-submitted custom field answers (JSON object) so they can be
-- relayed to the supplier checkout (e.g. server invite / boost count).

ALTER TABLE orders ADD COLUMN custom_fields TEXT;
