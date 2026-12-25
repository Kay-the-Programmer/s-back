
import db from '../db_client';
import { GoogleGenerativeAI } from "@google/generative-ai";
import whatsAppService from './whatsapp.service';
import { phoneTailSql } from './marketing-consent';

const genAI = new GoogleGenerativeAI(process.env.API_KEY || '');

export class WhatsAppAIService {

    private async gatherCustomerContext(storeId: string, customerPhone: string, customerId?: string) {
        // Recent Orders
        let recentOrders: any[] = [];
        if (customerId) {
            const orders = await db.query(
                `SELECT s.transaction_id, s.total, s."timestamp" AS placed_at, s.payment_status, s.fulfillment_status,
                        (SELECT COALESCE(SUM(si.quantity), 0) FROM sale_items si
                          WHERE si.sale_id = s.transaction_id AND si.store_id = s.store_id) AS item_count
                   FROM sales s
                  WHERE s.store_id = $1 AND s.customer_id = $2
                  ORDER BY s."timestamp" DESC LIMIT 3`,
                [storeId, customerId]
            );
            recentOrders = orders.rows;
        }

        // Store Info
        const storeSettings = await db.query(
            'SELECT name, address, phone, email, website, business_hours FROM store_settings WHERE store_id = $1',
            [storeId]
        );
        const storeDocs = storeSettings.rows[0];

        // Specific Product Search (Simple keyword match if implied context exists - mocked here as general context)
        // In a real flow, we'd do vector search or keyword search based on user query

        return {
            customerOrders: recentOrders,
            storeInfo: storeDocs,
            customerPhone
        };
    }

    /** Who this chat is with, from the thread or, failing that, the number. */
    async findCustomerId(storeId: string, conversationId: string, phone: string): Promise<string | undefined> {
        const linked = await db.query(
            'SELECT customer_id FROM whatsapp_conversations WHERE id = $1 AND store_id = $2', [conversationId, storeId]);
        if (linked.rows[0]?.customer_id) return linked.rows[0].customer_id;
        const digits = String(phone ?? '').replace(/\D/g, '');
        if (digits.length < 7) return undefined;
        const match = await db.query(
            `SELECT c.id FROM customers c WHERE c.store_id = $1 AND ${phoneTailSql('c.phone')} = RIGHT($2, 9)
              ORDER BY c.created_at LIMIT 1`, [storeId, digits]);
        return match.rows[0]?.id;
    }

    /** The reply, or null when there is none worth sending: the message then waits for a person. */
    async generateResponse(storeId: string, conversationId: string, messageContent: string, customerPhone: string, customerId?: string): Promise<string | null> {
        if (!process.env.API_KEY) return null;

        try {
            const context = await this.gatherCustomerContext(storeId, customerPhone, customerId);

            const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });

            let systemPrompt = '';

            if (storeId === 'system') {
                systemPrompt = `
You are "SalePilot Core Support", the official platform intelligence for SalePilot.
You provide support to store owners and admins who use our platform.
Your tone is professional, technical yet accessible, and helping-oriented.
Use WhatsApp Business style: concise, polite, and helpful. Use emojis sparingly.

CONTEXT:
Platform: SalePilot (Omni-channel ERP & E-commerce platform)
Customer Context:
- Phone: ${context.customerPhone}
- Relationship: Likely a Store Owner or Admin

User Message: "${messageContent}"

INSTRUCTIONS:
1. Answer questions about the SalePilot platform (Inventory, Sales, Accounting, WhatsApp integration, etc.).
2. If they ask about their subscription, explain we offer Monthly and Yearly plans (Lite, Pro, Ultimate).
3. If they have technical trouble, suggest they provide details so you can assist or escalate to a human developer.
4. Keep responses short (under 100 words).
5. Do NOT invent specific data about their store that you don't see in context (which is currently limited for system-level support).
`;
            } else {
                systemPrompt = `
You are a helpful, friendly, and professional customer support assistant for a retail store named "${context.storeInfo?.name || 'our store'}".
You apply WhatsApp Business communication style: concise, polite, and helpful. Use emojis sparingly.

CONTEXT:
Store Info: 
- Address: ${context.storeInfo?.address || 'N/A'}
- Contact: ${context.storeInfo?.phone || 'N/A'}
- Email: ${context.storeInfo?.email || 'N/A'}
- Website: ${context.storeInfo?.website || 'N/A'}

Customer Context:
- Phone: ${context.customerPhone}
- Recent Orders: ${context.customerOrders.length > 0 ? JSON.stringify(context.customerOrders) : 'No recent orders found linked to this account.'}

User Message: "${messageContent}"

INSTRUCTIONS:
1. Answer the user's question directly.
2. If they ask about an order and you see it in Recent Orders, provide clear status.
3. If they ask about products, ask them specifically what they are looking for (unless you have product catalog access, which is not fully loaded in this context yet).
4. If the query is complex or an angry complaint, apologize and suggest they contact support at ${context.storeInfo?.phone || 'the store number'}.
5. Keep responses short (under 100 words preferred for WhatsApp).
6. Do NOT invent order details if not in the list.
`;
            }

            const result = await model.generateContent(systemPrompt);
            return result.response.text().trim() || null;

        } catch (error) {
            console.error('WhatsApp AI Generation Error:', error);
            return null;
        }
    }

    async handleIncomingMessage(storeId: string, from: string, messageBody: string, conversationId: string, customerId?: string) {
        // 1. Generate AI response
        const knownCustomer = customerId ?? await this.findCustomerId(storeId, conversationId, from);
        const aiResponse = await this.generateResponse(storeId, conversationId, messageBody, from, knownCustomer);
        // Our own trouble is not the customer's to read. Staff already have the
        // message in the inbox and a notification for it.
        if (!aiResponse) return;

        // 2. Send response via WhatsApp Service
        try {
            const sent = await whatsAppService.sendTextMessage(storeId, from, aiResponse);

            // 3. Log the outbound AI message
            await whatsAppService.logMessage(
                conversationId,
                storeId,
                'outbound',
                'text',
                aiResponse,
                sent?.messages?.[0]?.id,
                'sent',
                true
            );
        } catch (error) {
            console.error('Failed to send AI response:', error);
        }
    }
}

export default new WhatsAppAIService();
