CREATE TABLE automation_tokens (
    id text COLLATE "C" PRIMARY KEY,
    name text COLLATE "C" NOT NULL,
    token_hash bytea NOT NULL UNIQUE,
    site_id bigint NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
    user_id bigint NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    allow_reply boolean NOT NULL DEFAULT false,
    expires_at timestamptz(6) NOT NULL,
    revoked_at timestamptz(6),
    created_at timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE comment_reply_operations (
    key_hash text COLLATE "C" PRIMARY KEY,
    request_hash text COLLATE "C" NOT NULL,
    reply_id text COLLATE "C" NOT NULL REFERENCES comments(id) ON DELETE CASCADE
);
