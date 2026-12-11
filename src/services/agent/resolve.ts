/**
 * Routing — which action a sentence means, decided by code.
 *
 * This is the file that makes the agent deterministic where it used to be a
 * language model. An utterance is normalised, scored against the fixed phrase
 * table every action declares, and the winner runs. The same sentence always
 * resolves to the same action with the same parameters, on any machine, in any
 * month, with no network call in the decision path.
 *
 * Three properties are deliberate:
 *
 *  - SPECIFIC BEATS GENERAL. A phrase scores by how many words it is, so
 *    "low stock" beats "stock" and "cash variance" beats "cash".
 *  - A NEAR-TIE IS A QUESTION, NOT A GUESS. Two candidates within the
 *    ambiguity margin produce a choice list. Guessing between "today's
 *    takings" and "today's profit" is how an assistant loses a shopkeeper's
 *    trust in one answer.
 *  - A MISS SAYS SO. Below the score floor the agent reports that it cannot do
 *    this and names what it can, rather than answering something adjacent.
 *
 * Pure: no database, no clock of its own (`asOf` is passed in), no randomness.
 */

import type { ParamSpec } from './types';

/** A candidate, reduced to what routing needs. Keeps this file free of the catalogue. */
export interface Matchable {
    id: string;
    title: string;
    summary: string;
    params: ParamSpec[];
    match: {
        phrases: string[];
        terms?: string[];
        requireAll?: string[];
        exclude?: string[];
    };
}

export interface Resolution {
    kind: 'matched' | 'ambiguous' | 'unsupported';
    actionId?: string;
    score: number;
    /** Every candidate that scored, strongest first. Deterministic order. */
    candidates: { id: string; score: number }[];
    params: Record<string, unknown>;
    /** Required params the utterance did not supply. */
    missing: string[];
    normalized: string;
}

/** A phrase of one word is worth this; longer phrases scale with their length. */
const PHRASE_WEIGHT = 6;
const TERM_WEIGHT = 2;
/** Below this, nothing ran: the agent says it cannot do this. */
const SCORE_FLOOR = 6;
/** Two candidates closer than this are a question rather than a winner. */
const AMBIGUITY_MARGIN = 6;
/** Added per word when the phrase appears verbatim, in order. */
const CONTIGUITY_BONUS = 2;

/**
 * Abbreviations shopkeepers actually type, expanded before matching so the
 * phrase tables can stay written in plain words.
 */
const EXPANSIONS: [RegExp, string][] = [
    [/\bpo\b/g, 'purchase order'],
    [/\bpos\b/g, 'till'],
    [/\bsku\b/g, 'sku'],
    [/\bcogs\b/g, 'cost of goods'],
    [/\baov\b/g, 'average order value'],
    [/\bgp\b/g, 'gross profit'],
    [/\bqty\b/g, 'quantity'],
    [/\btxn\b/g, 'transaction'],
    [/\btxns\b/g, 'transactions'],
    [/\bmomo\b/g, 'mobile money'],
    [/\bmm\b/g, 'mobile money'],
    [/\bvat\b/g, 'tax'],
    [/\bo\s*\/\s*s\b/g, 'out of stock'],
    [/\bre\s*order\b/g, 'reorder'],
    [/\bstock\s*take\b/g, 'stocktake'],
    [/\bcash\s*up\b/g, 'cash up'],
    [/\bz\s*report\b/g, 'z report'],
];

/**
 * Plurals, collapsed for matching only.
 *
 * Naive on purpose: a dictionary would be another thing to keep true. Words of
 * four letters or more lose a trailing "s", and the handful of irregulars that
 * come up in a shop are listed.
 */
const IRREGULAR: Record<string, string> = {
    inventories: 'inventory',
    categories: 'category',
    companies: 'company',
    supplies: 'supply',
    analyses: 'analysis',
};

/**
 * Words that merely END in "s" and would be mangled by the rule below.
 * "this" → "thi" cost an afternoon: every "this month" stopped resolving.
 */
const KEEP_AS_IS = new Set([
    'this', 'thus', 'does', 'was', 'has', 'its', 'his', 'hers', 'yes', 'less', 'plus',
    'always', 'perhaps', 'sms', 'vs',
]);

const singular = (word: string): string => {
    if (IRREGULAR[word]) return IRREGULAR[word];
    if (KEEP_AS_IS.has(word)) return word;
    // -is, -us, -ss and -os are not plural endings: analysis, status, gross, kudos.
    if (/(is|us|ss|os)$/.test(word)) return word;
    if (word.length >= 5 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
    if (word.length >= 5 && word.endsWith('ses')) return word.slice(0, -2);
    if (word.length >= 4 && word.endsWith('s')) return word.slice(0, -1);
    return word;
};

/**
 * One text, one canonical form: lower case, no accents, no punctuation, single
 * spaces, singular words, abbreviations expanded, padded with a space at each
 * end so a phrase can be found on word boundaries with `includes`.
 */
export const normalize = (text: unknown): string => {
    let s = String(text ?? '')
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .replace(/[^a-z0-9%./]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    for (const [re, to] of EXPANSIONS) s = s.replace(re, to);
    s = s.split(' ').filter(Boolean).map(singular).join(' ');
    return ` ${s} `;
};

const words = (phrase: string): string[] => normalize(phrase).trim().split(' ').filter(Boolean);

/**
 * Does the utterance carry this phrase?
 *
 * Every word of the phrase must be present as a WHOLE WORD — both sides are
 * padded with spaces, so " stock " cannot be found inside " stocktake " — but
 * the words need not be adjacent or in order. English word order is not
 * something a shopkeeper owes us: "what is low on stock", "stock is low" and
 * "low stock" are one question, and a matcher that only accepted the third
 * would send the first two to "I can't do that".
 *
 * Order and adjacency are still rewarded, in `phraseScore`, so an exact phrase
 * outranks a scattered one. Nothing here is fuzzy: a word is present or it is
 * not, which is what keeps routing reproducible.
 */
const contains = (haystack: string, needle: string): boolean => {
    const parts = words(needle);
    if (!parts.length) return false;
    return parts.every(w => haystack.includes(` ${w} `));
};

/** Phrase weight by length, plus a bonus when it appears verbatim. */
const phraseScore = (haystack: string, phrase: string): number => {
    const parts = words(phrase);
    if (!parts.length || !parts.every(w => haystack.includes(` ${w} `))) return 0;
    const verbatim = haystack.includes(normalize(phrase));
    return (PHRASE_WEIGHT + (verbatim ? CONTIGUITY_BONUS : 0)) * parts.length;
};

/* ---------------------------- parameter reading --------------------------- */

const PERIODS = ['today', 'yesterday', 'week', 'month', 'quarter', 'year'] as const;
export type Period = typeof PERIODS[number];

/** Phrase → days. Checked in this order, longest idea first. */
const DAY_PHRASES: [RegExp, number][] = [
    [/\blast 7 day\b|\bpast 7 day\b|\bthis week\b|\blast week\b|\bweekly\b/, 7],
    [/\bfortnight\b|\blast 14 day\b/, 14],
    [/\bthis month\b|\blast month\b|\bmonthly\b|\blast 30 day\b/, 30],
    [/\bthis quarter\b|\blast quarter\b|\bquarterly\b|\blast 90 day\b/, 90],
    [/\bthis year\b|\blast year\b|\byearly\b|\bannual\b/, 365],
    [/\btoday\b|\btonight\b/, 1],
    [/\byesterday\b/, 2],
];

const readDays = (n: string): number | null => {
    const explicit = n.match(/\b(\d{1,3})\s*(?:day|week|month)\b/);
    if (explicit) {
        const value = parseInt(explicit[1], 10);
        if (/week\b/.test(explicit[0])) return value * 7;
        if (/month\b/.test(explicit[0])) return value * 30;
        return value;
    }
    for (const [re, days] of DAY_PHRASES) if (re.test(n)) return days;
    return null;
};

const readPeriod = (n: string): Period | null => {
    if (/\byesterday\b/.test(n)) return 'yesterday';
    if (/\btoday\b|\bso far\b|\bright now\b/.test(n)) return 'today';
    if (/\bthis week\b|\blast week\b|\bweekly\b|\b7 day\b/.test(n)) return 'week';
    if (/\bthis month\b|\blast month\b|\bmonthly\b|\b30 day\b|\bmtd\b/.test(n)) return 'month';
    if (/\bquarter\b/.test(n)) return 'quarter';
    if (/\bthis year\b|\blast year\b|\bannual\b|\bytd\b/.test(n)) return 'year';
    return null;
};

/**
 * A money figure, taken only where the sentence says it is a bound.
 *
 * A bare number is far more often a quantity or a day count, so an amount is
 * read only after "above", "over", "more than", "at least", "under", "below"
 * or a currency symbol. Guessing here would silently answer a different
 * question from the one asked.
 */
const readAmount = (n: string): number | null => {
    const m = n.match(/(?:above|over|more than|at least|under|below|greater than|worth)\s+([\d,]+(?:\.\d+)?)/)
        || n.match(/(?:k|zmw|usd|\$|£|€)\s?([\d,]+(?:\.\d+)?)/);
    if (!m) return null;
    const value = parseFloat(m[1].replace(/,/g, ''));
    return Number.isFinite(value) ? value : null;
};

/**
 * A signed quantity: "by -3", "adjust by 12", "3 units".
 *
 * Read from the raw text, because the normaliser strips punctuation and a
 * stripped minus sign turns a write-off into a delivery.
 */
const readQuantity = (raw: string): number | null => {
    const n = ` ${String(raw).toLowerCase().replace(/\s+/g, ' ').trim()} `;
    const m = n.match(/\b(?:by|to|of)\s+(-?\d+(?:\.\d+)?)\b/)
        || n.match(/(-?\d+(?:\.\d+)?)\s*(?:units?|pieces?|items?|kgs?)\b/);
    if (!m) return null;
    const value = parseFloat(m[1]);
    return Number.isFinite(value) ? value : null;
};

/** An id the app generated, or a SKU: a prefix, a separator, then characters. */
const readId = (raw: string): string | null => {
    const m = String(raw).match(/\b([A-Za-z]{2,8}[-_][A-Za-z0-9-]{3,})\b/);
    return m ? m[1] : null;
};

/**
 * A subject the user named — a product, a supplier, a cashier.
 *
 * Quotes win, because a shopkeeper who quotes has told us exactly where the
 * name ends. Failing that, the text after "for" / "of" / "on" up to a word
 * that starts a new clause. Nothing is inferred from a sentence with no such
 * marker: the action asks instead.
 */
const readText = (raw: string): string | null => {
    const quoted = String(raw).match(/["'“”]([^"'“”]{2,60})["'“”]/);
    if (quoted) return quoted[1].trim();
    const after = String(raw).match(/\b(?:for|of|on)\s+([^,.;?]{2,60})/i);
    if (!after) return null;
    const cleaned = after[1]
        .replace(/\b(today|yesterday|this week|last week|this month|last month|now|please)\b/gi, '')
        // The name ends where the quantity begins, and everything after the
        // quantity is the shopkeeper's own note, not part of the name:
        // "adjust stock of bread by -2 damaged in transit" is about bread.
        .replace(/\s+(?:by|to)\s+-?\d+(?:\.\d+)?\s*(?:units?|pieces?|items?|kgs?)?\b.*$/i, '')
        .replace(/\s+-?\d+(?:\.\d+)?\s*(?:units?|pieces?|items?|kgs?)\b.*$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
    return cleaned.length >= 2 ? cleaned : null;
};

const readFlag = (n: string, name: string): boolean | null => {
    const token = normalize(name).trim();
    if (!token) return null;
    if (n.includes(` no ${token} `) || n.includes(` without ${token} `)) return false;
    if (n.includes(` ${token} `)) return true;
    return null;
};

/**
 * Read an action's declared parameters off the utterance.
 *
 * Every parameter has a default, so an answer is reproducible even when the
 * sentence is vague — and `missing` names the required ones the sentence never
 * supplied, which the runner turns into a question rather than a guess.
 */
export const readParams = (
    raw: string,
    specs: ParamSpec[],
): { params: Record<string, unknown>; missing: string[] } => {
    const n = normalize(raw);
    const params: Record<string, unknown> = {};
    const missing: string[] = [];

    for (const spec of specs) {
        let value: unknown = null;
        switch (spec.type) {
            case 'days': value = readDays(n); break;
            case 'period': value = readPeriod(n); break;
            case 'amount': value = readAmount(n); break;
            case 'quantity': value = readQuantity(raw); break;
            case 'id': value = readId(raw); break;
            case 'text': value = readText(raw); break;
            case 'flag': value = readFlag(n, spec.name); break;
        }
        if (value === null || value === undefined || value === '') {
            if (spec.default !== undefined && spec.default !== null) {
                params[spec.name] = spec.default;
            } else if (spec.required) {
                missing.push(spec.name);
            }
        } else {
            params[spec.name] = value;
        }
    }
    return { params, missing };
};

/* --------------------------------- scoring -------------------------------- */

export const scoreAction = (normalizedUtterance: string, action: Matchable): number => {
    const n = normalizedUtterance;
    const m = action.match;

    for (const term of m.exclude ?? []) if (contains(n, term)) return 0;
    for (const term of m.requireAll ?? []) if (!contains(n, term)) return 0;

    let score = 0;
    for (const phrase of m.phrases) score += phraseScore(n, phrase);
    for (const term of m.terms ?? []) {
        if (contains(n, term)) score += TERM_WEIGHT;
    }
    // A required phrase that was present but scored nothing on its own still
    // means the sentence is about this action.
    if (score === 0 && (m.requireAll?.length ?? 0) > 0) score = TERM_WEIGHT * (m.requireAll as string[]).length;
    return score;
};

/**
 * Route one utterance.
 *
 * Candidates are sorted by score, then by action id, so a genuine tie is
 * resolved the same way every time rather than by whatever order the catalogue
 * happened to be built in.
 */
export const resolve = (utterance: string, actions: Matchable[]): Resolution => {
    const n = normalize(utterance);
    const scored = actions
        .map(a => ({ id: a.id, score: scoreAction(n, a) }))
        .filter(c => c.score > 0)
        .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

    const base = { candidates: scored, normalized: n };

    if (!scored.length || scored[0].score < SCORE_FLOOR) {
        return { kind: 'unsupported', score: scored[0]?.score ?? 0, params: {}, missing: [], ...base };
    }

    const top = scored[0];
    const runnerUp = scored[1];
    if (runnerUp && top.score - runnerUp.score < AMBIGUITY_MARGIN) {
        return { kind: 'ambiguous', score: top.score, params: {}, missing: [], ...base };
    }

    const action = actions.find(a => a.id === top.id)!;
    const { params, missing } = readParams(utterance, action.params);
    return { kind: 'matched', actionId: top.id, score: top.score, params, missing, ...base };
};

export const AMBIGUITY = { SCORE_FLOOR, AMBIGUITY_MARGIN, PHRASE_WEIGHT, TERM_WEIGHT, CONTIGUITY_BONUS };
