import { Account, Sale, Product, Category, JournalEntry, JournalEntryLine, Return, Payment, SupplierPayment, SupplierInvoice } from '../types';
import { round2 } from '../utils/money';
import { kindOf, rulesFor, ItemKind } from './itemKind';
import db from '../db_client';
import { generateId } from '../utils/helpers';
import { notifyStoreOwner } from './email-template.service';
import { moneySubTypeFor } from './payment-methods';

type DBClient = { query: (text: string, params?: any[]) => Promise<any> };

// Ensures core system accounts exist for the given store. Idempotent.
/** Make sure a shop has the standard accounts. Returns all it has, so a posting need not look each one up. */
const ensureCoreAccounts = async (storeId: string, client?: DBClient): Promise<Account[]> => {
    const dbClient = client || db;
    // Define the standard chart of accounts we rely on
    const accounts: Array<{ number: string; name: string; type: Account['type']; sub: Account['subType']; debit: boolean; desc: string }> = [
        { number: '1010', name: 'Cash on Hand', type: 'asset', sub: 'cash', debit: true, desc: 'Physical cash and cash equivalents in the register.' },
        // Money received other than notes and coins, kept apart so each balance
        // can be checked against its own statement (the drawer, the MoMo
        // statement, the bank statement).
        { number: '1020', name: 'Mobile Money', type: 'asset', sub: 'mobile_money', debit: true, desc: 'MTN, Airtel and other mobile-money takings and payments.' },
        { number: '1030', name: 'Bank', type: 'asset', sub: 'bank', debit: true, desc: 'Card payments and bank transfers.' },
        { number: '1100', name: 'Accounts Receivable', type: 'asset', sub: 'accounts_receivable', debit: true, desc: 'Money owed to the business by customers.' },
        { number: '1200', name: 'Inventory', type: 'asset', sub: 'inventory', debit: true, desc: 'Value of all products available for sale.' },
        // VAT paid to suppliers, claimed back against VAT collected on sales.
        { number: '1300', name: 'VAT Input (recoverable)', type: 'asset', sub: 'vat_input', debit: true, desc: 'VAT paid on purchases, deducted from VAT owed on sales.' },
        { number: '2010', name: 'Accounts Payable', type: 'liability', sub: 'accounts_payable', debit: false, desc: 'Money owed to suppliers for inventory.' },
        { number: '2150', name: 'Goods Received Not Invoiced', type: 'liability', sub: 'gr_ir', debit: false, desc: 'GR/IR clearing: stock received but not yet invoiced (or invoiced but not yet received). Nets to zero once both occur.' },
        { number: '2200', name: 'Sales Tax Payable', type: 'liability', sub: 'sales_tax_payable', debit: false, desc: 'Sales tax collected, to be remitted to the government.' },
        { number: '2300', name: 'Store Credit Payable', type: 'liability', sub: 'store_credit_payable', debit: false, desc: 'Total outstanding store credit owed to customers.' },
        { number: '3010', name: "Owner's Equity", type: 'equity', sub: 'owner_equity', debit: false, desc: 'Initial investment and retained earnings.' },
        { number: '3020', name: "Owner's Drawings", type: 'equity', sub: 'owner_drawings', debit: true, desc: 'Goods and cash withdrawn from the business for personal use.' },
        { number: '4010', name: 'Sales Revenue', type: 'revenue', sub: 'sales_revenue', debit: false, desc: 'Default account for revenue from sales.' },
        { number: '5010', name: 'Cost of Goods Sold', type: 'expense', sub: 'cogs', debit: true, desc: 'Default account for the cost of goods sold.' },
        // What the kitchen used: ingredients a stock count finds gone, and
        // kitchen purchases recorded as expenses. Cost of sales, so a
        // restaurant's gross margin is food cost against food sales.
        { number: '5030', name: 'Kitchen Cost', type: 'expense', sub: 'kitchen_cost', debit: true, desc: 'Ingredients used in the kitchen: stock-count usage and kitchen purchases.' },
        { number: '5020', name: 'Freight & Purchase Costs', type: 'expense', sub: 'freight_in', debit: true, desc: 'Shipping and tax on supplier purchases (not capitalised into inventory).' },
        { number: '6010', name: 'Rent Expense', type: 'expense', sub: undefined as any, debit: true, desc: 'Monthly rent for the store premises.' },
        { number: '6020', name: 'Inventory Adjustment Expense', type: 'expense', sub: 'inventory_adjustment', debit: true, desc: 'Expense from inventory shrinkage, damage, or adjustments.' },
        // Everyday running costs. The expense form's category buttons each post
        // to one of these by number, so "Utilities" can never land in Rent or
        // Cost of Goods Sold just because no better account existed.
        // A deliberate change to what stock is worth (a cost price corrected on
        // a product that already had one). Its own line, so it is never hidden
        // inside stock write-offs.
        { number: '6025', name: 'Stock Revaluation', type: 'expense', sub: 'stock_revaluation', debit: true, desc: 'Change in stock value from correcting a product cost price.' },
        { number: '6030', name: 'Utilities', type: 'expense', sub: undefined as any, debit: true, desc: 'Electricity, water, internet and phone.' },
        { number: '6040', name: 'Salaries & Wages', type: 'expense', sub: undefined as any, debit: true, desc: 'Pay for staff and casual workers.' },
        { number: '6050', name: 'Transport & Fuel', type: 'expense', sub: undefined as any, debit: true, desc: 'Fuel, transport and delivery costs.' },
        { number: '6060', name: 'Marketing & Advertising', type: 'expense', sub: undefined as any, debit: true, desc: 'Adverts, flyers, promotions and signage.' },
        { number: '6070', name: 'Taxes & Licences', type: 'expense', sub: undefined as any, debit: true, desc: 'Council levies, trading licences and business taxes (not sales tax collected).' },
        { number: '6080', name: 'Shop Supplies', type: 'expense', sub: undefined as any, debit: true, desc: 'Bags, cleaning materials, stationery and small items used in the shop.' },
        // What the drawer was over or short by at closing. A shortage is a
        // cost (debit); a surplus nets it down. Its own line, so a till that is
        // short every week shows up on the P&L instead of vanishing.
        { number: '6095', name: 'Cash Over/Short', type: 'expense', sub: 'cash_over_short', debit: true, desc: 'Difference between the cash counted at closing and what the till expected.' },
        { number: '6090', name: 'Other Expenses', type: 'expense', sub: undefined as any, debit: true, desc: 'Running costs that fit no other category.' },
    ];

    // Insert missing accounts for this store.
    //
    // A system account is identified by its sub_type, not its number: an owner
    // who renumbered Cash on Hand still has a Cash on Hand. Inserting by number
    // alone created a second account of the same kind beside the renumbered
    // one (and only the unique index stopped it from being used). Renumbering a
    // system account is now refused at the controller, and this guard keeps an
    // already-renumbered store from being given a duplicate.
    const readAll = async () => (await dbClient.query('SELECT * FROM accounts WHERE store_id = $1', [storeId])).rows;
    const existing = await readAll();
    const numbers = new Set(existing.map((r: any) => String(r.number)));
    const subTypes = new Set(existing.map((r: any) => r.sub_type).filter(Boolean).map(String));
    const missing = accounts.filter(a => !(a.sub && subTypes.has(a.sub)) && !numbers.has(a.number));
    if (missing.length > 0) {
        // One statement behind a per-shop lock. Two tills making a new shop's
        // first sales together used to insert these row by row at the same
        // time, deadlock, and one of the two sales was refused.
        await dbClient.query(
            `INSERT INTO accounts (id, name, number, type, sub_type, is_debit_normal, description, balance, store_id)
             SELECT v.id, v.name, v.number, v.type, v.sub_type, v.debit, v.description, 0, $1
               FROM (SELECT pg_advisory_xact_lock(hashtext('core-accounts:' || $1::text))) AS lock,
                    unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::boolean[], $8::text[])
                        AS v(id, name, number, type, sub_type, debit, description)
             ON CONFLICT DO NOTHING`,
            [
                storeId, missing.map(() => generateId('acc')), missing.map(a => a.name), missing.map(a => a.number),
                missing.map(a => a.type), missing.map(a => a.sub ?? null), missing.map(a => a.debit), missing.map(a => a.desc),
            ],
        );
    }

    // Backfill: stores created before Owner's Equity carried a sub_type need it
    // tagged so 'Initial Stock' capitalisation can find the account by sub_type.
    const untagged = existing.some((r: any) => String(r.number) === '3010' && !r.sub_type);
    if (untagged) {
        await dbClient.query(
            "UPDATE accounts SET sub_type = 'owner_equity' WHERE store_id = $1 AND number = '3010' AND sub_type IS NULL",
            [storeId]
        );
    }
    return missing.length || untagged ? readAll() : existing;
};

export const findAccount = async (subType: Account['subType'], storeId: string, client?: DBClient) => {
    const dbClient = client || db;
    const result = await dbClient.query('SELECT * FROM accounts WHERE sub_type = $1 AND store_id = $2', [subType, storeId]);
    if (result.rowCount === 0) {
        console.warn(`Accounting Warning: System account with subType '${subType}' not found for store ${storeId}.`);
        return null;
    }
    return result.rows[0] as Account;
};

/**
 * A field off a row, read whichever way it is spelled.
 *
 * `db_client` hands rows back exactly as Postgres names them — snake_case —
 * but the `Product` and `Category` interfaces those rows are typed as are
 * camelCase, and nothing converts between the two on the way in. So
 * `product.categoryId` and `category.revenueAccountId` below were always
 * `undefined`, and a shop that mapped a category to its own revenue or COGS
 * account had that mapping silently ignored: everything posted to the store
 * defaults instead. Reading both spellings fixes it without depending on which
 * shape a caller happens to pass.
 */
const pick = (row: any, camel: string, snake: string): any => row?.[camel] ?? row?.[snake];

/**
 * The revenue or COGS account a product's category maps to, falling back to the
 * store's default when the category has no mapping of its own.
 *
 * One function rather than the same twelve lines in `recordSale`, `voidSale`
 * and `recordReturn`: those three MUST agree, or a void would reverse a sale
 * out of an account it was never posted to — the totals would still balance
 * while each account's own balance drifted, which is the hardest kind of
 * ledger error to find.
 *
 * `accountsMap` is a per-call cache, so a basket of twenty items in one
 * category costs one extra query rather than twenty.
 */
export const accountForCategory = async (
    product: any,
    categoryMap: Map<string, any>,
    accountsMap: Map<string, Account>,
    which: 'revenue' | 'cogs',
    fallback: Account,
    storeId: string,
    dbClient: DBClient,
): Promise<Account> => {
    // A room night's income is Room Revenue because it IS a room, not
    // because of whichever category it happens to be filed under: renaming
    // the "Rooms" category must not move a lodge's income into shop sales.
    if (which === 'revenue' && kindOf(product) === 'room') {
        const rooms = await namedRevenueAccount('4020', 'Room Revenue', 'Income from letting rooms.', storeId, dbClient, accountsMap);
        if (rooms) return rooms;
    }

    const categoryId = pick(product, 'categoryId', 'category_id');
    if (!categoryId) return fallback;

    const category = categoryMap.get(categoryId);
    const accountId = which === 'revenue'
        ? pick(category, 'revenueAccountId', 'revenue_account_id')
        : pick(category, 'cogsAccountId', 'cogs_account_id');
    if (!accountId) {
        // A menu section with no account of its own is food and drink: kept
        // apart from shop sales so a venue sees what the kitchen and the bar
        // earned. An owner's own mapping (above) always wins.
        if (which === 'revenue' && pick(category, 'onMenu', 'on_menu') === true) {
            const fnb = await namedRevenueAccount('4030', 'Food & Drink Sales', 'Income from the menu: food and drink.', storeId, dbClient, accountsMap);
            if (fnb) return fnb;
        }
        return fallback;
    }

    if (!accountsMap.has(accountId)) {
        const result = await dbClient.query(
            'SELECT * FROM accounts WHERE id = $1 AND store_id = $2',
            [accountId, storeId],
        );
        if (result.rowCount > 0) accountsMap.set(accountId, result.rows[0]);
    }
    // A mapping pointing at an account that has since been deleted falls back
    // rather than throwing: a sale must never fail to post.
    return accountsMap.get(accountId) || fallback;
};

/**
 * A revenue account the system creates by NUMBER (4020 Room Revenue, 4030 Food
 * & Drink Sales). sub_type stays NULL on purpose — the same shape as 6010 Rent —
 * so the unique (store_id, sub_type) index is never involved. Created on first
 * use; an owner who renamed it keeps their name. Cached in `accountsMap` under
 * the number so a basket of twenty dishes costs one lookup.
 */
const namedRevenueAccount = async (
    number: string, name: string, desc: string,
    storeId: string, dbClient: DBClient, accountsMap: Map<string, Account>,
): Promise<Account | null> => {
    const key = `#${number}`;
    if (accountsMap.has(key)) return accountsMap.get(key)!;
    await dbClient.query(
        `INSERT INTO accounts (id, name, number, type, sub_type, is_debit_normal, description, balance, store_id)
         VALUES ($1, $2, $3, 'revenue', NULL, FALSE, $4, 0, $5)
         ON CONFLICT (store_id, number) DO NOTHING`,
        [generateId('acc'), name, number, desc, storeId],
    );
    const r = await dbClient.query(`SELECT * FROM accounts WHERE store_id = $1 AND number = $2 LIMIT 1`, [storeId, number]);
    // A number an owner reused for something that is not revenue is left
    // alone: the line falls back to the default rather than posting income
    // into, say, an expense account.
    const acct = r.rows[0] && r.rows[0].type === 'revenue' ? (r.rows[0] as Account) : null;
    if (acct) accountsMap.set(key, acct);
    return acct;
};

/** The cost of one unit of a product, however the row or line spells it. */
const unitCostOf = (product: any): number =>
    Number(pick(product, 'costPrice', 'cost_price')) || 0;

/**
 * Does this product's stock get counted?
 *
 * Rows reach here both as camelCase API objects and as raw pg rows, so both
 * spellings are checked. Missing means yes, which every ordinary retail
 * product is.
 */
const tracksStock = (product: any): boolean => rulesFor(kindOf(product)).postsCostOfSale;

/**
 * Which money account a payment method lands in — see services/payment-methods,
 * the one rule shared with the till and the clients.
 */
export { moneySubTypeFor };

/** The money account for a payment method (falls back to Cash on Hand). */
const moneyAccountFor = async (method: string | null | undefined, storeId: string, dbClient: DBClient): Promise<Account | null> =>
    (await findAccount(moneySubTypeFor(method), storeId, dbClient)) || (await findAccount('cash', storeId, dbClient));

/**
 * A sale's payments, grouped by the money account they belong in. Uses the
 * payments on the sale object when present, else reads them from the
 * payments table. Totals are scaled to `amountPaid` so the entry always
 * balances; with no payment rows the whole amount is cash.
 */
const moneyLinesForSale = async (
    sale: any, amountPaid: number, storeId: string, dbClient: DBClient,
    find: (sub: any) => Promise<Account | null> | Account | null = sub => findAccount(sub, storeId, dbClient),
) => {
    let pays: { amount: number; method: string }[] = Array.isArray(sale.payments) ? sale.payments : [];
    if (pays.length === 0 && sale.transactionId) {
        const r = await dbClient.query('SELECT amount, method FROM payments WHERE sale_id = $1 AND store_id = $2', [sale.transactionId, storeId]);
        pays = r.rows;
    }
    const groups = new Map<string, number>();
    const paidSum = pays.reduce((a, p) => a + (Number(p.amount) || 0), 0);
    if (paidSum <= 0) {
        groups.set('cash', amountPaid);
    } else {
        for (const p of pays) {
            const key = moneySubTypeFor(p.method);
            groups.set(key, (groups.get(key) || 0) + (Number(p.amount) || 0) * (amountPaid / paidSum));
        }
    }
    const out: { account: Account; amount: number; sub: string }[] = [];
    for (const [sub, amount] of groups) {
        const account = (await find(sub)) || (await find('cash'));
        if (account && amount > 0.001) out.push({ account, amount: round2(amount), sub });
    }
    // Rounding: make the lines add up to amountPaid exactly.
    const drift = round2(amountPaid - out.reduce((a, l) => a + l.amount, 0));
    if (out.length && Math.abs(drift) >= 0.01) out[0].amount = round2(out[0].amount + drift);
    return out;
};

/** Thrown when a posting falls in a closed period. `status` lets controllers answer 409. */
export class BooksLockedError extends Error {
    // 423 Locked, never 409. Offline tills read 409 as "already recorded, drop
    // it" — a sale refused for a closed period was being thrown away as if it
    // were a duplicate. 423 is a refusal the till must keep and show.
    status = 423;
    code = 'BOOKS_LOCKED';
    constructor(public lockedUntil: string) {
        super(`The books are closed up to ${lockedUntil}. Record this on a later date, or reopen the period in Books → Reports.`);
    }
}

/**
 * Answer a closed-period refusal, if that is what `error` is. Returns true when
 * it answered. Every controller uses this, so the status and shape never drift.
 */
export const sendIfBooksLocked = (res: { status: (n: number) => { json: (b: any) => any } }, error: any): boolean => {
    if (error?.code !== 'BOOKS_LOCKED') return false;
    res.status(423).json({ message: error.message, code: 'BOOKS_LOCKED', booksLockedUntil: error.lockedUntil });
    return true;
};

/** The date the books are closed up to (YYYY-MM-DD), or null when open. */
export const booksLockedUntil = async (storeId: string, client?: DBClient): Promise<string | null> => {
    const r = await (client || db).query('SELECT books_locked_until FROM store_settings WHERE store_id = $1', [storeId]);
    const v = r.rows[0]?.books_locked_until;
    if (!v) return null;
    return typeof v === 'string' ? v.slice(0, 10) : new Date(v).toISOString().slice(0, 10);
};

/** Throw BooksLockedError when `date` is on or before the lock date. */
export const assertOpenPeriod = async (storeId: string, date: string | Date | undefined | null, client?: DBClient) => {
    const lock = await booksLockedUntil(storeId, client);
    if (!lock) return;
    const day = (date ? new Date(date) : new Date()).toISOString().slice(0, 10);
    if (day <= lock) throw new BooksLockedError(lock);
};

const addJournalEntry = async (entry: Omit<JournalEntry, 'id'>, storeId: string, client?: DBClient) => {
    const dbClient = client || db;
    const entryId = generateId('je');

    // Closed periods stay closed: every posting passes through here, so nothing
    // can land in a month whose figures have been finalised.
    await assertOpenPeriod(storeId, entry.date, dbClient);

    // A line's side says which way it moves; its amount is never negative.
    // A negative amount silently flips the side (a "payment" of -500 booked
    // money IN while claiming money out), so it is refused, not posted.
    const bad = entry.lines.find(l => !Number.isFinite(Number(l.amount)) || Number(l.amount) < 0);
    if (bad) {
        throw new Error(`Invalid journal line ("${entry.description}"): ${bad.accountName} ${bad.type} ${bad.amount}. Amounts must be zero or more.`);
    }

    // Double-entry integrity: refuse to post an unbalanced entry. Throwing here
    // aborts the surrounding DB transaction so the books never drift out of balance.
    const totalDebits = entry.lines.filter(l => l.type === 'debit').reduce((sum, l) => sum + l.amount, 0);
    const totalCredits = entry.lines.filter(l => l.type === 'credit').reduce((sum, l) => sum + l.amount, 0);
    if (Math.abs(totalDebits - totalCredits) > 0.01) {
        throw new Error(`Unbalanced journal entry ("${entry.description}"): debits ${totalDebits.toFixed(2)} ≠ credits ${totalCredits.toFixed(2)}.`);
    }

    // source_line_id is unique per store: a payment that is already booked
    // fails here instead of posting twice.
    await dbClient.query('INSERT INTO journal_entries (id, date, description, source_type, source_id, store_id, source_line_id) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [entryId, entry.date, entry.description, entry.source.type, entry.source.id, storeId, entry.source.lineId ?? null]
    );

    // Three statements however many lines: each line used to cost three.
    const accountIds = entry.lines.map(l => l.accountId);
    const types = entry.lines.map(l => l.type);
    const amounts = entry.lines.map(l => Number(l.amount));
    await dbClient.query(
        `INSERT INTO journal_entry_lines (journal_entry_id, account_id, type, amount, account_name, store_id)
         SELECT $1, v.account_id, v.type, v.amount, v.account_name, $2
           FROM unnest($3::text[], $4::text[], $5::numeric[], $6::text[]) WITH ORDINALITY AS v(account_id, type, amount, account_name, place)
          ORDER BY v.place`,
        [entryId, storeId, accountIds, types, amounts, entry.lines.map(l => l.accountName)]);

    // Balances move by what the lines store (whole cents). The accounts are
    // locked first, in id order: two postings that touch the same accounts in
    // a different order would otherwise each hold what the other needs.
    // NO KEY, because the lines just saved hold a share of these same rows:
    // a full FOR UPDATE waits on every other sale doing the same, and deadlocks.
    await dbClient.query('SELECT id FROM accounts WHERE store_id = $1 AND id = ANY($2::text[]) ORDER BY id FOR NO KEY UPDATE', [storeId, accountIds]);
    await dbClient.query(
        `UPDATE accounts a SET balance = a.balance + CASE WHEN a.is_debit_normal THEN v.net ELSE -v.net END
           FROM (SELECT account_id, SUM(CASE WHEN type = 'debit' THEN ROUND(amount, 2) ELSE -ROUND(amount, 2) END) AS net
                   FROM unnest($2::text[], $3::text[], $4::numeric[]) AS l(account_id, type, amount) GROUP BY account_id) v
          WHERE a.id = v.account_id AND a.store_id = $1`,
        [storeId, accountIds, types, amounts]);

    return entryId;
};

const recordSale = async (sale: Sale, client?: DBClient, storeIdParam?: string) => {
    const dbClient = client || db;
    const storeId = storeIdParam || (sale as any).store_id;
    if (!storeId) {
        console.warn('recordSale: Missing store_id; aborting journal entry.');
        return;
    }

    const productIds = sale.cart.map(i => i.productId);
    if (productIds.length === 0) return;

    // Every account this sale can touch, read once.
    const accounts = await ensureCoreAccounts(storeId, dbClient);
    const find = (sub: string) => accounts.find((a: any) => a.sub_type === sub) ?? null;

    const allProductsResult = await dbClient.query('SELECT * FROM products WHERE id = ANY($1::text[]) AND store_id = $2', [productIds, storeId]);
    const allProducts: Product[] = allProductsResult.rows;

    const allCategoriesResult = await dbClient.query('SELECT * FROM categories WHERE store_id = $1', [storeId]);
    const allCategories: Category[] = allCategoriesResult.rows;

    const revenueByAccount = new Map<string, { account: Account, amount: number }>();
    const cogsByAccount = new Map<string, { account: Account, amount: number }>();

    const defaultRevenueAccount = find('sales_revenue');
    const defaultCogsAccount = find('cogs');
    const inventoryAccount = find('inventory');
    const taxAccount = find('sales_tax_payable');
    const cashAccount = find('cash');
    const arAccount = find('accounts_receivable');
    const storeCreditAccount = find('store_credit_payable');

    if (!inventoryAccount || !taxAccount || !cashAccount || !defaultRevenueAccount || !defaultCogsAccount || !arAccount) {
        // Throw, never return quietly: a sale that cannot be posted must not
        // be recorded at all. Returning here used to leave a sale (and its
        // stock movement) with no journal entry, so the books and the sales
        // list disagreed with nothing to say why.
        throw new Error(`Accounting: the core accounts for sales are not configured for store ${storeId}.`);
    }

    const productMap = new Map(allProducts.map(p => [p.id, p]));
    const categoryMap = new Map(allCategories.map(c => [c.id, c]));

    const accountsMap = new Map<string, Account>(accounts.map(a => [a.id, a]));
    for (const a of accounts) if (a.type === 'revenue') accountsMap.set(`#${a.number}`, a);

    // Revenue is recognised NET of order-level discounts (sales.subtotal is the
    // pre-discount cart value). Prorating (subtotal − discount) across the lines
    // keeps the entry balanced: Dr cash/AR (= total) equals Cr net revenue + tax.
    const totalCartValue = sale.cart.reduce((acc, item) => acc + item.price * item.quantity, 0);
    const netRevenueBase = Number(sale.subtotal) - Number(sale.discount || 0);
    const discountRatio = totalCartValue > 0 ? netRevenueBase / totalCartValue : 1;

    for (const item of sale.cart) {
        const product = productMap.get(item.productId);
        if (!product) continue;

        const revenueAccount = await accountForCategory(
            product, categoryMap, accountsMap, 'revenue', defaultRevenueAccount, storeId, dbClient,
        );
        const itemRevenue = (item.price * item.quantity) * discountRatio;
        const currentRevenue = revenueByAccount.get(revenueAccount.id) || { account: revenueAccount, amount: 0 };
        currentRevenue.amount += itemRevenue;
        revenueByAccount.set(revenueAccount.id, currentRevenue);

        const cogsAccount = await accountForCategory(
            product, categoryMap, accountsMap, 'cogs', defaultCogsAccount, storeId, dbClient,
        );
        // Use the cost captured on the line at sale time so a void/return reverses
        // the exact COGS originally posted, and it matches sale_items.cost_at_sale.
        //
        // Falling back to the product's own cost is guarded by whether it holds
        // stock: a line that never moved any has no inventory to relieve, so
        // posting COGS for it credited the Inventory account for a plate of
        // food that was never on a shelf. A line that DID record a cost still
        // reverses exactly that, so old sales void correctly.
        const itemCogs = ((item as any).costPrice ?? (tracksStock(product) ? unitCostOf(product) : 0)) * item.quantity;
        const currentCogs = cogsByAccount.get(cogsAccount.id) || { account: cogsAccount, amount: 0 };
        currentCogs.amount += itemCogs;
        cogsByAccount.set(cogsAccount.id, currentCogs);
    }

    const totalCogs = Array.from(cogsByAccount.values()).reduce((sum, item) => sum + item.amount, 0);

    const amountPaid = Number(sale.amountPaid || 0);
    const storeCreditUsed = Number(sale.storeCreditUsed || 0);
    // `sales.total` is what the customer still had to settle AFTER store credit
    // (sales.controller: total = subtotal − discount + tax − storeCreditUsed),
    // so the amount left on account is total − paid. Subtracting the store
    // credit a second time under-stated AR by exactly the credit used, and an
    // unpaid or part-paid sale using store credit could not post at all.
    const balanceDue = Number(sale.total) - amountPaid;

    const journalLines: JournalEntryLine[] = [
        { accountId: taxAccount.id, accountName: taxAccount.name, type: 'credit', amount: sale.tax },
        { accountId: inventoryAccount.id, accountName: inventoryAccount.name, type: 'credit', amount: totalCogs },
    ];

    // Online-order delivery fee is part of sale.total (debited to cash/AR
    // below) so it needs a matching credit line to keep the entry balanced.
    const deliveryFee = Number((sale as any).deliveryFee || 0);
    if (deliveryFee > 0.001) {
        journalLines.push({ accountId: defaultRevenueAccount.id, accountName: defaultRevenueAccount.name, type: 'credit', amount: deliveryFee });
    }

    if (amountPaid > 0) {
        // Each payment method to its own money account (cash / mobile money / bank).
        const moneyLines = await moneyLinesForSale(sale, amountPaid, storeId, dbClient, find);
        for (const ml of moneyLines) {
            if (ml.sub === 'cash' && moneyLines.length === 1 && sale.cashReceived && sale.changeDue && sale.cashReceived > 0) {
                // Explicitly record gross cash in and change out for better audit trail
                journalLines.push({ accountId: ml.account.id, accountName: ml.account.name, type: 'debit', amount: sale.cashReceived });
                journalLines.push({ accountId: ml.account.id, accountName: ml.account.name, type: 'credit', amount: sale.changeDue });
            } else {
                journalLines.push({ accountId: ml.account.id, accountName: ml.account.name, type: 'debit', amount: ml.amount });
            }
        }
    }
    if (storeCreditUsed > 0 && storeCreditAccount) {
        journalLines.push({ accountId: storeCreditAccount.id, accountName: storeCreditAccount.name, type: 'debit', amount: storeCreditUsed });
    }
    if (balanceDue > 0.001) {
        journalLines.push({ accountId: arAccount.id, accountName: arAccount.name, type: 'debit', amount: balanceDue });
    }

    revenueByAccount.forEach(({ account, amount }) => {
        journalLines.push({ accountId: account.id, accountName: account.name, type: 'credit', amount: amount });
    });

    cogsByAccount.forEach(({ account, amount }) => {
        journalLines.push({ accountId: account.id, accountName: account.name, type: 'debit', amount: amount });
    });

    const customerName = sale.customerName || 'Walk-in Customer';
    let description = `Sale to ${customerName}`;
    if (sale.transactionId && sale.transactionId !== 'undefined') {
        description += ` - ID ${sale.transactionId}`;
    }

    await addJournalEntry({
        date: sale.timestamp,
        description: description,
        source: { type: 'sale', id: sale.transactionId },
        lines: journalLines.filter(line => line.amount > 0.001)
    }, storeId, dbClient);
};

/**
 * What is left of a sale once its returns are taken out, and how that remainder
 * was settled. The one calculation behind a cancel, so a cancel after returns
 * reverses only what the returns did not.
 *
 *   value      — revenue + tax still standing on the sale (gross)
 *   ar         — of that, still owed by the customer (Accounts Receivable)
 *   storeCredit— settled with the customer's store credit, not yet given back
 *   money      — settled in money (cash / mobile money / bank), not yet refunded
 *
 * Settlement is unwound in that order: what is owed is simply forgiven first,
 * then store credit goes back to the customer, then money.
 */
export const saleRemainder = async (transactionId: string, storeId: string, client?: DBClient) => {
    const dbClient = client || db;
    const saleRes = await dbClient.query('SELECT * FROM sales WHERE transaction_id = $1 AND store_id = $2', [transactionId, storeId]);
    if (!saleRes.rowCount) throw new Error(`Sale ${transactionId} not found`);
    const sale = saleRes.rows[0];
    const items = (await dbClient.query(
        `SELECT si.id, si.product_id, si.quantity, si.returned_quantity, si.price_at_sale, si.cost_at_sale, p.category_id, p.track_stock, p.item_kind
           FROM sale_items si LEFT JOIN products p ON p.id = si.product_id AND p.store_id = si.store_id
          WHERE si.sale_id = $1 AND si.store_id = $2`,
        [transactionId, storeId],
    )).rows;
    const rets = (await dbClient.query(
        `SELECT COALESCE(SUM(tax_amount), 0) AS tax,
                COALESCE(SUM(store_credit_restored), 0) AS sc,
                COALESCE(SUM(refund_amount - store_credit_restored) FILTER (WHERE refund_method IN ('on_account', 'accounts_receivable')), 0) AS ar,
                COALESCE(SUM(refund_amount - store_credit_restored) FILTER (WHERE refund_method NOT IN ('on_account', 'accounts_receivable', 'store_credit') OR refund_method IS NULL), 0) AS money
           FROM returns WHERE original_sale_id = $1 AND store_id = $2`,
        [transactionId, storeId],
    )).rows[0];

    const cartValue = items.reduce((a: number, i: any) => a + Number(i.price_at_sale) * Number(i.quantity), 0);
    const netRevenueBase = Number(sale.subtotal) - Number(sale.discount || 0);
    const ratio = cartValue > 0 ? netRevenueBase / cartValue : 1;
    const lines = items.map((i: any) => {
        const left = Math.max(0, Number(i.quantity) - Number(i.returned_quantity || 0));
        return {
            saleItemId: i.id,
            productId: i.product_id,
            categoryId: i.category_id,
            trackStock: i.track_stock,
            itemKind: i.item_kind,
            quantity: left,
            revenue: Number(i.price_at_sale) * left * ratio,
            cost: Number(i.cost_at_sale || 0) * left,
        };
    });
    const revenue = lines.reduce((a: number, l: any) => a + l.revenue, 0) + Number(sale.delivery_fee || 0);
    const tax = Math.max(0, Number(sale.tax) - Number(rets.tax));
    const value = round2(revenue + tax);

    const outstanding = Math.max(0, round2(Number(sale.total) - Number(sale.amount_paid) - Number(rets.ar)));
    const scLeft = Math.max(0, round2(Number(sale.store_credit_used || 0) - Number(rets.sc)));
    const moneyLeft = Math.max(0, round2(Number(sale.amount_paid) - Number(rets.money)));

    let rest = value;
    const ar = Math.min(rest, outstanding); rest = round2(rest - ar);
    const storeCredit = Math.min(rest, scLeft); rest = round2(rest - storeCredit);
    // Whatever remains was paid in money. Never more than was received: the
    // last cents of rounding go to money rather than leaving the entry short.
    const money = rest;
    return { sale, lines, revenue: round2(revenue), tax: round2(tax), value, ar: round2(ar), storeCredit: round2(storeCredit), money: round2(money), moneyLeft };
};

/**
 * Reverse what is left of a sale (a cancellation). Posts one entry, dated now,
 * and returns how the remainder was unwound so the caller can move the
 * customer's balance and store credit by the same amounts.
 */
const voidSale = async (sale: Sale, client?: DBClient, storeIdParam?: string) => {
    const dbClient = client || db;
    const storeId = storeIdParam || (sale as any).storeId || (sale as any).store_id;
    if (!storeId) throw new Error('voidSale: missing store_id');

    await ensureCoreAccounts(storeId, dbClient);
    const rem = await saleRemainder(sale.transactionId, storeId, dbClient);

    const defaultRevenueAccount = await findAccount('sales_revenue', storeId, dbClient);
    const defaultCogsAccount = await findAccount('cogs', storeId, dbClient);
    const inventoryAccount = await findAccount('inventory', storeId, dbClient);
    const taxAccount = await findAccount('sales_tax_payable', storeId, dbClient);
    const arAccount = await findAccount('accounts_receivable', storeId, dbClient);
    const storeCreditAccount = await findAccount('store_credit_payable', storeId, dbClient);
    if (!inventoryAccount || !taxAccount || !defaultRevenueAccount || !defaultCogsAccount || !arAccount || !storeCreditAccount) {
        throw new Error(`Accounting: the core accounts for cancelling sales are not configured for store ${storeId}.`);
    }

    const categoryMap = new Map<string, any>((await dbClient.query('SELECT * FROM categories WHERE store_id = $1', [storeId])).rows.map((c: any) => [String(c.id), c]));
    const accountsMap = new Map<string, Account>();
    const revenueBy = new Map<string, { account: Account; amount: number }>();
    const cogsBy = new Map<string, { account: Account; amount: number }>();
    let totalCogs = 0;
    for (const l of rem.lines) {
        const product = { category_id: l.categoryId, item_kind: l.itemKind };
        const ra = await accountForCategory(product, categoryMap, accountsMap, 'revenue', defaultRevenueAccount, storeId, dbClient);
        const r = revenueBy.get(ra.id) || { account: ra, amount: 0 }; r.amount += l.revenue; revenueBy.set(ra.id, r);
        if (l.cost > 0) {
            const ca = await accountForCategory(product, categoryMap, accountsMap, 'cogs', defaultCogsAccount, storeId, dbClient);
            const c = cogsBy.get(ca.id) || { account: ca, amount: 0 }; c.amount += l.cost; cogsBy.set(ca.id, c);
            totalCogs += l.cost;
        }
    }
    const delivery = Number(rem.sale.delivery_fee || 0);
    if (delivery > 0.001) {
        const r = revenueBy.get(defaultRevenueAccount.id) || { account: defaultRevenueAccount, amount: 0 };
        r.amount += delivery; revenueBy.set(defaultRevenueAccount.id, r);
    }

    const lines: JournalEntryLine[] = [
        { accountId: taxAccount.id, accountName: taxAccount.name, type: 'debit', amount: rem.tax },
        { accountId: inventoryAccount.id, accountName: inventoryAccount.name, type: 'debit', amount: round2(totalCogs) },
        { accountId: arAccount.id, accountName: arAccount.name, type: 'credit', amount: rem.ar },
        { accountId: storeCreditAccount.id, accountName: storeCreditAccount.name, type: 'credit', amount: rem.storeCredit },
    ];
    revenueBy.forEach(({ account, amount }) => lines.push({ accountId: account.id, accountName: account.name, type: 'debit', amount: round2(amount) }));
    cogsBy.forEach(({ account, amount }) => lines.push({ accountId: account.id, accountName: account.name, type: 'credit', amount: round2(amount) }));
    if (rem.money > 0.001) {
        for (const ml of await moneyLinesForSale({ transactionId: sale.transactionId }, rem.money, storeId, dbClient)) {
            lines.push({ accountId: ml.account.id, accountName: ml.account.name, type: 'credit', amount: ml.amount });
        }
    }
    // Revenue was rounded per account; put any cent of drift on the largest
    // revenue line so the entry balances exactly.
    const dr = lines.filter(l => l.type === 'debit').reduce((a, l) => a + l.amount, 0);
    const cr = lines.filter(l => l.type === 'credit').reduce((a, l) => a + l.amount, 0);
    const drift = round2(cr - dr);
    if (Math.abs(drift) >= 0.01 && Math.abs(drift) <= 0.05) {
        const rl = lines.filter(l => l.type === 'debit' && revenueBy.has(l.accountId)).sort((a, b) => b.amount - a.amount)[0];
        if (rl) rl.amount = round2(rl.amount + drift);
    }

    await addJournalEntry({
        date: new Date().toISOString(),
        description: `VOID/CANCELLED Sale - ID ${sale.transactionId}`,
        source: { type: 'sale', id: sale.transactionId },
        lines: lines.filter(line => line.amount > 0.001),
    }, storeId, dbClient);

    return { ar: rem.ar, storeCredit: rem.storeCredit, money: rem.money, tax: rem.tax, lines: rem.lines };
};

/**
 * Standard double-entry treatment per adjustment reason:
 *  - "Receiving Stock" (purchase outside the PO receive flow):
 *      Dr Inventory / Cr Goods Received Not Invoiced — capitalises the goods and
 *      parks the payable in GR/IR (same treatment as PO reception), instead of
 *      crediting an expense account, which misstated the P&L.
 *  - "Personal Use": Dr Owner's Drawings (equity) / Cr Inventory — withdrawals
 *      by the owner are not a business expense.
 *  - "Initial Stock" (opening inventory on product creation):
 *      Dr Inventory / Cr Owner's Equity — a capital contribution, NOT an expense
 *      recovery (crediting the adjustment expense overstated net income by the
 *      full opening stock value).
 *  - Everything else (Stock Count, Damaged Goods, Theft, Return, Other):
 *      shrinkage/write-off — losses Dr Inventory Adjustment Expense / Cr Inventory;
 *      found stock reverses (Dr Inventory / Cr the expense as a recovery).
 */
const offsetSubTypeForAdjustment = (reason: string, kind: ItemKind = 'stock'): Account['subType'] => {
    if (reason === 'Receiving Stock') return 'gr_ir';
    if (reason === 'Personal Use') return 'owner_drawings';
    if (reason === 'Initial Stock') return 'owner_equity';
    // An ingredient that a count finds gone was COOKED: that is food cost,
    // cost of sales — not stock loss. Damage and theft stay losses whatever
    // the item is.
    if (kind === 'ingredient' && reason !== 'Damaged Goods' && reason !== 'Theft') return 'kitchen_cost';
    return 'inventory_adjustment';
};

const recordStockAdjustment = async (product: Product, oldQuantity: number, reason: string, client?: DBClient, storeIdParam?: string) => {
    const quantityChange = Number(product.stock) - Number(oldQuantity);
    if (quantityChange === 0) return;

    // Callers pass either a normalized Product (costPrice) or a raw DB row
    // (cost_price) — read both, otherwise the cost silently resolves to 0 and
    // the adjustment never reaches the books.
    const unitCost = Number((product as any).costPrice ?? (product as any).cost_price) || 0;
    const costOfChange = quantityChange * unitCost;
    if (Math.abs(costOfChange) < 0.01) return;

    const storeId = storeIdParam || (product as any).store_id;
    if (!storeId) {
        console.warn('recordStockAdjustment: Missing store_id; aborting journal entry.');
        return;
    }

    const dbClient = client || db;
    await ensureCoreAccounts(storeId, dbClient);

    const inventoryAccount = await findAccount('inventory', storeId, dbClient);
    const offsetAccount = await findAccount(offsetSubTypeForAdjustment(reason, kindOf(product)), storeId, dbClient)
        // Fall back to the generic adjustment account so the entry always posts balanced.
        || await findAccount('inventory_adjustment', storeId, dbClient);

    if (!inventoryAccount || !offsetAccount) {
        console.error('Accounting Error: Core accounts for stock adjustments are not configured for store', storeId);
        return;
    }

    const increase = costOfChange > 0;
    await addJournalEntry({
        date: new Date().toISOString(),
        description: `Inventory adjustment for ${product.name}. Reason: ${reason}.`,
        // The product id, so the books-health check can trace stock entries.
        source: { type: 'manual', id: (product as any).id },
        lines: [
            {
                accountId: inventoryAccount.id,
                accountName: inventoryAccount.name,
                type: increase ? 'debit' : 'credit',
                amount: Math.abs(costOfChange)
            },
            {
                accountId: offsetAccount.id,
                accountName: offsetAccount.name,
                type: increase ? 'credit' : 'debit',
                amount: Math.abs(costOfChange)
            }
        ]
    }, storeId, dbClient);
};

/**
 * Post a change in stock value against the right contra account:
 *   inventory_adjustment — counted gains/losses (stock takes, recounts);
 *   owner_equity         — opening stock brought into the business (imports);
 *   stock_revaluation    — a deliberate cost-price correction.
 */
const recordConsolidatedStockAdjustment = async (
    totalAdjustmentCost: number,
    description: string,
    client?: DBClient,
    storeId?: string,
    contraSubType: 'inventory_adjustment' | 'owner_equity' | 'stock_revaluation' | 'kitchen_cost' = 'inventory_adjustment',
    /** The product, when the change is about one, so the entry can be traced to it. */
    sourceId?: string,
) => {
    const dbClient = client || db;
    if (!storeId) {
        console.warn('recordConsolidatedStockAdjustment: Missing store_id; aborting journal entry.');
        return;
    }

    // Ensure system accounts exist for this store
    await ensureCoreAccounts(storeId, dbClient);

    const inventoryAccount = await findAccount('inventory', storeId, dbClient);
    const adjustmentAccount = (await findAccount(contraSubType, storeId, dbClient)) || (await findAccount('inventory_adjustment', storeId, dbClient));

    if (inventoryAccount && adjustmentAccount && Math.abs(totalAdjustmentCost) > 0.01) {
        await addJournalEntry({
            date: new Date().toISOString(),
            description: description,
            source: { type: 'manual', id: sourceId },
            lines: [
                {
                    accountId: inventoryAccount.id,
                    accountName: inventoryAccount.name,
                    type: totalAdjustmentCost > 0 ? 'debit' : 'credit',
                    amount: Math.abs(totalAdjustmentCost)
                },
                {
                    accountId: adjustmentAccount.id,
                    accountName: adjustmentAccount.name,
                    type: totalAdjustmentCost > 0 ? 'credit' : 'debit',
                    amount: Math.abs(totalAdjustmentCost)
                }
            ]
        }, storeId, dbClient);
    }
}

const recordReturn = async (returnInfo: Return, originalSale: Sale, client?: DBClient, storeIdParam?: string) => {
    const dbClient = client || db;
    const storeId = storeIdParam || (returnInfo as any).store_id || (originalSale as any).store_id;
    if (!storeId) {
        console.warn('recordReturn: Missing store_id; aborting journal entry.');
        return;
    }

    await ensureCoreAccounts(storeId, dbClient);

    const productIds = returnInfo.returnedItems.map(i => i.productId);
    if (productIds.length === 0) return;

    const allProductsResult = await dbClient.query('SELECT * FROM products WHERE id = ANY($1::text[]) AND store_id = $2', [productIds, storeId]);
    const allProducts: Product[] = allProductsResult.rows;

    const allCategoriesResult = await dbClient.query('SELECT * FROM categories WHERE store_id = $1', [storeId]);
    const allCategories: Category[] = allCategoriesResult.rows;

    const revenueByAccount = new Map<string, { account: Account, amount: number }>();
    const cogsByAccount = new Map<string, { account: Account, amount: number }>();

    const defaultRevenueAccount = await findAccount('sales_revenue', storeId, dbClient);
    const defaultCogsAccount = await findAccount('cogs', storeId, dbClient);
    const inventoryAccount = await findAccount('inventory', storeId, dbClient);
    const taxAccount = await findAccount('sales_tax_payable', storeId, dbClient);
    const cashAccount = await findAccount('cash', storeId, dbClient);
    const arAccount = await findAccount('accounts_receivable', storeId, dbClient);
    const storeCreditAccount = await findAccount('store_credit_payable', storeId, dbClient);

    if (!inventoryAccount || !taxAccount || !cashAccount || !defaultRevenueAccount || !defaultCogsAccount || !arAccount) {
        console.error("Accounting Error: Core accounts for returns are not configured", storeId);
        return;
    }

    // Where the refund goes. Two parts:
    //  - the share of the sale that was settled with store credit goes back to
    //    store credit, whatever the cashier picked — giving it back as cash
    //    would turn a voucher into money;
    //  - the rest goes where the refund method says. "Original method" splits
    //    it across the sale's own tenders in proportion, so a sale paid half in
    //    cash and half by MTN is refunded half to each (it used to go entirely
    //    to whichever tender happened to be recorded first).
    const refundTotal = round2(Number(returnInfo.refundAmount || 0));
    const storeCreditPart = Math.min(refundTotal, round2(Number((returnInfo as any).storeCreditRestored || 0)));
    const methodPart = round2(refundTotal - storeCreditPart);
    const creditLines: JournalEntryLine[] = [];
    if (storeCreditPart > 0.001) {
        if (!storeCreditAccount) throw new Error('Accounting: Store Credit Payable is not configured.');
        creditLines.push({ accountId: storeCreditAccount.id, accountName: storeCreditAccount.name, type: 'credit', amount: storeCreditPart });
    }
    if (methodPart > 0.001) {
        const method = returnInfo.refundMethod;
        if (method === 'accounts_receivable' || method === 'on_account') {
            creditLines.push({ accountId: arAccount.id, accountName: arAccount.name, type: 'credit', amount: methodPart });
        } else if (method === 'store_credit') {
            if (!storeCreditAccount) throw new Error('Accounting: Store Credit Payable is not configured.');
            creditLines.push({ accountId: storeCreditAccount.id, accountName: storeCreditAccount.name, type: 'credit', amount: methodPart });
        } else if (method === 'original_method') {
            for (const ml of await moneyLinesForSale({ transactionId: originalSale.transactionId }, methodPart, storeId, dbClient)) {
                creditLines.push({ accountId: ml.account.id, accountName: ml.account.name, type: 'credit', amount: ml.amount });
            }
        } else {
            const acc = (await moneyAccountFor(method, storeId, dbClient)) || cashAccount;
            creditLines.push({ accountId: acc.id, accountName: acc.name, type: 'credit', amount: methodPart });
        }
    }

    const productMap = new Map(allProducts.map(p => [p.id, p]));
    const categoryMap = new Map(allCategories.map(c => [c.id, c]));
    const accountsMap = new Map<string, Account>();

    // Calculate total returned "nominal" value (before discount)
    const nominalReturnedItemsValue = returnInfo.returnedItems.reduce((acc, item) => {
        const saleItem = originalSale.cart.find(si => si.productId === item.productId);
        const price = saleItem ? ((saleItem as any).priceAtSale || (saleItem as any).price || 0) : (productMap.get(item.productId)?.price || 0);
        return acc + price * item.quantity;
    }, 0);

    const returnedTax = Number(returnInfo.taxAmount || 0);
    // Revenue reversed is the plug that keeps the entry balanced against the ACTUAL
    // cash/credit refunded: refund = revenue reversed + tax reversed ⇒ revenue = refund − tax.
    // This guarantees Σdebits == Σcredits even when a partial/custom refund is issued.
    const targetRevenueReduction = Math.max(0, Number(returnInfo.refundAmount || 0) - returnedTax);

    for (const item of returnInfo.returnedItems) {
        const product = productMap.get(item.productId);
        if (!product) continue;

        const saleItem = originalSale.cart.find(si => si.productId === item.productId);
        const price = saleItem ? ((saleItem as any).priceAtSale || (saleItem as any).price || 0) : (product.price || 0);

        // Calculate item's portion of the revenue reduction.
        const nominalItemValue = price * item.quantity;
        const weight = nominalReturnedItemsValue > 0 ? (nominalItemValue / nominalReturnedItemsValue) : (1 / returnInfo.returnedItems.length);

        // Amount to debit from this item's revenue account (share of the balanced total)
        const itemRevenueReduction = targetRevenueReduction * weight;

        const revenueAccount = await accountForCategory(
            product, categoryMap, accountsMap, 'revenue', defaultRevenueAccount, storeId, dbClient,
        );

        const currentRevenue = revenueByAccount.get(revenueAccount.id) || { account: revenueAccount, amount: 0 };
        currentRevenue.amount += itemRevenueReduction;
        revenueByAccount.set(revenueAccount.id, currentRevenue);

        if (item.addToStock) {
            const cogsAccount = await accountForCategory(
                product, categoryMap, accountsMap, 'cogs', defaultCogsAccount, storeId, dbClient,
            );
            // Use historical cost if available. With no line to read, a
            // product that holds no stock contributes nothing: see postSaleJournal.
            const cost = saleItem
                ? ((saleItem as any).costAtSale || (saleItem as any).costPrice || 0)
                : (tracksStock(product) ? unitCostOf(product) : 0);
            const itemCogs = cost * item.quantity;
            const currentCogs = cogsByAccount.get(cogsAccount.id) || { account: cogsAccount, amount: 0 };
            currentCogs.amount += itemCogs;
            cogsByAccount.set(cogsAccount.id, currentCogs);
        }
    }

    const totalCogsReversed = Array.from(cogsByAccount.values()).reduce((sum, item) => sum + item.amount, 0);

    const journalLines: JournalEntryLine[] = [
        ...creditLines,
        { accountId: taxAccount.id, accountName: taxAccount.name, type: 'debit', amount: returnedTax },
    ];

    if (totalCogsReversed > 0) {
        journalLines.push({ accountId: inventoryAccount.id, accountName: inventoryAccount.name, type: 'debit', amount: totalCogsReversed });
    }

    revenueByAccount.forEach(({ account, amount }) => {
        // We use the calculated proportional revenue for each account
        // Note: the sum might slightly differ from returnedRevenueTotal due to rounding or manual refundAmount entry,
        // so we could proportionally adjust them to match returnedRevenueTotal exactly if needed.
        journalLines.push({ accountId: account.id, accountName: account.name, type: 'debit', amount: amount });
    });

    cogsByAccount.forEach(({ account, amount }) => {
        journalLines.push({ accountId: account.id, accountName: account.name, type: 'credit', amount: amount });
    });

    await addJournalEntry({
        date: returnInfo.timestamp,
        description: `Return for Sale ID ${originalSale.transactionId}`,
        source: { type: 'sale', id: returnInfo.id },
        lines: journalLines.filter(line => line.amount > 0.001)
    }, storeId, dbClient);

    // --- Trigger Email for Sales Return (configurable engine) ---
    if (parseFloat(returnInfo.refundAmount.toString()) >= 100) {
        await notifyStoreOwner('SALES_RETURN_PROCESSED', storeId, {
            refundAmount: returnInfo.refundAmount,
            transactionId: originalSale.transactionId,
        });
    }
    // --------------------------------------
};

const recordPurchaseOrderReception = async (poId: string, poNumber: string, receivedItems: { productId: string, quantity: number, costPrice: number }[], client?: DBClient, storeId?: string) => {
    const dbClient = client || db;
    if (!storeId) {
        console.warn('recordPurchaseOrderReception: Missing store_id; aborting journal entry.');
        return;
    }

    // Ensure system accounts exist for this store
    await ensureCoreAccounts(storeId, dbClient);

    const inventoryAccount = await findAccount('inventory', storeId, dbClient);
    const grirAccount = await findAccount('gr_ir', storeId, dbClient);
    if (!inventoryAccount || !grirAccount) {
        console.error("Accounting Error: Core accounts for purchases are not configured.");
        return;
    }

    const totalCost = receivedItems.reduce((acc, item) => acc + item.costPrice * item.quantity, 0);

    /**
     * Only what the stock counter counts becomes Inventory.
     *
     * Receiving something that holds no stock — a service, a made-to-order
     * item somebody put on a purchase order — used to debit Inventory for it,
     * and because its sale never relieves that debit the asset grew with every
     * delivery and never came back down. Its cost is incurred on receipt, so
     * it goes straight to cost of sales, which is also where the sale now
     * expects to find it.
     */
    const untrackedIds = new Set<string>();
    if (receivedItems.length > 0) {
        const flags = await dbClient.query(
            `SELECT id FROM products WHERE store_id = $1 AND id = ANY($2::text[]) AND item_kind NOT IN ('stock','ingredient')`,
            [storeId, receivedItems.map(i => i.productId)],
        );
        for (const row of flags.rows) untrackedIds.add(String(row.id));
    }
    const expensedCost = receivedItems
        .filter(i => untrackedIds.has(i.productId))
        .reduce((acc, item) => acc + item.costPrice * item.quantity, 0);
    const inventoryCost = totalCost - expensedCost;
    const cogsAccount = expensedCost > 0.001 ? await findAccount('cogs', storeId, dbClient) : null;

    if (totalCost > 0) {
        await addJournalEntry({
            date: new Date().toISOString(),
            description: `Received stock for PO ${poNumber}`,
            source: { type: 'purchase', id: poId },
            lines: [
                // Goods received: recognize inventory now; park the payable in GR/IR until
                // the supplier invoice moves it to Accounts Payable (prevents double-counting).
                { accountId: inventoryAccount.id, accountName: inventoryAccount.name, type: 'debit', amount: inventoryCost },
                // Anything that holds no stock is a cost the moment it arrives.
                // Falls back to Inventory only if the store has no cost-of-sales
                // account at all, so the entry can never post unbalanced.
                {
                    accountId: (cogsAccount || inventoryAccount).id,
                    accountName: (cogsAccount || inventoryAccount).name,
                    type: 'debit',
                    amount: expensedCost,
                },
                { accountId: grirAccount.id, accountName: grirAccount.name, type: 'credit', amount: totalCost },
            ].filter(line => line.amount > 0.001) as JournalEntryLine[],
        }, storeId, dbClient);

        // --- Trigger Email for PO Reception (configurable engine) ---
        await notifyStoreOwner('PO_RECEPTION_RECEIVED', storeId, {
            poNumber,
            totalCost,
            itemCount: receivedItems.length,
        });
        // --------------------------------------
    }
};

const recordCustomerPayment = async (sale: Sale, payment: Payment, client?: DBClient, storeIdParam?: string) => {
    const dbClient = client || db;
    const storeId = storeIdParam || (sale as any).store_id;
    if (!storeId) {
        console.warn('recordCustomerPayment: Missing store_id; aborting journal entry.');
        return;
    }

    // Ensure system accounts exist for this store
    await ensureCoreAccounts(storeId, dbClient);

    const cashAccount = await findAccount('cash', storeId, dbClient);
    const arAccount = await findAccount('accounts_receivable', storeId, dbClient);
    const storeCreditAccount = await findAccount('store_credit_payable', storeId, dbClient);

    if (!cashAccount || !arAccount) {
        console.error("Accounting Error: Core accounts for payments are not configured.");
        return;
    }

    let debitAccount = (await moneyAccountFor(payment.method, storeId, dbClient)) || cashAccount;
    if (payment.method === 'store_credit' && storeCreditAccount) {
        debitAccount = storeCreditAccount;
    }

    const invoiceRef = (sale.transactionId && sale.transactionId !== 'undefined')
        ? sale.transactionId
        : (sale.customerName || 'Walk-in Customer');

    let description = `Payment for Invoice ${invoiceRef}`;
    if (payment.reference) {
        description += ` (Ref: ${payment.reference})`;
    }

    await addJournalEntry({
        date: payment.date,
        description: description,
        source: { type: 'payment', id: sale.transactionId },
        lines: [
            { accountId: debitAccount.id, accountName: debitAccount.name, type: 'debit', amount: payment.amount },
            { accountId: arAccount.id, accountName: arAccount.name, type: 'credit', amount: payment.amount },
        ]
    }, storeId, dbClient);
};

/**
 * Splits a supplier invoice into the goods portion (clears GR/IR, which was
 * credited at goods cost when stock was received) and the non-goods portion
 * (shipping + purchase tax → Freight & Purchase Costs). Without the split,
 * GR/IR was debited at the PO TOTAL and never netted to zero, and freight/tax
 * never reached the P&L. Invoices not linked to a PO are all goods.
 */

const splitInvoiceForGl = async (invoice: SupplierInvoice, storeId: string, dbClient: DBClient): Promise<{ goods: number; other: number; tax?: number }> => {
    const amount = Number(invoice.amount) || 0;
    // A purchase-order bill kept in step with deliveries records exactly what it
    // posted; use that, so a reversal cancels it to the cent.
    const postedGoods = (invoice as any).postedGoods ?? (invoice as any).posted_goods;
    const postedOther = (invoice as any).postedOther ?? (invoice as any).posted_other;
    if (postedGoods !== null && postedGoods !== undefined) {
        const postedTax = Number((invoice as any).postedTax ?? (invoice as any).posted_tax) || 0;
        return { goods: Number(postedGoods) || 0, other: round2((Number(postedOther) || 0) - postedTax), tax: postedTax };
    }
    const poId = (invoice as any).purchaseOrderId || (invoice as any).purchase_order_id;
    if (poId) {
        const poRes = await dbClient.query('SELECT subtotal FROM purchase_orders WHERE id = $1 AND store_id = $2', [poId, storeId]);
        if (poRes.rowCount > 0) {
            const goods = Math.min(amount, Number(poRes.rows[0].subtotal) || 0);
            return { goods, other: round2(amount - goods) };
        }
    }
    return { goods: amount, other: 0 };
};

/**
 * A bill that is not for stock bought on a purchase order — electricity, a
 * repair, rent — has no goods receipt to clear, so it must not touch GR/IR.
 * Charging it there left the clearing account permanently in debit. Such a bill
 * names the account it is for (default: Other Expenses) and posts straight to
 * it. Bills recorded before this change carry no account and were posted to
 * GR/IR; they are reversed the way they were posted.
 */
const directDebitAccountFor = async (invoice: SupplierInvoice, storeId: string, dbClient: DBClient): Promise<Account | null> => {
    const poId = (invoice as any).purchaseOrderId || (invoice as any).purchase_order_id;
    const accId = (invoice as any).debitAccountId || (invoice as any).debit_account_id;
    if (poId || !accId) return null;
    const r = await dbClient.query('SELECT * FROM accounts WHERE id = $1 AND store_id = $2', [accId, storeId]);
    if (!r.rowCount) throw new Error('The account this bill is charged to does not belong to this shop.');
    return r.rows[0] as Account;
};

const recordSupplierInvoice = async (invoice: SupplierInvoice, client?: DBClient, storeIdParam?: string) => {
    const dbClient = client || db;
    const storeId = storeIdParam || (invoice as any).store_id;
    if (!storeId) {
        console.warn('recordSupplierInvoice: Missing store_id; aborting journal entry.');
        return;
    }

    // Ensure system accounts exist for this store
    await ensureCoreAccounts(storeId, dbClient);

    const grirAccount = await findAccount('gr_ir', storeId, dbClient);
    const apAccount = await findAccount('accounts_payable', storeId, dbClient);
    const freightAccount = await findAccount('freight_in', storeId, dbClient);
    if (!grirAccount || !apAccount) {
        console.error("Accounting Error: Core accounts for supplier invoices are not configured.");
        return;
    }

    const direct = await directDebitAccountFor(invoice, storeId, dbClient);
    if (direct) {
        await addJournalEntry({
            date: invoice.invoiceDate,
            description: `Supplier Invoice ${invoice.invoiceNumber} from ${invoice.supplierName}`,
            source: { type: 'purchase', id: invoice.id },
            lines: [
                { accountId: direct.id, accountName: direct.name, type: 'debit', amount: Number(invoice.amount) },
                { accountId: apAccount.id, accountName: apAccount.name, type: 'credit', amount: Number(invoice.amount) },
            ],
        }, storeId, dbClient);
        return;
    }

    const { goods, other, tax = 0 } = freightAccount
        ? await splitInvoiceForGl(invoice, storeId, dbClient)
        : { goods: Number(invoice.amount) || 0, other: 0, tax: 0 };
    const vatInAcc = tax > 0 ? await findAccount('vat_input', storeId, dbClient) : null;

    const lines: JournalEntryLine[] = [
        // Invoice received: clear the GR/IR liability into Accounts Payable. The goods
        // themselves were already capitalised to Inventory at reception time.
        { accountId: grirAccount.id, accountName: grirAccount.name, type: 'debit', amount: goods },
        { accountId: apAccount.id, accountName: apAccount.name, type: 'credit', amount: invoice.amount },
    ];
    if (other > 0 && freightAccount) {
        lines.push({ accountId: freightAccount.id, accountName: freightAccount.name, type: 'debit', amount: other });
    }
    if (tax > 0 && vatInAcc) {
        lines.push({ accountId: vatInAcc.id, accountName: vatInAcc.name, type: 'debit', amount: tax });
    }

    await addJournalEntry({
        date: invoice.invoiceDate,
        description: `Supplier Invoice ${invoice.invoiceNumber} from ${invoice.supplierName}`,
        source: { type: 'purchase', id: invoice.id },
        lines,
    }, storeId, dbClient);
};

const reverseSupplierInvoice = async (invoice: SupplierInvoice, client?: DBClient, storeIdParam?: string) => {
    const dbClient = client || db;
    const storeId = storeIdParam || (invoice as any).store_id;
    if (!storeId) {
        console.warn('reverseSupplierInvoice: Missing store_id; aborting journal entry.');
        return;
    }

    // Ensure system accounts exist for this store
    await ensureCoreAccounts(storeId, dbClient);

    const grirAccount = await findAccount('gr_ir', storeId, dbClient);
    const apAccount = await findAccount('accounts_payable', storeId, dbClient);
    const freightAccount = await findAccount('freight_in', storeId, dbClient);
    if (!grirAccount || !apAccount) {
        console.error("Accounting Error: Core accounts for reversing supplier invoices are not configured.");
        return;
    }

    const direct = await directDebitAccountFor(invoice, storeId, dbClient);
    if (direct) {
        await addJournalEntry({
            date: new Date().toISOString(),
            description: `REVERSAL: Supplier Invoice ${invoice.invoiceNumber} from ${invoice.supplierName}`,
            source: { type: 'purchase', id: invoice.id },
            lines: [
                { accountId: direct.id, accountName: direct.name, type: 'credit', amount: Number(invoice.amount) },
                { accountId: apAccount.id, accountName: apAccount.name, type: 'debit', amount: Number(invoice.amount) },
            ],
        }, storeId, dbClient);
        return;
    }

    // Mirror recordSupplierInvoice's split so the reversal cancels it exactly.
    const { goods, other, tax = 0 } = freightAccount
        ? await splitInvoiceForGl(invoice, storeId, dbClient)
        : { goods: Number(invoice.amount) || 0, other: 0, tax: 0 };
    const vatInAcc = tax > 0 ? await findAccount('vat_input', storeId, dbClient) : null;

    const lines: JournalEntryLine[] = [
        { accountId: grirAccount.id, accountName: grirAccount.name, type: 'credit', amount: goods },
        { accountId: apAccount.id, accountName: apAccount.name, type: 'debit', amount: invoice.amount },
    ];
    if (other > 0 && freightAccount) {
        lines.push({ accountId: freightAccount.id, accountName: freightAccount.name, type: 'credit', amount: other });
    }
    if (tax > 0 && vatInAcc) {
        lines.push({ accountId: vatInAcc.id, accountName: vatInAcc.name, type: 'credit', amount: tax });
    }

    await addJournalEntry({
        date: new Date().toISOString(),
        description: `REVERSAL: Supplier Invoice ${invoice.invoiceNumber} from ${invoice.supplierName}`,
        source: { type: 'purchase', id: invoice.id },
        lines,
    }, storeId, dbClient);
};

export interface BillSyncResult {
    poNumber: string;
    action: 'none' | 'created' | 'adjusted' | 'removed' | 'skipped';
    /** Bill amount before and after (0 when there was / is no bill). */
    before: number;
    after: number;
    reason?: string;
}

/**
 * Keep a purchase order's supplier bill equal to what has actually arrived.
 *
 * A bill used to be raised for the FULL order the moment it was placed, so
 * payables showed money owed for goods still on the road, or never coming,
 * since cancelling an order left its bill behind. Now the bill is the value
 * received: goods at order cost, plus that share of the order's tax and
 * delivery (all of it once everything is in). Run after every change to an
 * order (create, edit, cancel, receive), it posts only the difference from
 * what the bill has already put through the ledger:
 *     Dr GR/IR (goods) + Dr Freight & Purchase Costs (tax/delivery) / Cr A/P
 * and the reverse when it goes down. Money already paid is never un-billed.
 * A bill that falls to nothing, with nothing paid, is removed.
 */
const syncSupplierBillForPO = async (
    poId: string,
    storeId: string,
    client?: DBClient,
    opts: { dryRun?: boolean } = {},
): Promise<BillSyncResult> => {
    const dbClient = client || db;
    const poRes = await dbClient.query(
        'SELECT id, po_number, supplier_id, supplier_name, status, subtotal, total, tax FROM purchase_orders WHERE id = $1 AND store_id = $2',
        [poId, storeId],
    );
    if (!poRes.rowCount) return { poNumber: poId, action: 'skipped', before: 0, after: 0, reason: 'order not found' };
    const po = poRes.rows[0];
    const items = (await dbClient.query(
        'SELECT quantity, received_quantity, cost_price FROM purchase_order_items WHERE po_id = $1 AND store_id = $2',
        [poId, storeId],
    )).rows;

    const subtotal = Number(po.subtotal) || 0;
    const total = Number(po.total) || 0;
    // Never bill beyond what was ordered: a line showing more received than
    // ordered is a double-booked receipt (the bug fixed on 2026-11-16), not a
    // bigger delivery. scripts/reconcile_po_bills reports those for a recount.
    const receivedGoods = round2(items.reduce((s: number, i: any) =>
        s + Math.min(Number(i.received_quantity) || 0, Number(i.quantity) || 0) * (Number(i.cost_price) || 0), 0));
    const allReceived = items.length > 0
        && items.every((i: any) => (Number(i.received_quantity) || 0) >= (Number(i.quantity) || 0) - 0.0001);
    const extras = Math.max(0, round2(total - subtotal));
    const targetOther = receivedGoods <= 0 ? 0
        : allReceived ? extras
            : subtotal > 0 ? round2(extras * receivedGoods / subtotal) : 0;
    let targetGoods = receivedGoods;

    // VAT on the bill is claimed back (VAT Input) when the store itself charges
    // VAT; the rest of the extras (delivery) is a purchase cost (Freight). It
    // used to all be expensed, so VAT paid on stock was never recovered.
    const settingsRow = await dbClient.query('SELECT tax_rate FROM store_settings WHERE store_id = $1', [storeId]);
    const vatRegistered = (Number(settingsRow.rows[0]?.tax_rate) || 0) > 0;
    const poTax = Math.min(extras, Math.max(0, Number(po.tax) || 0));
    const targetTax = !vatRegistered || receivedGoods <= 0 ? 0
        : allReceived ? round2(poTax)
            : subtotal > 0 ? round2(poTax * receivedGoods / subtotal) : 0;

    const invRes = await dbClient.query(
        'SELECT * FROM supplier_invoices WHERE purchase_order_id = $1 AND store_id = $2 ORDER BY created_at LIMIT 1 FOR UPDATE',
        [poId, storeId],
    );
    const inv = invRes.rows[0];
    const before = inv ? Number(inv.amount) || 0 : 0;

    if (!inv && !po.supplier_id) {
        return { poNumber: po.po_number, action: 'skipped', before: 0, after: 0, reason: 'no supplier named yet' };
    }

    const paid = inv ? Number(inv.amount_paid) || 0 : 0;
    if (targetGoods + targetOther < paid) targetGoods = round2(paid - targetOther);
    const after = round2(targetGoods + targetOther);

    // What the bill has posted so far. Bills from before this change posted the
    // whole amount with the old rule: goods up to the order subtotal, the rest
    // to freight.
    let oldGoods = 0;
    let oldOther = 0;
    // VAT part of what was posted (inside posted_other); none on older bills.
    const oldTax = inv && inv.posted_tax !== null && inv.posted_tax !== undefined ? Number(inv.posted_tax) || 0 : 0;
    if (inv) {
        if (inv.posted_goods !== null && inv.posted_goods !== undefined) {
            oldGoods = Number(inv.posted_goods) || 0;
            oldOther = Number(inv.posted_other) || 0;
        } else {
            oldGoods = Math.min(before, subtotal);
            oldOther = round2(before - oldGoods);
        }
    }

    const dGoods = round2(targetGoods - oldGoods);
    const dOther = round2(targetOther - oldOther);
    const dTax = round2(targetTax - oldTax);
    const dFreight = round2(dOther - dTax);

    if (Math.abs(dGoods) < 0.005 && Math.abs(dOther) < 0.005 && Math.abs(dTax) < 0.005) {
        if (inv && (inv.posted_goods === null || inv.posted_goods === undefined) && !opts.dryRun) {
            await dbClient.query('UPDATE supplier_invoices SET posted_goods = $1, posted_other = $2, posted_tax = $3 WHERE id = $4 AND store_id = $5',
                [oldGoods, oldOther, oldTax, inv.id, storeId]);
        }
        return { poNumber: po.po_number, action: 'none', before, after: before };
    }

    const action: BillSyncResult['action'] = !inv ? 'created' : (after <= 0.005 && paid <= 0.005 ? 'removed' : 'adjusted');
    if (opts.dryRun) return { poNumber: po.po_number, action, before, after };

    await ensureCoreAccounts(storeId, dbClient);
    const grir = await findAccount('gr_ir', storeId, dbClient);
    const ap = await findAccount('accounts_payable', storeId, dbClient);
    const freight = await findAccount('freight_in', storeId, dbClient);
    const vatIn = await findAccount('vat_input', storeId, dbClient);
    if (!grir || !ap) throw new Error('Accounting Error: GR/IR or Accounts Payable is not configured for this store.');

    const invoiceId = inv?.id || generateId('inv-sup');
    const invoiceNumber = inv?.invoice_number || `INV-${po.po_number}`;
    const supplierName = po.supplier_name || inv?.supplier_name || 'Supplier';

    // Signed amounts to journal sides. With no freight account the extras ride on GR/IR.
    // VAT goes to VAT Input; with no VAT account it rides with freight.
    const vatSide = vatIn ? dTax : 0;
    const freightPart = vatIn ? dFreight : dOther;
    const goodsSide = freight ? dGoods : round2(dGoods + freightPart);
    const otherSide = freight ? freightPart : 0;
    const dTotal = round2(dGoods + dOther);
    const lines: JournalEntryLine[] = [];
    const push = (acc: Account, signedDebit: number) => {
        if (Math.abs(signedDebit) < 0.005) return;
        lines.push({ accountId: acc.id, accountName: acc.name, type: signedDebit > 0 ? 'debit' : 'credit', amount: Math.abs(signedDebit) });
    };
    push(grir, goodsSide);
    if (freight) push(freight, otherSide);
    if (vatIn) push(vatIn, vatSide);
    push(ap, -dTotal);

    if (lines.length > 0) {
        await addJournalEntry({
            date: new Date().toISOString(),
            description: !inv
                ? `Supplier Invoice ${invoiceNumber} from ${supplierName}`
                : `Supplier Invoice ${invoiceNumber} adjusted to goods received (${before.toFixed(2)} -> ${after.toFixed(2)})`,
            source: { type: 'purchase', id: invoiceId },
            lines,
        }, storeId, dbClient);
    }

    if (!inv) {
        const today = new Date();
        const due = new Date(today.getTime() + 30 * 24 * 60 * 60 * 1000);
        await dbClient.query(
            `INSERT INTO supplier_invoices (id, invoice_number, supplier_id, supplier_name, purchase_order_id, po_number, invoice_date, due_date, amount, amount_paid, status, store_id, posted_goods, posted_other, posted_tax)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, 'unpaid', $10, $11, $12, $13)`,
            [invoiceId, invoiceNumber, po.supplier_id, supplierName, po.id, po.po_number,
                today.toISOString().split('T')[0], due.toISOString().split('T')[0], after, storeId, targetGoods, targetOther, targetTax],
        );
    } else if (action === 'removed') {
        await dbClient.query('DELETE FROM supplier_invoices WHERE id = $1 AND store_id = $2', [inv.id, storeId]);
    } else {
        const status = paid >= after - 0.005 && after > 0 ? 'paid' : paid > 0.005 ? 'partially_paid' : 'unpaid';
        await dbClient.query(
            `UPDATE supplier_invoices SET amount = $1, posted_goods = $2, posted_other = $3, status = $4,
                    supplier_id = COALESCE($5, supplier_id), supplier_name = $6, posted_tax = $9
             WHERE id = $7 AND store_id = $8`,
            [after, targetGoods, targetOther, status, po.supplier_id, supplierName, inv.id, storeId, targetTax],
        );
    }

    return { poNumber: po.po_number, action, before, after };
};

const recordSupplierPayment = async (invoice: SupplierInvoice, payment: SupplierPayment, client?: DBClient, storeIdParam?: string) => {
    const dbClient = client || db;
    const storeId = storeIdParam || (invoice as any).store_id;
    if (!storeId) {
        console.warn('recordSupplierPayment: Missing store_id; aborting journal entry.');
        return;
    }

    // Ensure system accounts exist for this store
    await ensureCoreAccounts(storeId, dbClient);

    const cashAccount = await findAccount('cash', storeId, dbClient);
    const apAccount = await findAccount('accounts_payable', storeId, dbClient);
    if (!cashAccount || !apAccount) {
        console.error("Accounting Error: Core accounts for supplier payments are not configured.");
        return;
    }

    // Paid out of the account the method belongs to (cash / mobile money / bank).
    const paidFrom = (await moneyAccountFor(payment.method, storeId, dbClient)) || cashAccount;
    await addJournalEntry({
        date: payment.date,
        description: `Payment for supplier invoice ${invoice.invoiceNumber}`,
        // id ties it to the bill (payables per bill); lineId to this one payment.
        source: { type: 'payment', id: invoice.id, lineId: payment.id },
        lines: [
            { accountId: apAccount.id, accountName: apAccount.name, type: 'debit', amount: payment.amount },
            { accountId: paidFrom.id, accountName: paidFrom.name, type: 'credit', amount: payment.amount },
        ]
    }, storeId, dbClient);

    // --- Push Notification for Supplier Payment ---
    try {
        const { pushService } = await import('./push.service');
        await pushService.sendToStore(storeId, {
            title: 'Supplier Paid 💳',
            body: `Payment of ${payment.amount} made to ${invoice.supplierName} for Inv #${invoice.invoiceNumber}.`,
            url: `/accounting/suppliers`
        });
    } catch (pushErr) {
        console.error('Push failed for supplier payment:', pushErr);
    }

    // --- Trigger Email for Supplier Payment (configurable engine) ---
    await notifyStoreOwner('SUPPLIER_PAYMENT_MADE', storeId, {
        supplierName: invoice.supplierName,
        amount: payment.amount,
        invoiceNumber: invoice.invoiceNumber,
    });
    // ------------------------------------------
};

/**
 * Take back one supplier payment in the books, inside the caller's transaction.
 *
 * A payment posted since journals carried their payment id is reversed line by
 * line, to the very accounts it hit. An older one (no link) is reversed the way
 * it would have been posted: Dr the money account its method pays from, Cr
 * Accounts Payable. The void has its own line id, so it can only happen once.
 */
const voidSupplierPayment = async (
    invoice: { id: string; invoiceNumber: string },
    payment: { id: string; amount: number; method: string },
    reason: string,
    client: DBClient,
    storeId: string,
) => {
    const linked = await client.query(
        `SELECT l.account_id, l.account_name, l.type, l.amount
           FROM journal_entries je JOIN journal_entry_lines l ON l.journal_entry_id = je.id
          WHERE je.store_id = $1 AND je.source_line_id = $2`,
        [storeId, payment.id],
    );
    let lines: JournalEntryLine[];
    if (linked.rowCount > 0) {
        lines = linked.rows.map((r: any) => ({
            accountId: r.account_id,
            accountName: r.account_name,
            type: r.type === 'debit' ? 'credit' : 'debit',
            amount: Number(r.amount),
        }));
    } else {
        await ensureCoreAccounts(storeId, client);
        const cashAccount = await findAccount('cash', storeId, client);
        const apAccount = await findAccount('accounts_payable', storeId, client);
        if (!cashAccount || !apAccount) throw new Error('Accounting Error: Cash or Accounts Payable is not configured for this store.');
        const paidFrom = (await moneyAccountFor(payment.method, storeId, client)) || cashAccount;
        lines = [
            { accountId: paidFrom.id, accountName: paidFrom.name, type: 'debit', amount: Number(payment.amount) },
            { accountId: apAccount.id, accountName: apAccount.name, type: 'credit', amount: Number(payment.amount) },
        ];
    }
    await addJournalEntry({
        date: new Date().toISOString(),
        description: `Voided payment on supplier invoice ${invoice.invoiceNumber}${reason ? ` (${reason})` : ''}`,
        source: { type: 'payment', id: invoice.id, lineId: `void:${payment.id}` },
        lines,
    }, storeId, client);
};

const recordExpense = async (expense: any, client?: DBClient, storeIdParam?: string) => {
    const dbClient = client || db;
    const storeId = storeIdParam || (expense as any).store_id;
    if (!storeId) {
        console.warn('recordExpense: Missing store_id; aborting journal entry.');
        return;
    }

    // Ensure system accounts exist for this store
    await ensureCoreAccounts(storeId, dbClient);

    // Create journal entry: Debit Expense Account, Credit Payment Account (Cash or AP)
    await addJournalEntry({
        date: expense.date,
        description: `Expense: ${expense.description}`,
        source: { type: 'manual', id: expense.id },
        lines: [
            {
                accountId: expense.expenseAccountId,
                accountName: expense.expenseAccountName,
                type: 'debit',
                amount: expense.amount
            },
            {
                accountId: expense.paymentAccountId,
                accountName: expense.paymentAccountName,
                type: 'credit',
                amount: expense.amount
            }
        ]
    }, storeId, dbClient);

    // --- Push Notification for Expense ---
    try {
        const { pushService } = await import('./push.service');
        await pushService.sendToStore(storeId, {
            title: 'New Expense Recorded 💸',
            body: `An expense of ${expense.amount} for "${expense.description}" has been recorded.`,
            url: `/accounting/expenses`
        }, ['admin', 'superadmin']);
    } catch (pushErr) {
        console.error('Push failed for expense record:', pushErr);
    }

    // --- Trigger Email for Large Expense (configurable engine) ---
    // The "large" threshold is now the template's editable `minAmount` condition,
    // so the engine decides whether to send — no hardcoded 500 here.
    await notifyStoreOwner('LARGE_EXPENSE_RECORDED', storeId, {
        amount: expense.amount,
        description: expense.description,
    });
    // ---------------------------------------
};

/** The two sides of paying an expense that was taken on account: the debt, and the money. */
const expensePaymentLines = (expense: any, undo: boolean): JournalEntryLine[] => {
    const amount = Number(expense.amount);
    return [
        { accountId: expense.paymentAccountId, accountName: expense.paymentAccountName, type: undo ? 'credit' : 'debit', amount },
        { accountId: expense.settledAccountId, accountName: expense.settledAccountName, type: undo ? 'debit' : 'credit', amount },
    ];
};

/** Dr Accounts Payable / Cr the money it was paid from. The cost itself was booked when it was recorded. */
const recordExpensePayment = async (expense: any, client: DBClient, storeId: string) =>
    addJournalEntry({
        date: expense.settledOn,
        description: `Paid: Expense ${expense.description}`,
        source: { type: 'manual', id: expense.id },
        lines: expensePaymentLines(expense, false),
    }, storeId, client);

const reverseExpensePayment = async (expense: any, client: DBClient, storeId: string) =>
    addJournalEntry({
        date: new Date().toISOString(),
        description: `Reversal: Payment of expense ${expense.description}`,
        source: { type: 'manual', id: expense.id },
        lines: expensePaymentLines(expense, true),
    }, storeId, client);

const reverseExpense = async (expense: any, client?: DBClient, storeIdParam?: string) => {
    const dbClient = client || db;
    const storeId = storeIdParam || (expense as any).store_id;
    if (!storeId) {
        console.warn('reverseExpense: Missing store_id; aborting journal entry.');
        return;
    }

    // Ensure system accounts exist for this store
    await ensureCoreAccounts(storeId, dbClient);

    // Reverse the journal entry: Credit Expense Account, Debit Payment Account
    await addJournalEntry({
        date: new Date().toISOString(),
        description: `Reversal: Expense ${expense.description}`,
        source: { type: 'manual', id: expense.id },
        lines: [
            {
                accountId: expense.expenseAccountId,
                accountName: expense.expenseAccountName,
                type: 'credit',
                amount: expense.amount
            },
            {
                accountId: expense.paymentAccountId,
                accountName: expense.paymentAccountName,
                type: 'debit',
                amount: expense.amount
            }
        ]
    }, storeId, dbClient);

    // --- Push Notification for Expense Reversal ---
    try {
        const { pushService } = await import('./push.service');
        await pushService.sendToStore(storeId, {
            title: 'Expense Reversed ⚠️',
            body: `The expense "${expense.description}" of ${expense.amount} has been reversed.`,
            url: `/accounting/expenses`
        }, ['admin', 'superadmin']);
    } catch (pushErr) {
        console.error('Push failed for expense reversal:', pushErr);
    }
};

/**
 * Accounts nothing may be posted against by hand, because each is kept in step
 * with its own sub-ledger (customer balances, supplier bills, stock, store
 * credit, the GR/IR clearing, VAT). Used to refuse them as the "other side" of
 * a till movement or a store-credit adjustment.
 */
export const CONTROL_SUB_TYPES = ['accounts_receivable', 'accounts_payable', 'inventory', 'store_credit_payable', 'gr_ir', 'sales_tax_payable', 'vat_input'];

/** An account of this store, by id, or by its standard number as a fallback. */
const accountByIdOrNumber = async (storeId: string, dbClient: DBClient, id?: string | null, number?: string): Promise<Account | null> => {
    if (id) {
        const r = await dbClient.query('SELECT * FROM accounts WHERE id = $1 AND store_id = $2', [id, storeId]);
        return r.rows[0] || null;
    }
    if (number) {
        const r = await dbClient.query('SELECT * FROM accounts WHERE number = $1 AND store_id = $2', [number, storeId]);
        return r.rows[0] || null;
    }
    return null;
};

/** Thrown for a bad offset account; controllers answer 400. */
export class PostingInputError extends Error {
    status = 400;
    code = 'BAD_POSTING_INPUT';
}

/**
 * Money put into or taken out of the drawer that is not a sale.
 *
 * Cash moves, so Cash on Hand moves — against the account the money came from
 * or went to. Unless the caller names one: a pay-out is a running cost (Other
 * Expenses); a pay-in is the owner topping up the float (Owner's Equity).
 * Before this the till tracked these and the ledger never heard of them, so
 * Cash on Hand drifted from the drawer by every pay-out ever made.
 */
const recordCashMovement = async (
    m: { type: 'pay_in' | 'pay_out'; amount: number; reason: string; offsetAccountId?: string | null; movementId: string },
    storeId: string,
    client?: DBClient,
): Promise<Account> => {
    const dbClient = client || db;
    await ensureCoreAccounts(storeId, dbClient);
    const cash = await findAccount('cash', storeId, dbClient);
    if (!cash) throw new Error('Accounting: Cash on Hand is not configured.');
    const offset = m.offsetAccountId
        ? await accountByIdOrNumber(storeId, dbClient, m.offsetAccountId)
        : m.type === 'pay_out'
            ? await accountByIdOrNumber(storeId, dbClient, null, '6090')
            : await findAccount('owner_equity', storeId, dbClient);
    if (!offset) throw new PostingInputError('That account does not belong to this shop.');
    if (offset.id === cash.id) throw new PostingInputError('Pick where the money came from or went to — not the drawer itself.');
    const sub = (offset as any).sub_type ?? offset.subType;
    if (sub && CONTROL_SUB_TYPES.includes(sub)) {
        throw new PostingInputError(`${offset.name} is kept in step with its own records and cannot take a till movement.`);
    }
    const into = m.type === 'pay_in';
    await addJournalEntry({
        date: new Date().toISOString(),
        description: `Till ${into ? 'pay-in' : 'pay-out'}: ${m.reason}`.slice(0, 250),
        source: { type: 'manual', id: m.movementId },
        lines: [
            { accountId: cash.id, accountName: cash.name, type: into ? 'debit' : 'credit', amount: m.amount },
            { accountId: offset.id, accountName: offset.name, type: into ? 'credit' : 'debit', amount: m.amount },
        ],
    }, storeId, dbClient);
    return offset;
};

/**
 * The drawer counted at closing was over or short. The count is the truth about
 * the cash, so Cash on Hand is brought to it and the difference lands on its
 * own P&L line (Cash Over/Short).
 */
const recordCashOverShort = async (variance: number, sessionId: string, storeId: string, client?: DBClient) => {
    const v = round2(Number(variance) || 0);
    if (Math.abs(v) < 0.005) return;
    const dbClient = client || db;
    await ensureCoreAccounts(storeId, dbClient);
    const cash = await findAccount('cash', storeId, dbClient);
    const overShort = await findAccount('cash_over_short' as any, storeId, dbClient);
    if (!cash || !overShort) throw new Error('Accounting: Cash on Hand or Cash Over/Short is not configured.');
    const short = v < 0;
    await addJournalEntry({
        date: new Date().toISOString(),
        description: `Till ${sessionId} closed ${short ? 'short' : 'over'} by ${Math.abs(v).toFixed(2)}`,
        source: { type: 'manual', id: sessionId },
        lines: [
            { accountId: overShort.id, accountName: overShort.name, type: short ? 'debit' : 'credit', amount: Math.abs(v) },
            { accountId: cash.id, accountName: cash.name, type: short ? 'credit' : 'debit', amount: Math.abs(v) },
        ],
    }, storeId, dbClient);
};

/**
 * Change a customer's store credit, and post it. The ONLY way store credit is
 * given or taken outside a sale, a return or a cancel (which post their own).
 *
 * `customers.store_credit` is a sub-ledger of Store Credit Payable: the two
 * must move together or the liability on the balance sheet is not what the
 * shop owes its customers. The other side is what the credit was for:
 *   owner_equity  — opening balances brought over from paper books
 *   loyalty       — points redeemed (Marketing & Advertising, 6060)
 *   goodwill      — credit given or taken back by hand (Other Expenses, 6090)
 *
 * Refuses to take a customer below zero.
 */
const recordStoreCreditChange = async (
    c: { customerId: string; delta: number; reason: 'owner_equity' | 'loyalty' | 'goodwill'; description: string; sourceId?: string },
    storeId: string,
    client: DBClient,
) => {
    const delta = round2(Number(c.delta) || 0);
    if (Math.abs(delta) < 0.005) return;
    await ensureCoreAccounts(storeId, client);
    const upd = await client.query(
        `UPDATE customers SET store_credit = COALESCE(store_credit, 0) + $1
          WHERE id = $2 AND store_id = $3 AND COALESCE(store_credit, 0) + $1 >= -0.005
          RETURNING store_credit`,
        [delta, c.customerId, storeId],
    );
    if (!upd.rowCount) throw new PostingInputError('That would leave the customer with less than no store credit.');
    const scp = await findAccount('store_credit_payable', storeId, client);
    const offset = c.reason === 'owner_equity'
        ? await findAccount('owner_equity', storeId, client)
        : await accountByIdOrNumber(storeId, client, null, c.reason === 'loyalty' ? '6060' : '6090');
    if (!scp || !offset) throw new Error('Accounting: the accounts for store credit are not configured.');
    const up = delta > 0;
    await addJournalEntry({
        date: new Date().toISOString(),
        description: c.description.slice(0, 250),
        source: { type: 'manual', id: c.sourceId || c.customerId },
        lines: [
            { accountId: offset.id, accountName: offset.name, type: up ? 'debit' : 'credit', amount: Math.abs(delta) },
            { accountId: scp.id, accountName: scp.name, type: up ? 'credit' : 'debit', amount: Math.abs(delta) },
        ],
    }, storeId, client);
    return Number(upd.rows[0].store_credit);
};

export const accountingService = {
    ensureCoreAccounts,
    booksLockedUntil,
    assertOpenPeriod,
    addJournalEntry,
    recordSale,
    recordStockAdjustment,
    recordConsolidatedStockAdjustment,
    recordReturn,
    recordPurchaseOrderReception,
    recordSupplierInvoice,
    reverseSupplierInvoice,
    syncSupplierBillForPO: (poId: string, storeId: string, client?: DBClient, opts?: { dryRun?: boolean }) =>
        syncSupplierBillForPO(poId, storeId, client, opts),
    recordCustomerPayment,
    recordSupplierPayment,
    voidSupplierPayment,
    voidSale,
    recordExpense,
    reverseExpense,
    recordExpensePayment,
    reverseExpensePayment,
    saleRemainder,
    recordCashMovement,
    recordCashOverShort,
    recordStoreCreditChange,
    findAccount,
};