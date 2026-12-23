-- Which version of the password unlock key made an account key's password
-- wrap: 1 = the first (HMAC), 2 = the stretched one. Existing wraps are 1;
-- a computer that understands 2 rewrites them at its next password sign-in.
ALTER TABLE user_keys ADD COLUMN IF NOT EXISTS password_wrap_kdf SMALLINT NOT NULL DEFAULT 1;
