import db from '../db_client';

/**
 * Answers that stand until the shop's data changes.
 *
 * Home asks for its figures every minute on every open screen, and most of the
 * time nothing has happened since. The database counts each shop's changes
 * (`shop_changes`, migrations 0015 and 0019), so one small read says whether
 * the last answer is still right, whoever made the change and however.
 *
 * Only for answers read from counted tables. The version is read BEFORE the
 * answer is worked out: a change landing in between makes the answer look old
 * and be worked out again, never the other way round.
 */

/** Some figures also move with the clock ("not seen for 60 days"), so none stands longer than this. */
const MAX_AGE_MS = 5 * 60_000;
/** A few kilobytes each. */
const MAX_ANSWERS = 500;

/** Counted, but no figure is read from them, and nearly every action writes one. */
const NOT_FIGURES = `'{audit_logs,users}'`;

/** A shop's version, as SQL. `shop` is the expression holding its id. */
export const shopVersionSql = (shop: string): string =>
    `(SELECT COALESCE(SUM(n), 0)::text FROM shop_changes WHERE shop_id = ${shop} AND table_name <> ALL(${NOT_FIGURES}))`;

/** The version of some tables only, for an answer the rest of the shop cannot change. */
export const tablesVersion = async (storeId: string, tables: string[]): Promise<string> =>
    (await db.query('SELECT COALESCE(SUM(n), 0)::text AS v FROM shop_changes WHERE shop_id = $1 AND table_name = ANY($2::text[])', [storeId, tables])).rows[0].v;

const answers = new Map<string, { version: string; at: number; answer: Promise<unknown> }>();

/**
 * The answer kept under `key` if it is still right, else a new one. Two screens
 * asking at once share the work. `keep` can refuse an answer that went wrong.
 */
export const standingAnswer = <T>(
    storeId: string, key: string, version: string, work: () => Promise<T>, keep: (answer: T) => boolean = () => true,
): Promise<T> => {
    const id = JSON.stringify([storeId, key]);
    const kept = answers.get(id);
    if (kept && kept.version === version && Date.now() - kept.at < MAX_AGE_MS) return kept.answer as Promise<T>;

    const answer = work();
    const entry = { version, at: Date.now(), answer };
    answers.delete(id); // so the newest is last, and the first is the oldest
    answers.set(id, entry);
    if (answers.size > MAX_ANSWERS) answers.delete(answers.keys().next().value!);
    const drop = () => { if (answers.get(id) === entry) answers.delete(id); };
    answer.then(a => { if (!keep(a)) drop(); }, drop);
    return answer;
};
