/**
 * Whether the dev/demo store seed is allowed to run.
 *
 * The store-scoped seeds in `seed.ts` were written for a single-tenant dev
 * database: they choose a store with
 *
 *     SELECT current_store_id FROM users WHERE current_store_id IS NOT NULL LIMIT 1
 *
 * which has no ORDER BY, so on a multi-tenant box it resolves to an arbitrary
 * real shop. `seedDatabase()` runs on every boot, so that shop was being given
 * 22 American-grocery demo products, 10 fictional suppliers, the demo category
 * tree, and (if it had no settings row) a San Francisco gourmet-market identity
 * priced in USD at 8.5% tax.
 *
 * None of it is needed in production: every store gets its own correct
 * settings, chart of accounts and categories from StoreInitService when it is
 * registered, and accounting paths call ensureCoreAccounts(storeId) to
 * self-heal. So the whole block is development-only.
 *
 * Default: on everywhere except NODE_ENV=production. SEED_DEMO_DATA forces it
 * either way, so a staging box can opt in and a developer can opt out.
 */
export const isDemoSeedEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => {
    const flag = String(env.SEED_DEMO_DATA ?? '').trim().toLowerCase();
    if (flag === 'true' || flag === '1' || flag === 'yes') return true;
    if (flag === 'false' || flag === '0' || flag === 'no') return false;
    return env.NODE_ENV !== 'production';
};

export default isDemoSeedEnabled;
