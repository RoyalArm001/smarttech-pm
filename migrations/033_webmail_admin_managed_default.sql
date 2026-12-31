-- Additive migration 033: Centralized admin-managed default for corporate webmail (auto_only)
-- Employees do not enter mail logins/passwords manually; admins configure and remotely repair employee mailboxes.
-- Preserves all historical migrations (001..032) and their checksums untouched.

UPDATE mail_system_settings
   SET auto_mode = 'auto_only'
 WHERE id = 1
   AND auto_mode = 'auto_and_manual';
