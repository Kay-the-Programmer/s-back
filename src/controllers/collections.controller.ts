/** Who owes the shop money: the till's list for collecting it. */
import { round2 } from '../utils/money';
import express from 'express';
import { localNow } from '../services/automation.service';
import { getSettings, loadDebts } from '../services/debt-reminder.service';

/** Every customer who owes, whoever should have paid first on top. */
export const listOwing = async (req: express.Request, res: express.Response) => {
    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
    try {
        const settings = await getSettings(storeId);
        const byCustomer = new Map<string, any>();
        for (const d of await loadDebts(storeId, settings.termsDays)) {
            let c = byCustomer.get(d.customerId);
            // Debts come oldest due date first, so the first one is the most urgent.
            if (!c) byCustomer.set(d.customerId, c = { customerId: d.customerId, name: d.name, phone: d.phone, owed: 0, dueOn: d.dueOn, invoices: [] });
            c.owed = round2(c.owed + d.owed);
            c.invoices.push({ saleId: d.saleId, soldAt: d.soldAt, dueOn: d.dueOn, dueDate: d.dueDate, total: d.total, owed: d.owed });
        }
        return res.json({ today: localNow().date, remindersOn: settings.enabled, customers: [...byCustomer.values()] });
    } catch (error) {
        console.error('Could not list who owes:', error);
        return res.status(500).json({ message: 'Could not load who owes. Try again.' });
    }
};
