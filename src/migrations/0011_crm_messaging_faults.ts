/**
 * What the CRM messaging fixes need stored.
 *
 * - Automatic AI replies were on for every connected shop, and the shop had no
 *   switch to see or change it. Nobody chose that, so it goes off everywhere
 *   and becomes a choice on the Connect screen.
 * - `round_started_at` is set while a campaign is part-way through its
 *   audience. A run sends to a limited number of people, and a one-off used to
 *   be marked completed after the first batch.
 * - `whatsapp_message_id` ties a campaign send to Meta's later delivery report.
 */
import type { MigrationClient } from './runner';

export async function up(client: MigrationClient): Promise<void> {
    await client.query(`ALTER TABLE whatsapp_config ALTER COLUMN auto_reply_enabled SET DEFAULT FALSE;`);
    await client.query(`UPDATE whatsapp_config SET auto_reply_enabled = FALSE WHERE auto_reply_enabled IS DISTINCT FROM FALSE;`);
    await client.query(`ALTER TABLE whatsapp_campaigns ADD COLUMN IF NOT EXISTS round_started_at TIMESTAMPTZ;`);
    await client.query(`ALTER TABLE whatsapp_campaign_sends ADD COLUMN IF NOT EXISTS whatsapp_message_id TEXT;`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_wa_campaign_sends_wamid ON whatsapp_campaign_sends(whatsapp_message_id);`);
}
