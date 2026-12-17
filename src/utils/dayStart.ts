import db from '../db_client';
import { effectiveDayStartHour } from './businessTime';

/**
 * The shop's trading-day start hour (see businessTime.effectiveDayStartHour).
 * Cached briefly: every report asks, and the setting changes rarely.
 */
const cache = new Map<string, { hour: number; at: number }>();
const TTL_MS = 30_000;

export const getDayStartHour = async (storeId: string): Promise<number> => {
    const hit = cache.get(storeId);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.hour;
    try {
        const r = await db.query('SELECT day_start_hour, business_mode FROM store_settings WHERE store_id = $1', [storeId]);
        const hour = effectiveDayStartHour(r.rows[0]?.day_start_hour, r.rows[0]?.business_mode);
        cache.set(storeId, { hour, at: Date.now() });
        return hour;
    } catch {
        return 0;
    }
};

export const forgetDayStartHour = (storeId: string) => { cache.delete(storeId); };
