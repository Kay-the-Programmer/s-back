/**
 * Financial actions.
 *
 * Every figure here is arithmetic over rows, and every one states the
 * definition it used. That matters more in this domain than anywhere else: a
 * shopkeeper comparing the agent's "profit" with the Books screen's must find
 * the same number, and when two numbers legitimately differ (revenue net of
 * discount against money actually received) the answer says which is which
 * rather than letting them look like a contradiction.
 *
 * Nothing here moves money. Issuing a refund and taking cash out of the drawer
 * are `handoff` actions — the agent prepares the work, names the figures, and
 * stops. That is not timidity: a sentence typed into a chat box is the weakest
 * authorisation in the building, and refunds are the classic route for cash to
 * leave a till and the books still balance.
 */

import { capped, metric, money, planOf, pct, qty, windowBasis, windowFor, windowForDays } from './format';
import * as q from './queries';
import {
    cashVarianceFindings, num, overdueInvoiceFindings, round2, suspiciousFindings,
} from './rules';
import type { ActionSpec } from './types';

const dailyRevenue: ActionSpec = {
    id: 'finance.revenue',
    domain: 'finance',
    title: 'Revenue',
    summary: 'What the shop took, net of discounts and before tax.',
    effect: 'observe',
    permission: 'reports:sales',
    params: [{ name: 'period', type: 'period', label: 'Period', default: 'today' }],
    match: {
        phrases: ['how much did we take', 'revenue', 'turnover', 'takings', 'money in', 'daily revenue', 'how much money did we make', 'income'],
        exclude: ['profit', 'margin', 'expense', 'spend'],
    },
    plan: async (ctx, params) => {
        const w = windowFor(params, ctx.asOf);
        const current = await q.loadRevenue(ctx.storeId, w.from, w.to);
        // The same length of window immediately before, so "up or down" is a
        // comparison of like with like rather than against a calendar month.
        const previous = await q.loadRevenue(
            ctx.storeId,
            new Date(w.from.getTime() - (w.to.getTime() - w.from.getTime())),
            w.from,
        );
        const change = previous.net > 0 ? round2(((current.net - previous.net) / previous.net) * 100) : null;
        return planOf('finance.revenue', params, {
            headline: current.sales
                ? `${money(ctx, current.net)} net ${w.label} from ${current.sales} sale${current.sales === 1 ? '' : 's'}${change === null ? '' : `, ${change >= 0 ? 'up' : 'down'} ${pct(Math.abs(change))} on the previous ${w.days} day${w.days === 1 ? '' : 's'}`}`
                : `Nothing taken ${w.label}`,
            metrics: [
                metric('Net revenue', money(ctx, current.net), current.net),
                metric('Gross', money(ctx, current.gross), current.gross),
                metric('Discounts', money(ctx, current.discounts), current.discounts),
                metric('Tax collected', money(ctx, current.tax), current.tax),
                metric('Sales', String(current.sales), current.sales),
                metric('Average sale', money(ctx, current.average), current.average),
            ],
            tables: [{
                title: 'Against the previous period',
                headers: ['', w.label, `previous ${w.days} day${w.days === 1 ? '' : 's'}`],
                rows: [
                    ['Net revenue', money(ctx, current.net), money(ctx, previous.net)],
                    ['Sales', String(current.sales), String(previous.sales)],
                    ['Average sale', money(ctx, current.average), money(ctx, previous.average)],
                ],
            }],
            basis: [
                windowBasis(w, ctx.asOf),
                'Revenue is accrual, net of discount, excluding tax and excluding cancelled sales — one definition, shared with the Reports screen.',
                'It is what was EARNED, not what was received: money still owed is counted here and appears again under what customers owe.',
            ],
        });
    },
};

const grossProfit: ActionSpec = {
    id: 'finance.gross_profit',
    domain: 'finance',
    title: 'Gross profit',
    summary: 'Revenue less the cost of what was sold, and the margin it leaves.',
    effect: 'observe',
    permission: 'accounting:manage',
    params: [{ name: 'period', type: 'period', label: 'Period', default: 'month' }],
    match: {
        phrases: ['gross profit', 'profit margin', 'how much profit', 'what is my margin', 'markup', 'profitability', 'cost of goods'],
        terms: ['profit', 'margin'],
    },
    plan: async (ctx, params) => {
        const w = windowFor(params, ctx.asOf);
        const [revenue, cogs] = await Promise.all([
            q.loadRevenue(ctx.storeId, w.from, w.to),
            q.loadCostOfSales(ctx.storeId, w.from, w.to),
        ]);
        const profit = round2(revenue.net - cogs);
        const margin = revenue.net > 0 ? round2((profit / revenue.net) * 100) : 0;
        const top = await q.loadTopProducts(ctx.storeId, w.from, w.to, ctx.policy.maxRows);
        return planOf('finance.gross_profit', params, {
            headline: revenue.sales
                ? `${money(ctx, profit)} gross profit ${w.label} on ${money(ctx, revenue.net)} of sales — a ${pct(margin)} margin`
                : `No sales ${w.label}, so no gross profit`,
            metrics: [
                metric('Gross profit', money(ctx, profit), profit),
                metric('Margin', pct(margin), margin),
                metric('Net revenue', money(ctx, revenue.net), revenue.net),
                metric('Cost of sales', money(ctx, cogs), cogs),
            ],
            tables: top.length ? [{
                title: 'Margin by product',
                headers: ['Product', 'Units', 'Revenue', 'Cost', 'Profit', 'Margin'],
                rows: top.map(t => {
                    const p = round2(t.revenue - t.cost);
                    return [t.name, qty(t.units), money(ctx, t.revenue), money(ctx, t.cost), money(ctx, p), t.revenue > 0 ? pct((p / t.revenue) * 100) : '—'];
                }),
            }] : [],
            basis: [
                windowBasis(w, ctx.asOf),
                'Cost of sales is the cost STAMPED ON EACH LINE at the moment of sale, not today\'s cost price, so a later price change does not rewrite last month\'s profit.',
                'Gross profit only. Expenses are not deducted here — ask for the financial report for that.',
            ],
        });
    },
};

const tenderReconcile: ActionSpec = {
    id: 'finance.tender_reconcile',
    domain: 'finance',
    title: 'Cash, card and mobile money',
    summary: 'What was received by each tender, and what of it passed through the drawer.',
    effect: 'observe',
    permission: 'cash:manage',
    params: [{ name: 'period', type: 'period', label: 'Period', default: 'today' }],
    match: {
        phrases: ['reconcile cash', 'tender breakdown', 'payment method breakdown', 'how was it paid', 'cash card mobile money', 'breakdown by payment', 'payment split'],
    },
    plan: async (ctx, params) => {
        const w = windowFor(params, ctx.asOf);
        const [tenders, revenue] = await Promise.all([
            q.loadTenders(ctx.storeId, w.from, w.to),
            q.loadRevenue(ctx.storeId, w.from, w.to),
        ]);
        const received = round2(tenders.reduce((s, t) => s + t.total, 0));
        const earned = round2(revenue.net + revenue.tax);
        const gap = round2(earned - received);
        const cash = tenders.filter(t => /cash/i.test(t.method)).reduce((s, t) => s + t.total, 0);
        return planOf('finance.tender_reconcile', params, {
            headline: tenders.length
                ? `${money(ctx, received)} received ${w.label} across ${tenders.length} tender${tenders.length === 1 ? '' : 's'}${gap === 0 ? ', matching what was billed' : `, ${money(ctx, Math.abs(gap))} ${gap > 0 ? 'still owed' : 'more than billed'}`}`
                : `No payments ${w.label}`,
            metrics: [
                metric('Received', money(ctx, received), received),
                metric('Billed (incl. tax)', money(ctx, earned), earned),
                metric('Gap', money(ctx, gap), gap),
                metric('Through the drawer', money(ctx, cash), round2(cash)),
            ],
            tables: tenders.length ? [{
                title: 'By tender',
                headers: ['Method', 'Payments', 'Total', 'Share'],
                rows: tenders.map(t => [
                    t.method, String(t.count), money(ctx, t.total),
                    received > 0 ? pct((t.total / received) * 100) : '—',
                ]),
            }] : [],
            basis: [
                windowBasis(w, ctx.asOf),
                'Only cash passes through the drawer. Card and mobile money are takings but never touch it, which is why a till count is checked against cash alone.',
                'A positive gap is money billed and not yet received — credit sales, not a missing payment.',
            ],
        });
    },
};

const cashVariance: ActionSpec = {
    id: 'finance.cash_variance',
    domain: 'finance',
    title: 'Till discrepancies',
    summary: 'Tills that closed over or short of what they should have held.',
    effect: 'observe',
    permission: 'cash:manage',
    monitor: true,
    params: [{ name: 'days', type: 'days', label: 'Days', default: 7 }],
    match: {
        phrases: ['cash variance', 'till short', 'drawer short', 'cash discrepancy', 'over or short', 'till count difference', 'missing cash', 'cash does not balance'],
    },
    plan: async (ctx, params) => {
        const w = windowForDays(num(params.days) || 7, ctx.asOf);
        const sessions = await q.loadSessions(ctx.storeId, w.from, w.to);
        const findings = cashVarianceFindings(sessions, ctx.policy);
        const closed = sessions.filter(s => s.status === 'closed' && s.countedCash !== null);
        const net = round2(findings.reduce((s, f) => s + num(f.facts.variance), 0));
        const short = findings.filter(f => num(f.facts.variance) < 0);
        return planOf('finance.cash_variance', params, {
            headline: findings.length
                ? `${findings.length} of ${closed.length} closed tills are outside tolerance, ${money(ctx, net)} net${short.length ? `, ${short.length} short` : ''}`
                : closed.length
                    ? `All ${closed.length} closed tills balanced within ${money(ctx, ctx.policy.cashVarianceTolerance)}`
                    : 'No till has been closed in this window',
            metrics: [
                metric('Tills closed', String(closed.length), closed.length),
                metric('Outside tolerance', String(findings.length), findings.length),
                metric('Net variance', money(ctx, net), net),
            ],
            findings,
            tables: findings.length ? [capped({
                title: 'Till discrepancies',
                headers: ['Cashier', 'Closed', 'Counted', 'Expected', 'Variance'],
                rows: findings.map(f => [
                    String(f.facts.openedBy ?? ''),
                    String(f.facts.closedAt ?? ''),
                    money(ctx, f.facts.counted),
                    money(ctx, f.facts.expected),
                    money(ctx, f.facts.variance),
                ]),
            }, ctx.policy.maxRows)] : [],
            basis: [
                windowBasis(w, ctx.asOf),
                `Tolerance: ${money(ctx, ctx.policy.cashVarianceTolerance)}. Coins genuinely go missing, and a shop told daily that an honest cashier is one ngwee short stops reading the warnings.`,
                'Open tills have no count yet and are not judged.',
            ],
        });
    },
};

const financialReport: ActionSpec = {
    id: 'finance.report',
    domain: 'finance',
    title: 'Financial report',
    summary: 'Revenue, cost of sales, expenses and what is left, for a period.',
    effect: 'observe',
    permission: 'accounting:manage',
    params: [{ name: 'period', type: 'period', label: 'Period', default: 'month' }],
    match: {
        phrases: ['financial report', 'profit and loss', 'income statement', 'financial summary', 'full report', 'how is the business doing', 'bottom line'],
    },
    plan: async (ctx, params) => {
        const w = windowFor(params, ctx.asOf);
        const [revenue, cogs, expenses] = await Promise.all([
            q.loadRevenue(ctx.storeId, w.from, w.to),
            q.loadCostOfSales(ctx.storeId, w.from, w.to),
            q.loadExpenses(ctx.storeId, w.from, w.to, ctx.policy.maxRows),
        ]);
        const expenseTotal = round2(expenses.reduce((s, e) => s + e.total, 0));
        const gross = round2(revenue.net - cogs);
        const operating = round2(gross - expenseTotal);
        const margin = revenue.net > 0 ? round2((operating / revenue.net) * 100) : 0;
        return planOf('finance.report', params, {
            headline: revenue.sales || expenseTotal
                ? `${money(ctx, operating)} ${operating >= 0 ? 'left' : 'down'} ${w.label}: ${money(ctx, revenue.net)} in, ${money(ctx, cogs)} of stock sold, ${money(ctx, expenseTotal)} of expenses`
                : `Nothing recorded ${w.label}`,
            metrics: [
                metric('Net revenue', money(ctx, revenue.net), revenue.net),
                metric('Cost of sales', money(ctx, cogs), cogs),
                metric('Gross profit', money(ctx, gross), gross),
                metric('Expenses', money(ctx, expenseTotal), expenseTotal),
                metric('Operating result', money(ctx, operating), operating),
                metric('Operating margin', pct(margin), margin),
            ],
            tables: [
                {
                    title: 'Summary',
                    headers: ['Line', 'Amount'],
                    rows: [
                        ['Net revenue', money(ctx, revenue.net)],
                        ['Cost of sales', money(ctx, -cogs)],
                        ['Gross profit', money(ctx, gross)],
                        ['Expenses', money(ctx, -expenseTotal)],
                        ['Operating result', money(ctx, operating)],
                    ],
                    note: 'Tax collected is not revenue and is excluded throughout.',
                },
                ...(expenses.length ? [capped({
                    title: 'Expenses by account',
                    headers: ['Account', 'Entries', 'Amount'],
                    rows: expenses.map(e => [e.account, String(e.count), money(ctx, e.total)]),
                }, ctx.policy.maxRows)] : []),
            ],
            basis: [
                windowBasis(w, ctx.asOf),
                'Accrual: a sale counts when it is made, an expense when it is dated — not when the money moves.',
                'This is an operating view from sales, stock cost and recorded expenses. It is not the general ledger: /books is the ledger, and a difference between them is worth chasing rather than ignoring.',
            ],
        });
    },
};

const receivables: ActionSpec = {
    id: 'finance.receivables',
    domain: 'finance',
    title: 'What customers owe',
    summary: 'Outstanding customer balances, and where a running balance disagrees with the sales behind it.',
    effect: 'observe',
    permission: 'customers:read',
    monitor: true,
    params: [],
    match: {
        phrases: ['who owes', 'outstanding balance', 'customer balance', 'debtor', 'credit customer', 'accounts receivable', 'who has not paid', 'money owed to us'],
        terms: ['owing'],
    },
    plan: async (ctx, params) => {
        const balances = await q.loadCustomerBalances(ctx.storeId, ctx.policy.maxRows * 2);
        const owing = balances.filter(b => b.owingOnSales > 0 || b.accountBalance > 0);
        const total = round2(owing.reduce((s, b) => s + Math.max(b.owingOnSales, 0), 0));
        const overLimit = owing.filter(b => b.creditLimit !== null && b.owingOnSales > (b.creditLimit ?? 0));
        // The running balance and the sales behind it should agree. Where they
        // do not, that is a finding in its own right rather than something to
        // average away.
        const disagreeing = owing.filter(b => round2(b.accountBalance) !== round2(b.owingOnSales));
        return planOf('finance.receivables', params, {
            headline: owing.length
                ? `${owing.length} customer${owing.length === 1 ? '' : 's'} owe ${money(ctx, total)}${overLimit.length ? `, ${overLimit.length} past their credit limit` : ''}`
                : 'No customer owes anything',
            metrics: [
                metric('Customers owing', String(owing.length), owing.length),
                metric('Total owed', money(ctx, total), total),
                metric('Past credit limit', String(overLimit.length), overLimit.length),
                metric('Balance disagrees with sales', String(disagreeing.length), disagreeing.length),
            ],
            tables: owing.length ? [capped({
                title: 'Outstanding',
                headers: ['Customer', 'Phone', 'Owed on sales', 'Running balance', 'Open sales', 'Limit'],
                rows: owing.map(b => [
                    b.name, b.phone ?? '—', money(ctx, b.owingOnSales), money(ctx, b.accountBalance),
                    String(b.openSales), b.creditLimit === null ? '—' : money(ctx, b.creditLimit),
                ]),
            }, ctx.policy.maxRows)] : [],
            basis: [
                'Owed on sales is the sum of each unpaid sale. The running balance is the figure carried on the customer record.',
                'They should agree; where they do not, the sales are the evidence and the balance is the summary.',
            ],
        });
    },
};

const overdueInvoices: ActionSpec = {
    id: 'finance.overdue_invoices',
    domain: 'finance',
    title: 'Overdue invoices',
    summary: 'Issued invoices past their due date, oldest money first.',
    effect: 'observe',
    permission: 'sales_docs:create',
    monitor: true,
    params: [],
    match: {
        phrases: ['overdue invoice', 'unpaid invoice', 'invoice overdue', 'late payment', 'chase invoice', 'invoice past due', 'which invoices are late'],
    },
    plan: async (ctx, params) => {
        const invoices = await q.loadInvoices(ctx.storeId);
        const findings = overdueInvoiceFindings(invoices, ctx.policy, ctx.asOf);
        const total = round2(findings.reduce((s, f) => s + num(f.facts.total), 0));
        const worst = findings.length ? Math.max(...findings.map(f => num(f.facts.daysLate))) : 0;
        return planOf('finance.overdue_invoices', params, {
            headline: findings.length
                ? `${findings.length} invoice${findings.length === 1 ? '' : 's'} overdue, ${money(ctx, total)}, the oldest by ${worst} day${worst === 1 ? '' : 's'}`
                : invoices.length
                    ? `None of the ${invoices.length} open invoices is overdue`
                    : 'No invoices are open',
            metrics: [
                metric('Overdue', String(findings.length), findings.length),
                metric('Overdue value', money(ctx, total), total),
                metric('Open invoices', String(invoices.length), invoices.length),
            ],
            findings,
            tables: findings.length ? [capped({
                title: 'Overdue invoices',
                headers: ['Invoice', 'Customer', 'Amount', 'Due', 'Days late', 'Due date from'],
                rows: findings.map(f => [
                    String(f.facts.number ?? ''),
                    String(f.facts.customer ?? ''),
                    money(ctx, f.facts.total),
                    String(f.facts.dueDate ?? ''),
                    String(f.facts.daysLate ?? ''),
                    String(f.facts.basedOn ?? ''),
                ]),
            }, ctx.policy.maxRows)] : [],
            basis: [
                `An invoice's own due date wins. Where it has none, the grace period of ${ctx.policy.receivableGraceDays} days from the issue date applies.`,
                'Draft, converted and cancelled documents are not chased.',
            ],
        });
    },
};

const expenseReport: ActionSpec = {
    id: 'finance.expenses',
    domain: 'finance',
    title: 'Expenses',
    summary: 'What was spent, by account.',
    effect: 'observe',
    permission: 'expenses:manage',
    params: [{ name: 'period', type: 'period', label: 'Period', default: 'month' }],
    match: {
        phrases: ['expense report', 'what did we spend', 'spending', 'cost breakdown', 'expenses this month', 'how much did we spend', 'outgoings'],
        terms: ['expense'],
    },
    plan: async (ctx, params) => {
        const w = windowFor(params, ctx.asOf);
        const expenses = await q.loadExpenses(ctx.storeId, w.from, w.to, ctx.policy.maxRows * 2);
        const total = round2(expenses.reduce((s, e) => s + e.total, 0));
        const entries = expenses.reduce((s, e) => s + e.count, 0);
        return planOf('finance.expenses', params, {
            headline: total
                ? `${money(ctx, total)} spent ${w.label} across ${entries} entr${entries === 1 ? 'y' : 'ies'}`
                : `Nothing recorded as spent ${w.label}`,
            metrics: [
                metric('Total', money(ctx, total), total),
                metric('Entries', String(entries), entries),
                metric('Accounts used', String(expenses.length), expenses.length),
            ],
            tables: expenses.length ? [capped({
                title: 'By account',
                headers: ['Account', 'Entries', 'Amount', 'Share'],
                rows: expenses.map(e => [e.account, String(e.count), money(ctx, e.total), total > 0 ? pct((e.total / total) * 100) : '—']),
            }, ctx.policy.maxRows)] : [],
            basis: [
                windowBasis(w, ctx.asOf),
                'By the date on the expense, not the date it was entered. Cost of stock sold is not an expense here — it sits in the financial report as cost of sales.',
            ],
        });
    },
};

const suspicious: ActionSpec = {
    id: 'finance.suspicious',
    domain: 'finance',
    title: 'Patterns worth checking',
    summary: 'Three stated coincidences: same-day refunds, unapproved deep discounts, repeatedly short tills.',
    effect: 'observe',
    permission: 'audit:read',
    monitor: true,
    params: [{ name: 'days', type: 'days', label: 'Days', default: 30 }],
    match: {
        phrases: ['suspicious', 'anything irregular', 'unusual pattern', 'is someone stealing', 'fraud', 'something wrong with the money', 'check for theft'],
        terms: ['irregular'],
    },
    plan: async (ctx, params) => {
        const w = windowForDays(num(params.days) || 30, ctx.asOf);
        const cfg = await q.loadStoreConfig(ctx.storeId);
        const input = await q.loadSuspicious(
            ctx.storeId, w.from, w.to, cfg.overrideDiscountPercent, ctx.policy.cashVarianceTolerance,
        );
        const findings = suspiciousFindings(input, ctx.policy);
        return planOf('finance.suspicious', params, {
            headline: findings.length
                ? `${findings.length} pattern${findings.length === 1 ? '' : 's'} worth checking in the last ${w.days} days`
                : `Nothing matched the three patterns in the last ${w.days} days`,
            metrics: [
                metric('Same-day refunds', String(input.sameDayRefunds.length), input.sameDayRefunds.length),
                metric('Deep discounts with no approval', String(input.unauthorizedDiscounts.length), input.unauthorizedDiscounts.length),
                metric('Repeatedly short tills', String(input.repeatShortTills.length), input.repeatShortTills.length),
            ],
            findings,
            tables: findings.length ? [capped({
                title: 'Findings',
                headers: ['Rule', 'What was seen'],
                rows: findings.map(f => [f.rule.replace(/_/g, ' '), f.title]),
            }, ctx.policy.maxRows)] : [],
            basis: [
                windowBasis(w, ctx.asOf),
                'A refund on a sale rung up the same day, above the cash tolerance — the usual route for cash to leave a drawer and still balance.',
                cfg.overrideDiscountPercent === null
                    ? 'The store sets no manager discount limit, so the unapproved-discount rule has no threshold to apply and reports nothing.'
                    : `A discount of ${cfg.overrideDiscountPercent}% or more with no manager authorisation granted within five minutes of the sale.`,
                'A till that closed short more than once in the window.',
                'These are coincidences, stated as coincidences. The agent does not accuse anybody; the figures are there so a person can judge.',
            ],
        });
    },
};

const refund: ActionSpec = {
    id: 'finance.refund',
    domain: 'finance',
    title: 'Refund a customer',
    summary: 'Prepare a refund and hand it to the returns screen, where a person completes it.',
    effect: 'handoff',
    permission: 'returns:perform',
    params: [{ name: 'saleId', type: 'id', label: 'Sale', default: null }],
    match: {
        phrases: ['issue a refund', 'refund a customer', 'give a refund', 'process a return', 'refund money', 'pay back a customer', 'refund this sale'],
    },
    plan: async (ctx, params) => {
        const saleId = typeof params.saleId === 'string' ? params.saleId : null;
        return planOf('finance.refund', params, {
            headline: saleId ? `Refund sale ${saleId} — on the returns screen` : 'Refunds are done on the returns screen',
            handoff: { route: '/pos/returns', label: saleId ? `Open ${saleId} to refund` : 'Open returns', payload: saleId ? { saleId } : {} },
            basis: [
                'The agent will not issue a refund. Money leaving the shop needs a person, the goods in front of them, and a manager\'s PIN past the store limit.',
                'The returns screen already enforces all three, and reverses the stock and the books with it.',
            ],
        });
    },
};

const payout: ActionSpec = {
    id: 'finance.payout',
    domain: 'finance',
    title: 'Take cash out of the drawer',
    summary: 'Prepare a pay-out and hand it to the till, where a person records it.',
    effect: 'handoff',
    permission: 'cash:operate',
    params: [{ name: 'amount', type: 'amount', label: 'Amount', default: null }],
    match: {
        phrases: ['pay out', 'take money out', 'transfer money', 'pay a supplier', 'move money', 'bank the takings', 'cash out of the drawer'],
    },
    plan: async (ctx, params) => {
        const amount = params.amount === null || params.amount === undefined ? null : round2(num(params.amount));
        return planOf('finance.payout', params, {
            headline: amount ? `Record ${money(ctx, amount)} out of the drawer — on the till` : 'Pay-outs are recorded on the till',
            handoff: { route: '/pos/till', label: 'Open the till', payload: amount ? { payOut: amount } : {} },
            basis: [
                'The agent will not move money. A pay-out past the store limit needs a manager\'s PIN, and the till records who took it, how much, and why.',
            ],
        });
    },
};

export const FINANCE_ACTIONS: ActionSpec[] = [
    dailyRevenue, grossProfit, tenderReconcile, cashVariance, financialReport,
    receivables, overdueInvoices, expenseReport, suspicious, refund, payout,
];
