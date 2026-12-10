/**
 * Who owns the shop someone is standing in.
 * --------------------------------------------------------------------------
 * `stores.owner_id` is written ONCE, at registration, to the account that
 * registered the shop (`stores.controller.ts` → registerStore). It is the
 * app's only record of ownership, and before this module it was surfaced
 * nowhere: no client received it, and exactly one API guard consulted it
 * (switching into a shop). A second `admin` was therefore indistinguishable
 * from the owner everywhere else.
 *
 * That is not a theoretical gap. A production audit on 2026-12-10 found 2 of 9
 * live shops already had a second admin who is not the owner — in one case a
 * shop assistant, given an admin account because the `staff` role could not do
 * what she needed.
 *
 * The key is the user id, never the email address. An email is mutable
 * (`PUT /users/:id` is admin-gated and will change anyone's) and globally
 * unique, so keying ownership on it would let an admin move the owner's email
 * aside, claim it, and become the owner in two ordinary steps.
 */

/** The fields this derivation needs from a `users ⋈ stores` row. */
export interface OwnershipRow {
    id?: string;
    role?: string;
    current_store_id?: string | null;
    /** `stores.owner_id` for the user's CURRENT store — not a users column. */
    owner_id?: string | null;
}

/**
 * Does this row describe the owner of the shop it currently points at?
 *
 * Four rules, in order:
 *  1. A `superadmin` always counts. The platform operator supports shops they
 *     do not own, and the Super Admin store picker puts them inside one.
 *  2. No current shop → nobody's owner.
 *  3. `owner_id` present → it must equal the user's id. This is the ordinary
 *     answer for every shop registered through the app.
 *  4. `owner_id IS NULL` → every admin counts. The backfill for shops created
 *     before the column existed reads `users.current_store_id`, which is
 *     best-effort: a shop whose admins all point elsewhere keeps a NULL owner.
 *     Without this fallback such a shop would be locked out of its own
 *     owner-only settings by a flag nobody holds. (The 2026-12-10 audit found
 *     no production shop in this state, so this is insurance, not a live path.)
 *
 * Note it is about the CURRENT shop: someone who owns shop A and holds admin in
 * shop B is the owner only while they are in A.
 */
export const deriveIsStoreOwner = (row: OwnershipRow | null | undefined): boolean => {
    if (!row) return false;
    if (row.role === 'superadmin') return true;
    if (!row.current_store_id) return false;
    if (row.owner_id) return row.owner_id === row.id;
    return row.role === 'admin';
};
