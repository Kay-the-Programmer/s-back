/**
 * Whether customers' WhatsApp replies are getting through.
 *
 * A reply whose signature cannot be verified is dropped, and nobody was told:
 * the customer saw it delivered, the shop saw nothing. The last accepted and
 * the last refused one are kept so the shop's own screens can say so.
 */
import type { MigrationClient } from './runner';

export async function up(client: MigrationClient): Promise<void> {
    await client.query(`ALTER TABLE whatsapp_config ADD COLUMN IF NOT EXISTS inbound_ok_at TIMESTAMPTZ;`);
    await client.query(`ALTER TABLE whatsapp_config ADD COLUMN IF NOT EXISTS inbound_refused_at TIMESTAMPTZ;`);
}
