/**
 * Ledger drift left behind by the gaps fixed on 2026-12-17 (ledger-integrity
 * audit, gaps 1–22), store by store. FORWARD-ONLY: posted history is never
 * rewritten. Where a correction is mechanical it is posted as a new, dated-today
 * journal entry; where it needs a person's judgement it is only reported.
 *
 * Corrected with --apply (one transaction per store):
 *   - Store credit: Store Credit Payable ≠ Σ customers' store credit (gap 7:
 *     loyalty redemptions, opening credit and hand edits were never posted).
 *     The customer records are what customers were told they hold, so the
 *     liability is brought to them, against Other Expenses.
 *   - Supplier bills with no purchase order charged to GR/IR (gap 19): moved
 *     to Other Expenses (Dr Other Expenses / Cr GR/IR).
 *   - Till pay-ins / pay-outs never posted (gap 5): posted now against the
 *     defaults (pay-out → Other Expenses, pay-in → Owner's Equity).
 *   - Closed tills whose over/short was never posted (gap 5): posted now to
 *     Cash Over/Short.
 *
 * Reported only:
 *   - Accounts Receivable ≠ Σ customers' balances (gap 17 walk-in credit sales
 *     have no customer to assign to; gap 6 Lenco credits lowered no balance).
 *   - Sales with no journal entry (gap 15).
 *   - Lenco-credited payments with no payment posting (gap 6).
 *
 *   npm run ledger:drift                       dry run, every store
 *   npm run ledger:drift -- --store=<id>       one store
 *   npm run ledger:drift -- --apply            post the corrections
 */
import db from '../db_client';
import { accountingService } from '../services/accounting.service';

const apply = process.argv.includes('--apply');
const storeArg = process.argv.find(a => a.startsWith('--store='))?.split('=')[1];
const r2 = (n: number) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

type Q = { query: (t: string, p?: any[]) => Promise<any> };

const glNet = async (q: Q, storeId: string, where: string, params: any[] = []) =>
    Number((await q.query(
        `SELECT COALESCE(SUM(CASE WHEN l.type='debit' THEN l.amount ELSE -l.amount END),0) n
           FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
          WHERE l.store_id = $1 AND ${where}`, [storeId, ...params])).rows[0].n);

const acct = async (q: Q, storeId: string, by: 'sub' | 'num', v: string) =>
    (await q.query(`SELECT * FROM accounts WHERE store_id = $1 AND ${by === 'sub' ? 'sub_type' : 'number'} = $2`, [storeId, v])).rows[0];

const post = async (q: Q, storeId: string, description: string, dr: any, cr: any, amount: number) => {
    await accountingService.addJournalEntry({
        date: new Date().toISOString(),
        description: `[ledger drift correction] ${description}`,
        source: { type: 'manual' },
        lines: [
            { accountId: dr.id, accountName: dr.name, type: 'debit', amount },
            { accountId: cr.id, accountName: cr.name, type: 'credit', amount },
        ],
    }, storeId, q);
};

const main = async () => {
    const pool = (db as any)._pool;
    const stores = (await pool.query(
        `SELECT id, name FROM stores ${storeArg ? 'WHERE id = $1' : ''} ORDER BY id`, storeArg ? [storeArg] : [],
    )).rows;
    console.log(`${apply ? 'APPLYING' : 'DRY RUN'} — ${stores.length} store(s)\n`);
    let touched = 0;

    for (const st of stores) {
        const client = await pool.connect();
        const lines: string[] = [];
        let corrections = 0;
        try {
            await client.query('BEGIN');
            const hasBooks = (await client.query('SELECT 1 FROM accounts WHERE store_id = $1 LIMIT 1', [st.id])).rowCount;
            if (!hasBooks) { await client.query('ROLLBACK'); continue; }
            await accountingService.ensureCoreAccounts(st.id, client);
            const other = await acct(client, st.id, 'num', '6090');
            const scp = await acct(client, st.id, 'sub', 'store_credit_payable');
            const grir = await acct(client, st.id, 'sub', 'gr_ir');

            // Store credit
            const scLedger = r2(-(await glNet(client, st.id, `a.sub_type = 'store_credit_payable'`)));
            const scBook = r2(Number((await client.query('SELECT COALESCE(SUM(store_credit),0) s FROM customers WHERE store_id = $1', [st.id])).rows[0].s));
            const scDiff = r2(scBook - scLedger);
            if (Math.abs(scDiff) >= 0.01) {
                lines.push(`store credit: ledger ${scLedger.toFixed(2)} vs customers ${scBook.toFixed(2)} → post ${scDiff.toFixed(2)}`);
                if (apply && scp && other) {
                    if (scDiff > 0) await post(client, st.id, 'store credit owed to customers but never posted', other, scp, scDiff);
                    else await post(client, st.id, 'store credit posted but no longer held by customers', scp, other, -scDiff);
                }
                corrections++;
            }

            // Non-PO bills sitting in GR/IR
            const bills = (await client.query(
                `SELECT id, invoice_number, amount FROM supplier_invoices
                  WHERE store_id = $1 AND purchase_order_id IS NULL AND debit_account_id IS NULL AND posted_goods IS NULL`, [st.id])).rows;
            const billTotal = r2(bills.reduce((a: number, b: any) => a + Number(b.amount), 0));
            if (billTotal >= 0.01) {
                lines.push(`${bills.length} bill(s) with no purchase order in GR/IR: ${billTotal.toFixed(2)} → move to Other Expenses`);
                if (apply && other && grir) {
                    await post(client, st.id, `${bills.length} non-PO supplier bill(s) moved out of GR/IR`, other, grir, billTotal);
                    await client.query(`UPDATE supplier_invoices SET debit_account_id = $1 WHERE id = ANY($2::text[])`, [other.id, bills.map((b: any) => b.id)]);
                }
                corrections++;
            }

            // Till movements never posted
            const moves = (await client.query(
                `SELECT id, type, amount, reason FROM cash_movements
                  WHERE store_id = $1 AND type IN ('pay_in','pay_out') AND offset_account_id IS NULL AND amount > 0`, [st.id])).rows;
            if (moves.length) {
                const ins = r2(moves.filter((m: any) => m.type === 'pay_in').reduce((a: number, m: any) => a + Number(m.amount), 0));
                const outs = r2(moves.filter((m: any) => m.type === 'pay_out').reduce((a: number, m: any) => a + Number(m.amount), 0));
                lines.push(`${moves.length} till movement(s) never posted: pay-ins ${ins.toFixed(2)}, pay-outs ${outs.toFixed(2)}`);
                if (apply) for (const m of moves) {
                    const off = await accountingService.recordCashMovement({ type: m.type, amount: Number(m.amount), reason: `${m.reason} (posted late)`, movementId: m.id }, st.id, client);
                    await client.query('UPDATE cash_movements SET offset_account_id = $1 WHERE id = $2', [off.id, m.id]);
                }
                corrections++;
            }

            // Closed tills whose variance was never posted
            const tills = (await client.query(
                `SELECT cs.id, cs.variance FROM cash_sessions cs
                  WHERE cs.store_id = $1 AND cs.status = 'closed' AND ABS(COALESCE(cs.variance,0)) >= 0.005
                    AND NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.store_id = cs.store_id AND j.source_id = cs.id)`, [st.id])).rows;
            if (tills.length) {
                const net = r2(tills.reduce((a: number, t: any) => a + Number(t.variance), 0));
                lines.push(`${tills.length} closed till(s) with unposted over/short, net ${net.toFixed(2)}`);
                if (apply) for (const t of tills) await accountingService.recordCashOverShort(Number(t.variance), t.id, st.id, client);
                corrections++;
            }

            // Report only
            const arLedger = r2(await glNet(client, st.id, `a.sub_type = 'accounts_receivable'`));
            const arBook = r2(Number((await client.query('SELECT COALESCE(SUM(account_balance),0) s FROM customers WHERE store_id = $1', [st.id])).rows[0].s));
            if (Math.abs(arLedger - arBook) >= 0.01) lines.push(`REVIEW receivables: ledger ${arLedger.toFixed(2)} vs customers ${arBook.toFixed(2)} (walk-in credit sales / Lenco credits)`);
            const orphans = Number((await client.query(
                `SELECT COUNT(*) c FROM sales s WHERE s.store_id = $1
                   AND NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.store_id = s.store_id AND j.source_id = s.transaction_id)`, [st.id])).rows[0].c);
            if (orphans) lines.push(`REVIEW ${orphans} sale(s) with no journal entry`);
            const lenco = Number((await client.query(
                `SELECT COUNT(*) c FROM payments p WHERE p.store_id = $1 AND p.webhook_processed_at IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.store_id = p.store_id AND j.source_type = 'payment' AND j.source_id = p.sale_id)`, [st.id]).catch(() => ({ rows: [{ c: 0 }] }))).rows[0].c);
            if (lenco) lines.push(`REVIEW ${lenco} Lenco-credited payment(s) never posted`);

            if (apply) await client.query('COMMIT'); else await client.query('ROLLBACK');
            if (lines.length) {
                console.log(`${st.name} (${st.id})`);
                for (const l of lines) console.log(`   ${l}`);
                if (corrections) touched++;
            }
        } catch (e: any) {
            await client.query('ROLLBACK').catch(() => {});
            console.error(`${st.id}: FAILED — ${e?.message || e} (nothing changed for this store)`);
        } finally {
            client.release();
        }
    }
    console.log(`\n${touched} store(s) ${apply ? 'corrected' : 'would be corrected'}.${apply ? '' : ' Re-run with --apply to post.'}`);
    await pool.end();
};

main().catch(e => { console.error(e); process.exit(1); });
