-- Phase 4: single-use, account-bound password reset tokens.
-- Only SHA-256 token hashes are stored. used_at prevents token replay.
ALTER TABLE admin_password_reset_tokens ADD COLUMN IF NOT EXISTS purpose VARCHAR(40) NOT NULL DEFAULT 'password_reset';
ALTER TABLE admin_password_reset_tokens ADD COLUMN IF NOT EXISTS used_at TIMESTAMP;

ALTER TABLE developer_password_reset_tokens ADD COLUMN IF NOT EXISTS purpose VARCHAR(40) NOT NULL DEFAULT 'password_reset';
ALTER TABLE developer_password_reset_tokens ADD COLUMN IF NOT EXISTS used_at TIMESTAMP;

CREATE INDEX IF NOT EXISTS idx_admin_reset_tokens_account ON admin_password_reset_tokens(admin_id, purpose);
CREATE INDEX IF NOT EXISTS idx_developer_reset_tokens_account ON developer_password_reset_tokens(developer_id, purpose);
