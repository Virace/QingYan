ALTER TABLE admin_users
    ADD COLUMN is_agent boolean NOT NULL DEFAULT false,
    ADD COLUMN agent_email text COLLATE "C",
    ADD COLUMN agent_badge text COLLATE "C",
    ADD CONSTRAINT admin_users_agent_identity_check CHECK (
        (NOT is_agent AND username <> 'assistant' AND email <> 'system:assistant') OR (
            is_agent AND username = 'assistant' AND email = 'system:assistant'
            AND password_hash = 'system:disabled' AND NOT is_initial_admin
            AND NOT password_change_required AND deleted_at IS NULL
            AND status IN ('active', 'disabled')
        )
    );

CREATE UNIQUE INDEX admin_users_single_agent_idx ON admin_users (is_agent) WHERE is_agent;

ALTER TABLE automation_tokens
    ALTER COLUMN site_id DROP NOT NULL,
    ADD COLUMN read_only boolean NOT NULL DEFAULT true,
    ADD COLUMN last_used_at timestamptz(6);

-- 旧令牌属于人类账号，保留签发与撤销历史，不继承助手的新权限。
UPDATE automation_tokens SET revoked_at = CURRENT_TIMESTAMP WHERE revoked_at IS NULL;
