-- Additive migration 034: 3-Language Corporate Mail Signatures & Company Logo
-- Preserves all historical migrations (001..033) and checksums untouched.

ALTER TABLE mail_system_settings ADD COLUMN signature_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE mail_system_settings ADD COLUMN signature_default_lang TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE mail_system_settings ADD COLUMN signatures_json TEXT DEFAULT NULL;
ALTER TABLE mail_system_settings ADD COLUMN signature_logo_mime TEXT NOT NULL DEFAULT '';
ALTER TABLE mail_system_settings ADD COLUMN signature_logo_b64 TEXT DEFAULT NULL;

ALTER TABLE user_mail_accounts ADD COLUMN signature_lang TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE user_mail_accounts ADD COLUMN signature_phone TEXT NOT NULL DEFAULT '';
ALTER TABLE user_mail_accounts ADD COLUMN signature_title TEXT NOT NULL DEFAULT '';
