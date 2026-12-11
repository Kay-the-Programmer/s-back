/**
 * The deterministic agent's schema.
 *
 * Called from `init_db.ts` as part of the one boot-time schema pass, and bound
 * by the same rules as every block in that file: every statement is
 * `IF NOT EXISTS` / `ADD … IF NOT EXISTS`, nothing is dropped, renamed or
 * narrowed, and anything that could fail on existing data is guarded.
 *
 * Three things are added.
 *
 *  1. `agent_runs` — every question asked and every change applied, with the
 *     exact plan and its hash. This is not a log for tidiness: a `change`
 *     action is PLANNED in one request and APPLIED in another, and the apply
 *     executes the STORED plan rather than re-deriving one. Without that, a
 *     confirmation would authorise "whatever the agent computes now", which on
 *     a busy till is not the thing the shopkeeper read and approved.
 *
 *  2. `products.expiry_date` and `products.created_at` — the two facts the
 *     expiry and dead-stock rules need and the catalogue did not record.
 *     `created_at` defaults to NOW() for existing rows, which is deliberately
 *     conservative: a shop's whole catalogue briefly looks newly stocked, so
 *     nothing is accused of being dead stock on the strength of a backfill.
 *
 *  3. `store_settings.agent_policy` — the thresholds the agent judges by. NULL
 *     means "the defaults in services/agent/policy.ts", so the feature arrives
 *     switched on and sensible without a shop having to configure anything.
 */

type Client = { query: (text: string, params?: any[]) => Promise<any> };

export default async function initializeAgentSchema(client: Client) {
    // --- what the agent was asked, and what it did -------------------------
    await client.query(`
        CREATE TABLE IF NOT EXISTS agent_runs (
            id TEXT PRIMARY KEY,
            store_id TEXT NOT NULL,
            user_id TEXT,
            user_name TEXT,
            -- The sentence as typed. Kept verbatim: routing is deterministic,
            -- so this plus as_of is enough to replay a run exactly.
            utterance TEXT,
            action_id TEXT,
            status TEXT NOT NULL,
            score NUMERIC(8,2) NOT NULL DEFAULT 0,
            params JSONB NOT NULL DEFAULT '{}'::jsonb,
            -- The proposal in full, as the user saw it.
            plan JSONB,
            -- sha256 of the canonical plan. A confirmation must quote it, so a
            -- stale tab cannot apply a plan that has since been recomputed.
            plan_hash TEXT,
            -- The instant the run is anchored to. Every date range is derived
            -- from this, never from the clock at apply time.
            as_of TIMESTAMPTZ NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            -- Set when a planned change was actually written.
            applied_at TIMESTAMPTZ,
            applied_by TEXT,
            applied_by_id TEXT,
            -- The manager authorisation spent on it, where one was needed.
            override_id TEXT,
            result JSONB
        );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS agent_runs_store_idx ON agent_runs (store_id, created_at DESC);`);
    await client.query(`CREATE INDEX IF NOT EXISTS agent_runs_action_idx ON agent_runs (store_id, action_id, created_at DESC);`);
    // Pending plans are looked up by id and hash together on every confirm.
    await client.query(`CREATE INDEX IF NOT EXISTS agent_runs_pending_idx ON agent_runs (store_id, status) WHERE applied_at IS NULL;`);

    // --- the two product facts the rules needed ----------------------------
    //
    // Expiry is per product rather than per batch. A batch table is the right
    // answer for a pharmacy and the wrong one for a shop with six fridges: it
    // would have to be filled in at every goods-received, and an expiry rule
    // that depends on data nobody enters reports nothing. One date per product
    // is what a shopkeeper will actually keep true.
    await client.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS expiry_date DATE;`);
    await client.query(`
        CREATE INDEX IF NOT EXISTS products_expiry_idx
            ON products (store_id, expiry_date)
         WHERE expiry_date IS NOT NULL;
    `);
    await client.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();`);

    // --- the thresholds the agent judges by --------------------------------
    await client.query(`ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS agent_policy JSONB;`);

    console.log('✅ Agent schema verified');
}
