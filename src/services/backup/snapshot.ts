/**
 * Store snapshots: everything one shop owns, in one signed file, and the
 * restore that puts a shop back to exactly that point.
 *
 * File format (`*.salepilot.gz`): gzip of
 *   { format, payload: "<JSON string>", sig: HMAC(payload) }
 * The payload is kept as a string so the signature covers its exact bytes.
 *
 * What is in a snapshot is discovered from the catalogue like store deletion
 * does (every table with a store_id), minus a short deny-list. That way a
 * table added next month is backed up without anyone remembering to list it.
 *
 * What a restore will NOT touch, whatever the file says:
 *  - billing, metering and platform records (NEVER_BACKUP): restoring an old
 *    copy must not roll back an AI allowance, a subscription payment, or rows
 *    shared with other stores;
 *  - integration credentials (WhatsApp, Facebook, ZRA config, the Lenco secret):
 *    they are never written to Drive in the first place;
 *  - the audit trail and SMS log (BACKUP_ONLY): history of what happened stays,
 *    including the record of the restore itself;
 *  - the stores row (plan, status, owner live there);
 *  - any table the snapshot did not list (made before that table existed).
 */
import { gzip as gzipCb, gunzip as gunzipCb } from 'zlib';
import { promisify } from 'util';
import db from '../../db_client';
import { storeScopedTables, foreignKeyEdges, deletionOrder } from '../store-deletion.service';
import { signPayload, signatureMatches } from './crypto';

const gzip = promisify(gzipCb);
const gunzip = promisify(gunzipCb);

export const SNAPSHOT_FORMAT = 'salepilot-store-backup';
export const SNAPSHOT_VERSION = 1;
const SAFE_IDENT = /^[a-z_][a-z0-9_]*$/;
/** Largest snapshot we will inflate: a guard against a gzip bomb. */
const MAX_INFLATED = 512 * 1024 * 1024;

export const NEVER_BACKUP = new Set([
    // billing / metering / platform
    'ai_usage_logs', 'module_purchases', 'subscription_payments', 'upsell_events',
    // An old copy put back would let a payment that was already spent be spent again.
    'gateway_payments',
    'app_usage_daily', 'agent_runs', 'feedback', 'notifications', 'override_authorizations',
    // shared with other stores
    'marketplace_matches', 'marketplace_offers', 'product_reviews',
    // credentials
    'whatsapp_config', 'facebook_config', 'zra_config',
    // this feature's own bookkeeping
    'store_drive_connections', 'store_backup_runs',
]);

/** In the backup for the owner's records, never overwritten by a restore. */
export const BACKUP_ONLY = new Set(['audit_logs', 'sms_messages', 'debt_reminders']);

/** Secret columns left out of the file; a restore keeps the current value. */
export const STRIPPED_COLUMNS: Record<string, string[]> = {
    store_settings: ['lenco_secret_key'],
};

/**
 * Rows another store's records point at, which cannot be deleted and put back
 * (the foreign key is checked per statement). They are updated in place
 * instead; a pinned row the snapshot lacks is simply kept.
 */
export const PINNED_ROWS: Record<string, string> = {
    // a wholesale offer made to another shop names the product it offered
    products: 'SELECT product_id FROM marketplace_offers WHERE product_id IS NOT NULL',
};

export interface SnapshotPayload {
    format: string;
    version: number;
    storeId: string;
    storeName: string;
    createdAt: string;
    tables: Record<string, any[]>;
}

export class SnapshotError extends Error {
    constructor(message: string, public status = 400) { super(message); }
}

const strip = (table: string, row: any) => {
    const cols = STRIPPED_COLUMNS[table];
    if (!cols) return row;
    const copy = { ...row };
    for (const c of cols) delete copy[c];
    return copy;
};

export const buildSnapshot = async (storeId: string): Promise<{
    buffer: Buffer; payload: SnapshotPayload; rowCount: number;
}> => {
    const store = await db.query('SELECT name FROM stores WHERE id = $1', [storeId]);
    if (!store.rowCount) throw new SnapshotError('Store not found.', 404);

    const tables: Record<string, any[]> = {};
    let rowCount = 0;
    const scoped = (await storeScopedTables()).filter(t => !NEVER_BACKUP.has(t));
    // Timestamps are read as text: through a JS Date they would lose their
    // microseconds, and a restore would not give back exactly what was there.
    const { rows: tsCols } = await db.query(
        `SELECT table_name, column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = ANY($1::text[]) AND data_type LIKE 'timestamp%'`, [scoped]);
    const tsByTable = new Map<string, string[]>();
    for (const r of tsCols) if (SAFE_IDENT.test(r.column_name)) tsByTable.set(r.table_name, [...(tsByTable.get(r.table_name) ?? []), r.column_name]);
    for (const table of scoped) {
        const ts = tsByTable.get(table) ?? [];
        const extra = ts.map(c => `, t."${c}"::text AS "${c}"`).join('');
        const { rows } = await db.query(`SELECT t.*${extra} FROM "${table}" t WHERE store_id = $1`, [storeId]);
        tables[table] = rows.map(r => strip(table, r));
        rowCount += rows.length;
    }

    const payload: SnapshotPayload = {
        format: SNAPSHOT_FORMAT,
        version: SNAPSHOT_VERSION,
        storeId,
        storeName: String(store.rows[0].name),
        createdAt: new Date().toISOString(),
        tables,
    };
    const body = JSON.stringify(payload);
    const buffer = await gzip(Buffer.from(JSON.stringify({ format: SNAPSHOT_FORMAT, payload: body, sig: signPayload(body) }), 'utf8'));
    return { buffer, payload, rowCount };
};

/** Inflate, verify the signature, and check the shape. Throws SnapshotError. */
export const parseSnapshot = async (buffer: Buffer): Promise<SnapshotPayload> => {
    let outer: any;
    try {
        const raw = await gunzip(buffer, { maxOutputLength: MAX_INFLATED });
        outer = JSON.parse(raw.toString('utf8'));
    } catch {
        throw new SnapshotError('This is not a SalePilot backup file.');
    }
    if (outer?.format !== SNAPSHOT_FORMAT || typeof outer.payload !== 'string') {
        throw new SnapshotError('This is not a SalePilot backup file.');
    }
    if (!signatureMatches(outer.payload, outer.sig)) {
        throw new SnapshotError('This backup was changed after SalePilot wrote it, or was written by another server, so it cannot be restored.');
    }
    const p = JSON.parse(outer.payload) as SnapshotPayload;
    if (p.version > SNAPSHOT_VERSION) {
        throw new SnapshotError('This backup was made by a newer version of SalePilot.');
    }
    if (typeof p.storeId !== 'string' || !p.tables || typeof p.tables !== 'object') {
        throw new SnapshotError('This backup is incomplete.');
    }
    return p;
};

/** Every row must belong to the store being restored. */
export const assertBelongsTo = (p: SnapshotPayload, storeId: string) => {
    if (p.storeId !== storeId) {
        throw new SnapshotError(`This backup belongs to another shop ("${p.storeName}"). A shop can only be restored from its own backups.`, 403);
    }
    for (const [table, rows] of Object.entries(p.tables)) {
        if (!SAFE_IDENT.test(table) || !Array.isArray(rows)) throw new SnapshotError('This backup is malformed.');
        for (const row of rows) {
            if (!row || typeof row !== 'object' || row.store_id !== storeId) {
                throw new SnapshotError(`This backup has a ${table} row from another shop.`, 403);
            }
        }
    }
};

interface ColumnInfo { name: string; type: string; generated: boolean; identityAlways: boolean; serial: boolean; }

const columnInfo = async (client: any, tables: string[]): Promise<Map<string, ColumnInfo[]>> => {
    const { rows } = await client.query(
        `SELECT table_name, column_name, data_type, is_generated, identity_generation, column_default, is_identity
           FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
        [tables],
    );
    const out = new Map<string, ColumnInfo[]>();
    for (const r of rows) {
        if (!SAFE_IDENT.test(r.column_name)) continue;
        const list = out.get(r.table_name) ?? [];
        list.push({
            name: r.column_name,
            type: r.data_type,
            generated: r.is_generated === 'ALWAYS',
            identityAlways: r.identity_generation === 'ALWAYS',
            serial: r.is_identity === 'YES' || String(r.column_default || '').startsWith('nextval('),
        });
        out.set(r.table_name, list);
    }
    return out;
};

const primaryKeys = async (client: any, table: string): Promise<string[]> => {
    const { rows } = await client.query(
        `SELECT a.attname FROM pg_index i
           JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
          WHERE i.indrelid = $1::regclass AND i.indisprimary`,
        [`public."${table}"`],
    );
    return rows.map((r: any) => String(r.attname));
};

const toDb = (col: ColumnInfo, v: any) => {
    if (v === null || v === undefined) return null;
    if (col.type === 'json' || col.type === 'jsonb') return JSON.stringify(v);
    if (col.type === 'bytea' && v && v.type === 'Buffer' && Array.isArray(v.data)) return Buffer.from(v.data);
    return v;
};

/**
 * Move a serial column's sequence past the ids just restored, never back.
 *
 * Every shop draws from the same sequence and keeps selling during a restore.
 * setval() is not safe here: MAX(id) misses rows other sessions have not
 * committed yet, and even a value read from the sequence itself is stale by the
 * time setval() writes it. Either way ids already handed out are issued again
 * and another shop's sale fails. nextval() can only go forward, whoever else is
 * calling it, so the gap is closed by drawing the missing ids.
 *
 * Normally there is no gap, since the ids came from this sequence. There is one
 * when a backup is restored onto a rebuilt database.
 */
const advanceSequence = async (client: any, table: string, column: string, storeId: string) => {
    const { rows: [{ seq }] } = await client.query(
        'SELECT pg_get_serial_sequence($1, $2) AS seq', [`public."${table}"`, column]);
    if (!seq) return;
    // seq comes back from Postgres already schema-qualified and quoted.
    await client.query(
        `SELECT COUNT(nextval($1::regclass))
           FROM generate_series(1,
                (SELECT COALESCE(MAX("${column}"), 0)::bigint FROM "${table}" WHERE store_id = $2)
                - (SELECT CASE WHEN is_called THEN last_value ELSE last_value - 1 END FROM ${seq}))`,
        [seq, storeId]);
};

export interface RestoreResult {
    restored: { table: string; rows: number }[];
    totalRows: number;
    skippedTables: string[];
}

/**
 * Replace the store's data with the snapshot's, in one transaction.
 * Nothing changes unless everything goes in.
 */
export const restoreSnapshot = async (storeId: string, p: SnapshotPayload): Promise<RestoreResult> => {
    assertBelongsTo(p, storeId);

    const current = new Set(await storeScopedTables());
    const inFile = Object.keys(p.tables);
    const restorable = inFile.filter(t => current.has(t) && !NEVER_BACKUP.has(t) && !BACKUP_ONLY.has(t));
    const skippedTables = inFile.filter(t => !restorable.includes(t));

    // Fiscal invoices already sent to ZRA cannot be un-sent. A restore that
    // would delete one is refused rather than leave the tax records lying.
    if (restorable.includes('zra_filings')) {
        const kept = new Set((p.tables.zra_filings || []).map((r: any) => String(r.id)));
        const { rows } = await db.query(
            `SELECT id FROM zra_filings WHERE store_id = $1 AND filed_at IS NOT NULL`, [storeId]);
        const lost = rows.filter((r: any) => !kept.has(String(r.id)));
        if (lost.length) {
            throw new SnapshotError(`${lost.length} sale(s) made after this backup were already reported to ZRA, and restoring would erase them. Pick a newer backup.`, 409);
        }
    }

    const deleteOrder = deletionOrder(restorable, await foreignKeyEdges(restorable));
    const insertOrder = [...deleteOrder].reverse();

    const client = await (db as any)._pool.connect();
    const restored: { table: string; rows: number }[] = [];
    let totalRows = 0;
    try {
        await client.query('BEGIN');
        await client.query('SET LOCAL statement_timeout = 0');
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`store-restore:${storeId}`]);

        const cols = await columnInfo(client, restorable);

        // Keep the secrets the file left out.
        const preserved = new Map<string, { pk: string[]; byKey: Map<string, any> }>();
        for (const [table, stripped] of Object.entries(STRIPPED_COLUMNS)) {
            if (!restorable.includes(table)) continue;
            const pk = (await primaryKeys(client, table)).filter(c => SAFE_IDENT.test(c));
            if (!pk.length) continue;
            const sel = [...pk, ...stripped].map(c => `"${c}"`).join(', ');
            const { rows } = await client.query(`SELECT ${sel} FROM "${table}" WHERE store_id = $1`, [storeId]);
            const byKey = new Map<string, any>();
            for (const r of rows) byKey.set(pk.map(k => String(r[k])).join('\u0000'), r);
            preserved.set(table, { pk, byKey });
        }

        const pinnedKeys = new Map<string, string[]>();
        for (const table of deleteOrder) {
            const pinned = PINNED_ROWS[table];
            const pk = pinned ? await primaryKeys(client, table) : [];
            if (pinned && pk.length === 1 && SAFE_IDENT.test(pk[0])) {
                pinnedKeys.set(table, pk);
                await client.query(
                    `DELETE FROM "${table}" WHERE store_id = $1 AND "${pk[0]}"::text NOT IN (${pinned})`, [storeId]);
            } else {
                await client.query(`DELETE FROM "${table}" WHERE store_id = $1`, [storeId]);
            }
        }

        for (const table of insertOrder) {
            const rows = p.tables[table] || [];
            const info = (cols.get(table) || []).filter(c => !c.generated);
            const byName = new Map(info.map(c => [c.name, c]));
            const keep = preserved.get(table);
            if (keep) {
                for (const row of rows) {
                    const old = keep.byKey.get(keep.pk.map(k => String(row[k])).join('\u0000'));
                    if (old) for (const c of STRIPPED_COLUMNS[table]) row[c] = old[c];
                }
            }
            if (!rows.length) { restored.push({ table, rows: 0 }); continue; }

            // Columns the file has AND the table still has; a column dropped
            // since is ignored, a column added since takes its default.
            const names = [...new Set(rows.flatMap(r => Object.keys(r)))].filter(n => byName.has(n));
            const overriding = names.some(n => byName.get(n)!.identityAlways) ? ' OVERRIDING SYSTEM VALUE' : '';
            const pk = pinnedKeys.get(table);
            const upsert = pk
                ? ` ON CONFLICT ("${pk[0]}") DO UPDATE SET ${names.filter(n => n !== pk[0]).map(n => `"${n}" = EXCLUDED."${n}"`).join(', ')} WHERE "${table}".store_id = EXCLUDED.store_id`
                : ''; // never take over a row with the same id in another shop
            const batch = Math.max(1, Math.floor(60000 / names.length));
            for (let i = 0; i < rows.length; i += batch) {
                const chunk = rows.slice(i, i + batch);
                const params: any[] = [];
                const tuples = chunk.map(row => '(' + names.map(n => {
                    params.push(toDb(byName.get(n)!, row[n]));
                    return `$${params.length}`;
                }).join(', ') + ')');
                try {
                    await client.query(
                        `INSERT INTO "${table}" (${names.map(n => `"${n}"`).join(', ')})${overriding} VALUES ${tuples.join(', ')}${upsert}`,
                        params,
                    );
                } catch (e: any) {
                    throw new SnapshotError(`Could not put back ${table}: ${e.message}`, 409);
                }
            }

            for (const c of info.filter(c => c.serial && names.includes(c.name))) {
                await advanceSequence(client, table, c.name, storeId);
            }
            restored.push({ table, rows: rows.length });
            totalRows += rows.length;
        }

        await client.query('COMMIT');
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
    } finally {
        client.release();
    }

    return { restored: restored.filter(r => r.rows > 0), totalRows, skippedTables };
};

/** A readable copy of one table, for owners who just want to open a file. */
export const toCsv = (rows: any[]): string => {
    if (!rows.length) return '';
    const cols = [...new Set(rows.flatMap(r => Object.keys(r)))].filter(c => c !== 'store_id');
    const cell = (v: any) => {
        if (v === null || v === undefined) return '';
        const s = v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
        // Leading = + - @ would run as a formula in Excel / Sheets.
        const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s) ? `'${s}` : s;
        return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
    };
    return [cols.join(','), ...rows.map(r => cols.map(c => cell(r[c])).join(','))].join('\r\n');
};

/** Tables also written as CSV next to the snapshot. */
export const READABLE_TABLES = ['products', 'customers', 'sales', 'sale_items', 'expenses', 'suppliers'];
