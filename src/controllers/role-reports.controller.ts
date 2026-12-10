/**
 * GET / PUT /settings/role-reports — which report cards each role is shown.
 * --------------------------------------------------------------------------
 * Its own endpoint, deliberately NOT a field on PUT /settings.
 *
 * The settings screen round-trips the whole object it read from GET /settings.
 * Had this field lived there and been gated on ownership, a non-owner admin
 * saving the tax rate would have been sending a field they may not write, been
 * refused, and lost the ability to save settings at all. It is also kept out of
 * the GET /settings payload so no client can echo it back by accident.
 *
 * Reading is `settings:read` — an admin needs to SEE the switches to understand
 * why their cashier's screen looks as it does, even when they cannot move them.
 * Writing is the owner's alone (see auth/rbac.ts requireStoreOwner).
 */
import express from 'express';
import db from '../db_client';
import { Role } from '../auth/rbac';
import {
    CONFIGURABLE_ROLES,
    CARD_BY_KEY,
    cardSettingsForRole,
    parseRoleReportCards,
    roleMayHoldCard,
    RoleReportCards,
    ReportCardKey,
} from '../auth/reportCards';
import { auditService } from '../services/audit.service';
import { ensureStoreSettingsRow } from './settings.controller';

const ROLE_LABELS: Partial<Record<Role, string>> = {
    staff: 'Sales staff',
    inventory_manager: 'Inventory manager',
};

const storeOf = (req: express.Request): string | undefined =>
    (req as any).tenant?.storeId || req.user?.currentStoreId;

const loadToggles = async (storeId: string): Promise<RoleReportCards> => {
    const { rows } = await db.query(
        'SELECT role_report_cards FROM store_settings WHERE store_id = $1',
        [storeId],
    );
    return parseRoleReportCards(rows[0]?.role_report_cards);
};

export const getRoleReports = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) {
        return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
    }
    try {
        const toggles = await loadToggles(storeId);
        return res.status(200).json({
            // The client renders the switches read-only when this is false,
            // rather than offering a save that would 403.
            canEdit: !!req.user?.isStoreOwner,
            roles: CONFIGURABLE_ROLES
                .map(role => ({
                    role,
                    label: ROLE_LABELS[role] || role,
                    cards: cardSettingsForRole(role, toggles),
                }))
                // A role with no cards available to it has nothing to configure
                // yet; showing an empty panel would read as a bug.
                .filter(r => r.cards.length > 0),
        });
    } catch (error) {
        console.error('Error reading role report cards:', error);
        return res.status(500).json({ message: 'Error reading the report settings' });
    }
};

export const updateRoleReports = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) {
        return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
    }

    const body = (req.body || {}) as { role?: string; cards?: Record<string, unknown> };
    const role = String(body.role || '') as Role;
    if (!CONFIGURABLE_ROLES.includes(role)) {
        return res.status(400).json({
            message: `Choose one of: ${CONFIGURABLE_ROLES.join(', ')}.`,
        });
    }
    if (!body.cards || typeof body.cards !== 'object' || Array.isArray(body.cards)) {
        return res.status(400).json({ message: 'Send the cards to change as an object of key: true/false.' });
    }

    // Validate every key before writing anything: a request that is half
    // understood is rejected, not half applied.
    const accepted: Partial<Record<ReportCardKey, boolean>> = {};
    for (const [key, value] of Object.entries(body.cards)) {
        const card = CARD_BY_KEY[key];
        if (!card) {
            return res.status(400).json({ message: `There is no report card called "${key}".` });
        }
        if (typeof value !== 'boolean') {
            return res.status(400).json({ message: `"${key}" must be true or false.` });
        }
        // The owner can switch a card OFF freely, but switching one ON for a
        // role that lacks its permissions is refused here as well as being
        // ignored by the resolver. Refusing it means the owner is told, rather
        // than saving a preference that silently does nothing.
        if (value && !roleMayHoldCard(role, card)) {
            return res.status(400).json({
                message: `${ROLE_LABELS[role] || role} cannot be shown "${card.label}" — the role does not have access to that information.`,
            });
        }
        accepted[key as ReportCardKey] = value;
    }

    try {
        const existing = await loadToggles(storeId);
        const merged: RoleReportCards = {
            ...existing,
            [role]: { ...(existing[role] || {}), ...accepted },
        };

        // A shop that has never opened Settings has no settings row, and the
        // owner should still be able to set this. `ensureStoreSettingsRow` is
        // the one place that knows which of its columns are NOT NULL — a
        // shorter INSERT written here died on `tax_rate`.
        await ensureStoreSettingsRow(storeId);
        await db.query(
            `UPDATE store_settings SET role_report_cards = $2::jsonb WHERE store_id = $1`,
            [storeId, JSON.stringify(merged)],
        );

        // Named in the audit trail, unlike a generic settings save: the whole
        // point of the screen is that the owner decides, so the record says
        // which role and which cards changed.
        const changed = Object.entries(accepted)
            .map(([k, v]) => `${CARD_BY_KEY[k]?.label || k}: ${v ? 'on' : 'off'}`)
            .join(', ');
        auditService.log(
            req.user!,
            'Role Reports Updated',
            `${ROLE_LABELS[role] || role} — ${changed}`,
        );

        const toggles = await loadToggles(storeId);
        return res.status(200).json({
            canEdit: true,
            role,
            cards: cardSettingsForRole(role, toggles),
        });
    } catch (error) {
        console.error('Error updating role report cards:', error);
        return res.status(500).json({ message: 'Error saving the report settings' });
    }
};
