-- 016: Preserve a local SmartTech PM file copy for external attachments.
-- Additive and non-destructive. Existing external links remain valid.

ALTER TABLE external_file_links ADD COLUMN internal_file_id INTEGER DEFAULT NULL REFERENCES files(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_efl_internal_file ON external_file_links(internal_file_id);
