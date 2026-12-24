-- Additive migration 031: Store personal workspace background images in encrypted file storage
-- Keeps existing data_b64 rows readable for seamless zero-loss upgrade from v2.1.7/v2.1.8.
-- Never modifies historical migration checksums (001..030).

ALTER TABLE user_workspace_backgrounds ADD COLUMN storage_key TEXT DEFAULT NULL;
