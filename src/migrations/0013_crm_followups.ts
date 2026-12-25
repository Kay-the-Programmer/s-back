/**
 * Debt reminders, follow-up tasks, tags and complaints.
 *
 * `debt_reminders` has no foreign key to customers on purpose. It is what stops
 * a customer being asked twice, and a store restore deletes and re-creates the
 * customers: the history has to survive that. The unique index is the claim a
 * sender takes before sending, so two servers cannot both text one person.
 */
import type { MigrationClient } from './runner';

export async function up(client: MigrationClient): Promise<void> {
    await client.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}';`);
    await client.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS debt_reminders_paused BOOLEAN NOT NULL DEFAULT FALSE;`);

    await client.query(`
        CREATE TABLE IF NOT EXISTS debt_reminder_settings (
            store_id TEXT PRIMARY KEY REFERENCES stores(id) ON DELETE CASCADE,
            enabled BOOLEAN NOT NULL DEFAULT FALSE,
            channel TEXT NOT NULL DEFAULT 'sms' CHECK (channel IN ('sms','whatsapp')),
            days_before INT NOT NULL DEFAULT 2,
            repeat_days INT NOT NULL DEFAULT 7,
            max_reminders INT NOT NULL DEFAULT 4,
            terms_days INT NOT NULL DEFAULT 30,
            send_hour INT NOT NULL DEFAULT 9,
            message TEXT,
            template_name TEXT,
            template_lang TEXT,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_by TEXT
        );`);

    await client.query(`
        CREATE TABLE IF NOT EXISTS debt_reminders (
            id TEXT PRIMARY KEY,
            store_id TEXT NOT NULL,
            customer_id TEXT NOT NULL,
            customer_name TEXT NOT NULL,
            phone TEXT NOT NULL,
            stage TEXT NOT NULL CHECK (stage IN ('upcoming','due')),
            sale_ids TEXT[] NOT NULL,
            amount NUMERIC(12,2) NOT NULL,
            channel TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'sending' CHECK (status IN ('sending','sent','failed')),
            error TEXT,
            whatsapp_message_id TEXT,
            sent_on DATE NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS uidx_debt_reminders_day ON debt_reminders(store_id, customer_id, sent_on);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_debt_reminders_wamid ON debt_reminders(whatsapp_message_id) WHERE whatsapp_message_id IS NOT NULL;`);

    await client.query(`
        CREATE TABLE IF NOT EXISTS crm_tasks (
            id TEXT PRIMARY KEY,
            store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
            customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            due_on DATE,
            assigned_to TEXT,
            assigned_name TEXT,
            status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
            created_by TEXT,
            created_by_name TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            done_at TIMESTAMPTZ,
            done_by_name TEXT
        );`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_crm_tasks_store ON crm_tasks(store_id, status, due_on);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_crm_tasks_customer ON crm_tasks(customer_id);`);

    // A complaint outlives the customer record, so it keeps their name.
    await client.query(`
        CREATE TABLE IF NOT EXISTS crm_complaints (
            id TEXT PRIMARY KEY,
            store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
            customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
            customer_name TEXT NOT NULL,
            details TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
            resolution TEXT,
            created_by TEXT,
            created_by_name TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            resolved_at TIMESTAMPTZ,
            resolved_by_name TEXT
        );`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_crm_complaints_store ON crm_complaints(store_id, status, created_at DESC);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_crm_complaints_customer ON crm_complaints(customer_id);`);
}
