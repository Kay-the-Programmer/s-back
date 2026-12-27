/**
 * What the sign-up, sign-in and QR membership protections need to remember.
 *
 *  - `users`: how many wrong codes have been tried, and how many code or reset
 *    emails went out this hour. Both reach past one connection, which a bot
 *    changes at will.
 *  - `user_two_step`: the second sign-in step. A table of its own, so no query
 *    that reads a user can hand the secret out by accident.
 *  - `known_devices`: where an owner has signed in from, to tell them of a new one.
 *  - `security_events`: failed sign-ins, sign-ups and blocked attempts (90 days).
 *  - `member_sessions`: phones that gave a customer's number without yet
 *    proving it is theirs (see qr-ordering.service).
 *  - `trial_claims.email_key`: one trial per mailbox, however it is spelt.
 */
import type { MigrationClient } from './runner';

export async function up(client: MigrationClient): Promise<void> {
    await client.query(`
        ALTER TABLE users
            ADD COLUMN IF NOT EXISTS verification_attempts INT NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS store_setup_otp_attempts INT NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS code_emails INT NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS code_emails_since TIMESTAMPTZ;
        ALTER TABLE stores ADD COLUMN IF NOT EXISTS verification_attempts INT NOT NULL DEFAULT 0;
    `);
    await client.query(`
        CREATE TABLE IF NOT EXISTS user_two_step (
            user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            secret TEXT NOT NULL,
            enabled_at TIMESTAMPTZ,
            last_step BIGINT NOT NULL DEFAULT 0,
            recovery_hashes JSONB NOT NULL DEFAULT '[]'
        );
        CREATE TABLE IF NOT EXISTS known_devices (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            device TEXT NOT NULL,
            first_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (user_id, device)
        );
        CREATE TABLE IF NOT EXISTS security_events (
            id BIGSERIAL PRIMARY KEY,
            at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            kind TEXT NOT NULL,
            email TEXT,
            ip TEXT,
            detail TEXT
        );
        CREATE INDEX IF NOT EXISTS security_events_at_idx ON security_events (at DESC);
        CREATE TABLE IF NOT EXISTS member_sessions (
            token_hash TEXT PRIMARY KEY,
            store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
            customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
            code TEXT NOT NULL,
            details JSONB NOT NULL,
            proven_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS member_sessions_code_idx ON member_sessions (store_id, code) WHERE proven_at IS NULL;
        ALTER TABLE room_bookings ADD COLUMN IF NOT EXISTS member_session TEXT;
        ALTER TABLE trial_claims ADD COLUMN IF NOT EXISTS email_key TEXT;
        CREATE INDEX IF NOT EXISTS trial_claims_email_idx ON trial_claims (email_key);
    `);
    // The same spelling rule as mailboxKey in signup-guard.ts, for trials already given.
    await client.query(`
        UPDATE trial_claims t SET email_key = CASE
                WHEN split_part(LOWER(u.email), '@', 2) IN ('gmail.com', 'googlemail.com')
                THEN REPLACE(split_part(split_part(LOWER(u.email), '@', 1), '+', 1), '.', '') || '@gmail.com'
                ELSE split_part(split_part(LOWER(u.email), '@', 1), '+', 1) || '@' || split_part(LOWER(u.email), '@', 2) END
          FROM users u WHERE u.id = t.owner_id AND t.email_key IS NULL`);
}
