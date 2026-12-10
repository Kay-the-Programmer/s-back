/**
 * Centralized Role-Based Access Control (RBAC)
 * --------------------------------------------------------------------------
 * Single source of truth for *what each role is allowed to do*.
 *
 * - `Role`          – the identity a user carries (stored on users.role).
 * - `Permission`    – a fine-grained `resource:action` capability.
 * - `ROLE_PERMISSIONS` – the matrix mapping each role to its capabilities.
 *
 * Route handlers should depend on Permissions (via `requirePermission`)
 * rather than hard-coding role names, so that the access model can evolve in
 * one place. `authorize(...roles)` remains available for the rare cases where
 * gating on identity (rather than capability) is genuinely what we want
 * (e.g. platform-only endpoints).
 *
 * The model is DENY BY DEFAULT: a role only has a permission if it is listed
 * explicitly in the matrix below.
 */
import express from 'express';

export type Role =
    | 'superadmin'
    | 'admin'
    | 'staff'
    | 'inventory_manager'
    | 'customer'
    | 'supplier';

export type Permission =
    // Platform administration (SaaS owner)
    | 'platform:manage'
    // Team & access control
    | 'users:manage'
    // Store settings
    | 'settings:read'
    | 'settings:manage'
    // Finance
    | 'accounting:manage'
    | 'expenses:manage'
    // Record an expense and see the ones you recorded — no edit, no delete, no
    // visibility of anyone else's. Held by sales staff for petty cash at the
    // till; `expenses:manage` (admin) is the full surface.
    | 'expenses:record'
    | 'billing:manage'
    // Audit trail
    | 'audit:read'
    // Inventory / products / categories
    | 'inventory:read'
    | 'inventory:manage'
    // Suppliers & purchasing (purchase orders, stock takes)
    | 'suppliers:manage'
    | 'purchasing:manage'
    // Sales / POS
    | 'sales:read'
    | 'sales:perform'
    // Returns
    | 'returns:perform'
    // Cash drawer. `operate` is the cashier's own till: open it with a float,
    // record money in and out, close it with a count. `manage` is the owner's
    // view — every session in the store, and the expected-cash figure a count
    // is checked against. They are deliberately separate: a cashier who can see
    // what the drawer *should* hold can make the count match it, which is the
    // one thing a till count exists to prevent.
    | 'cash:operate'
    | 'cash:manage'
    // Stand at the till and allow one thing a cashier may not do alone: a
    // discount past the store limit, a large refund, a big pay-out. Held by
    // whoever is trusted to answer for it, and every use is recorded against
    // them by name.
    | 'override:authorize'
    // Customer quotations & invoices. `create` covers drafting, issuing and
    // converting a document; `manage` adds editing an issued one and deleting.
    | 'sales_docs:create'
    | 'sales_docs:manage'
    // Customers (CRM)
    | 'customers:read'
    | 'customers:create'
    | 'customers:manage'
    // Reports
    | 'reports:dashboard'
    | 'reports:sales'
    // Messaging integrations (WhatsApp / SMS)
    | 'messaging:read'
    | 'messaging:send'
    | 'messaging:manage'
    // Open bills (restaurants, bars, cafes). `operate` is the waiter's job:
    // open a bill, add rounds to it, settle it. `void` throws away a bill with
    // items on it — a table that walked out, or a mis-keyed order — which is
    // written off revenue, so it stays with whoever answers for the float.
    | 'tabs:operate'
    | 'tabs:void'
    // A lodge's rooms. `rooms:manage` is the owner's job — what rooms exist,
    // what they cost, which are out of service. `bookings:operate` is the front
    // desk: book a room, check a guest in, check them out. `bookings:void`
    // cancels or no-shows a stay, which is a night's trade written off, so it
    // stays with whoever answers for the takings.
    | 'rooms:manage'
    | 'bookings:operate'
    | 'bookings:void'
    // AI assistant tools
    | 'ai:use';

/**
 * Every store-level permission (i.e. everything except platform administration).
 * A store `admin` holds all of these for their own store; `superadmin` holds
 * these plus `platform:manage`.
 */
const STORE_PERMISSIONS: Permission[] = [
    'users:manage',
    'settings:read',
    'settings:manage',
    'accounting:manage',
    'expenses:manage',
    'expenses:record',
    'billing:manage',
    'audit:read',
    'inventory:read',
    'inventory:manage',
    'suppliers:manage',
    'purchasing:manage',
    'sales:read',
    'sales:perform',
    'returns:perform',
    'cash:operate',
    'cash:manage',
    'override:authorize',
    'sales_docs:create',
    'sales_docs:manage',
    'customers:read',
    'customers:create',
    'customers:manage',
    'reports:dashboard',
    'reports:sales',
    'messaging:read',
    'messaging:send',
    'messaging:manage',
    'tabs:operate',
    'tabs:void',
    'rooms:manage',
    'bookings:operate',
    'bookings:void',
    'ai:use',
];

/**
 * The access-control matrix. DENY BY DEFAULT — a role can only do what is
 * listed here.
 */
export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
    // Platform owner: full access to every store-level capability plus the
    // platform administration surface.
    superadmin: ['platform:manage', ...STORE_PERMISSIONS],

    // Store owner / administrator: full control of a single store.
    admin: [...STORE_PERMISSIONS],

    // Inventory manager: stock, products, suppliers, purchasing and the
    // operational dashboard. No sales, finance, team or settings management.
    inventory_manager: [
        'inventory:read',
        'inventory:manage',
        'suppliers:manage',
        'purchasing:manage',
        'reports:dashboard',
        'settings:read',
        // A lodge's duty manager: sets up the rooms and can write off a stay,
        // which is the same level of trust as repricing stock.
        'rooms:manage',
        'bookings:operate',
        'bookings:void',
        'ai:use',
    ],

    // Sales staff: the POS, sales, returns, basic CRM and inventory look-ups,
    // plus recording their own expenses (petty cash at the till).
    // Cannot edit/delete customers, manage stock, team, or the books.
    staff: [
        'inventory:read',
        'sales:read',
        'sales:perform',
        'returns:perform',
        // Runs their own till, but cannot see the expected figure or anyone
        // else's session — see 'cash:manage'.
        'cash:operate',
        // Takes orders onto open bills. Voiding one with items on it is
        // written-off revenue, so that stays with a manager.
        'tabs:operate',
        // Works the front desk: books rooms, checks guests in and out.
        // Cancelling a stay is written-off trade, so that stays with a manager.
        'bookings:operate',
        'expenses:record',
        'sales_docs:create',
        'customers:read',
        'customers:create',
        'reports:sales',
        'settings:read',
        'messaging:read',
        'messaging:send',
        'ai:use',
    ],

    // Retired account types (customer, supplier). They hold no store permissions.
    customer: [],
    supplier: [],
};

/** Does the given role hold the given permission? */
export const roleHasPermission = (role: Role | undefined, permission: Permission): boolean => {
    if (!role) return false;
    const perms = ROLE_PERMISSIONS[role];
    return !!perms && perms.includes(permission);
};

/** All permissions held by a role (useful for surfacing to the client). */
export const permissionsForRole = (role: Role | undefined): Permission[] =>
    role && ROLE_PERMISSIONS[role] ? [...ROLE_PERMISSIONS[role]] : [];

const forbidden = (res: express.Response, message: string) =>
    res.status(403).json({ message, code: 'FORBIDDEN' });

const unauthenticated = (res: express.Response) =>
    res.status(401).json({ message: 'Not authorized, no token', code: 'NO_TOKEN' });

/**
 * Gate a route on one or more permissions. The user must hold EVERY permission
 * listed. Must run after `protect` (which populates req.user).
 */
export const requirePermission = (...permissions: Permission[]) =>
    (req: express.Request, res: express.Response, next: express.NextFunction) => {
        const role = req.user?.role as Role | undefined;
        if (!req.user) return unauthenticated(res);
        const ok = permissions.every(p => roleHasPermission(role, p));
        if (!ok) {
            return forbidden(res, `Forbidden: requires permission ${permissions.join(', ')}`);
        }
        next();
    };

/**
 * Gate a route on one or more permissions where holding ANY one is sufficient.
 */
export const requireAnyPermission = (...permissions: Permission[]) =>
    (req: express.Request, res: express.Response, next: express.NextFunction) => {
        const role = req.user?.role as Role | undefined;
        if (!req.user) return unauthenticated(res);
        const ok = permissions.some(p => roleHasPermission(role, p));
        if (!ok) {
            return forbidden(res, `Forbidden: requires one of ${permissions.join(', ')}`);
        }
        next();
    };

/**
 * Gate a route on OWNING the current shop, not merely holding `admin` in it.
 *
 * For the handful of decisions that are the proprietor's alone — today, which
 * report cards each role is shown. `req.user.isStoreOwner` is derived per
 * request in `protect` from `stores.owner_id`; it is never read from a client,
 * so this cannot be spoofed by sending a flag.
 *
 * Deliberately narrow. Billing, store deletion and team management remain
 * `adminOnly`, because widening those is a separate decision with its own
 * migration of expectations — see `salepilot/ROLE_REPORTS_PLAN.md` Part 2.5.
 */
export const requireStoreOwner = (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
) => {
    if (!req.user) return unauthenticated(res);
    if (!req.user.isStoreOwner) {
        return forbidden(
            res,
            'Only the shop owner can change this.',
        );
    }
    next();
};

/**
 * Gate a route on identity (role membership). Prefer `requirePermission` for
 * capability checks; use this only for genuinely role-scoped surfaces.
 */
export const authorize = (...roles: Role[]) =>
    (req: express.Request, res: express.Response, next: express.NextFunction) => {
        if (!req.user) return unauthenticated(res);
        if (!roles.includes(req.user.role as Role)) {
            return forbidden(res, `Forbidden: requires role ${roles.join(', ')}`);
        }
        next();
    };
