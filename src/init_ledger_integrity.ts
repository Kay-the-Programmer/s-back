/**
 * Schema for the ledger-integrity fixes (audit of 2026-12-17).
 *
 * Called from `init_db.ts` in the one boot-time pass, under the same rules:
 * additive and idempotent, nothing dropped, renamed or narrowed.
 *
 *  - returns.store_credit_restored — how much of a refund went back to the
 *    customer's store credit because the sale was partly paid with it. The
 *    rest of the refund went out by the refund method. Without it a cancel
 *    after a return, the till's cash refunds and the cleanup script could not
 *    tell the two parts apart.
 *  - supplier_invoices.debit_account_id — what a bill that is NOT for stock on
 *    a purchase order is charged to (rent, power, a repair). Such bills used to
 *    be charged to GR/IR, which they could never clear.
 *  - cash_movements.offset_account_id — where a till pay-in came from or a
 *    pay-out went, now that both are posted.
 */
type Q = { query: (text: string, params?: any[]) => Promise<any> };

const initializeLedgerIntegritySchema = async (client: Q) => {
    await client.query(`ALTER TABLE returns ADD COLUMN IF NOT EXISTS store_credit_restored NUMERIC(12,2) NOT NULL DEFAULT 0;`);
    await client.query(`ALTER TABLE supplier_invoices ADD COLUMN IF NOT EXISTS debit_account_id TEXT;`);
    await client.query(`ALTER TABLE cash_movements ADD COLUMN IF NOT EXISTS offset_account_id TEXT;`);
};

export default initializeLedgerIntegritySchema;
