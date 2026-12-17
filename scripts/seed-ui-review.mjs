// Local-only: a shop + owner for reviewing screens in the browser.
// node scripts/seed-ui-review.mjs   (re-runnable)
// Login: uireview-owner@test.local / uireview-password-1
import pg from 'pg';
import bcrypt from 'bcryptjs';
const db = new pg.Client({ connectionString: process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot' });
await db.connect();
const STORE = 'uireview-store', OWNER = 'uireview-owner';
await db.query(`INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at, owner_id)
  VALUES ($1,'UI Review Shop','active','active','plan_enterprise', now() + interval '365 days', $2)
  ON CONFLICT (id) DO UPDATE SET subscription_status='active', subscription_plan='plan_enterprise', subscription_ends_at=now() + interval '365 days'`, [STORE, OWNER]);
await db.query(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
  VALUES ($1,'Review Owner',$2,$3,'admin',$4,TRUE)
  ON CONFLICT (id) DO UPDATE SET password_hash=EXCLUDED.password_hash, current_store_id=EXCLUDED.current_store_id`,
  [OWNER, 'uireview-owner@test.local', await bcrypt.hash('uireview-password-1', 10), STORE]);
for (let i = 1; i <= 4; i++) {
  await db.query(`INSERT INTO customers (id, name, phone, store_id, created_at) VALUES ($1,$2,$3,$4, now() - ($5 || ' days')::interval) ON CONFLICT (id) DO NOTHING`,
    [`uireview-cust-${i}`, ['Mary Banda', 'John Phiri', 'Ruth Mwale', 'Peter Zulu'][i - 1], `09770000${i}0`, STORE, String(i * 20)]);
}
const acts = [
  ['Sale Completed', 'Sale #1042 — K 245.00 cash'],
  ['Product Price Changed', 'Coca-Cola 500ml: K 12.00 → K 13.50'],
  ['Stock Adjusted', 'Bread: +24 (delivery)'],
  ['User Login', 'Signed in from Chrome on Windows'],
  ['Product Deleted', 'Old stock: Tea bags 50s'],
  ['Store Settings Updated', 'Receipt footer changed'],
];
await db.query("DELETE FROM audit_logs WHERE store_id = $1", [STORE]);
for (const [i, [action, details]] of acts.entries()) {
  await db.query(`INSERT INTO audit_logs (id, timestamp, user_id, user_name, action, details, store_id)
    VALUES ($1, now() - ($2 || ' hours')::interval, $3, 'Review Owner', $4, $5, $6)`,
    [`uireview-log-${i}`, String(i * 3 + 1), OWNER, action, details, STORE]);
}
console.log('seeded', STORE);
await db.end();
