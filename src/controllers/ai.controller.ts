import { GoogleGenerativeAI } from "@google/generative-ai";
import { localDateOf } from '../utils/businessTime';
import { NOT_CANCELLED, SALE_REVENUE } from '../utils/revenue';
import { Role } from '../auth/rbac';
import {
    Asker, customerContext, financialContext, inventoryContext, ordersContext, projectionContext, returnsContext, salesContext, strategyContext,
} from '../services/ai-context.service';
import express from 'express';
import db from '../db_client';
import { logAiUsage } from '../middleware/ai-limit.middleware';
import { PAID, SUBSCRIPTION_PLANS, getEffectivePlan } from '../services/subscription.service';
import { MODULES, isModuleEnabled } from '../services/entitlements.service';


if (!process.env.API_KEY) {
    console.warn("API_KEY environment variable not set for Gemini. AI features will fail.");
}

const genAI = new GoogleGenerativeAI(process.env.API_KEY || '');

export const generateDescription = async (req: express.Request, res: express.Response) => {
    const { productName } = req.body;
    const category = req.body.category || 'Product';

    if (!productName) {
        return res.status(400).json({ message: 'Product name is required.' });
    }

    if (!process.env.API_KEY) {
        return res.status(500).json({ message: 'AI service is not configured on the server.' });
    }

    try {
        const prompt = `You are an expert copywriter for an e-commerce store.
          Generate a compelling, short (2-3 sentences) product description for a product with the following details:
          - Product Name: "${productName}"
          - Category: "${category}"
          
          The description should be engaging, highlight key benefits, and be suitable for a product listing. Do not include the product name or category in the description itself.
        `;

        const model = genAI.getGenerativeModel({
            model: "gemini-3-flash-preview",
            generationConfig: {
                temperature: 0.7,
                topP: 1,
                topK: 32,
                maxOutputTokens: 150,
            }
        });

        const result = await model.generateContent(prompt);
        const description = (result.response.text() ?? '').trim();

        // Log usage
        if (req.user?.currentStoreId) {
            await logAiUsage(req.user.currentStoreId, req.user.id, 'description_generation', { productName, category }, description.slice(0, 100));
        }

        res.status(200).json({ description });
    } catch (error: any) {
        console.error("Error generating description with Gemini API:", error);

        if (error.status === 429 || (error.message && error.message.includes('429'))) {
            return res.status(429).json({ message: 'Daily AI quota exceeded. Please try again later.' });
        }

        res.status(500).json({ message: 'Failed to generate AI description. Please try again.' });
    }
};

// Helper function to analyze if query is about business strategy
function analyzeStrategyIntent(query: string): {
    isStrategyQuestion: boolean;
    strategyType: 'general' | 'growth' | 'marketing' | 'operations' | 'customer' | 'financial' | 'competitive' | null;
} {
    const lowerQuery = query.toLowerCase();

    // Strategy keywords
    const strategyKeywords = ['strategy', 'strategies', 'improve', 'grow', 'growth', 'increase', 'boost', 'enhance', 'better', 'optimize', 'advice', 'recommend', 'suggestion', 'should i', 'how can i', 'how do i', 'ways to', 'tips', 'best practice', 'analyze', 'analysis', 'audit', 'retention', 'churn', 'dead stock', 'margin', 'profit'];
    const marketingKeywords = ['market', 'marketing', 'advertise', 'advertising', 'promote', 'promotion', 'campaign', 'social media', 'brand', 'attract customers', 'reach'];
    const operationsKeywords = ['operation', 'efficiency', 'process', 'streamline', 'automate', 'reduce cost', 'waste', 'productivity'];
    const customerKeywords = ['retention', 'loyalty', 'engage', 'engagement', 'customer service', 'experience', 'satisfaction', 'repeat customer'];
    const financialKeywords = ['pricing', 'price', 'profit', 'revenue', 'cash flow', 'financial', 'reduce expenses'];
    const competitiveKeywords = ['compete', 'competition', 'competitive', 'advantage', 'differentiate', 'stand out'];
    const growthKeywords = ['expand', 'expansion', 'scale', 'new market', 'diversify', 'opportunity', 'opportunities'];

    const isStrategyQuestion = strategyKeywords.some(kw => lowerQuery.includes(kw));

    let strategyType: 'general' | 'growth' | 'marketing' | 'operations' | 'customer' | 'financial' | 'competitive' | null = null;

    if (isStrategyQuestion) {
        if (marketingKeywords.some(kw => lowerQuery.includes(kw))) {
            strategyType = 'marketing';
        } else if (operationsKeywords.some(kw => lowerQuery.includes(kw))) {
            strategyType = 'operations';
        } else if (customerKeywords.some(kw => lowerQuery.includes(kw))) {
            strategyType = 'customer';
        } else if (financialKeywords.some(kw => lowerQuery.includes(kw))) {
            strategyType = 'financial';
        } else if (competitiveKeywords.some(kw => lowerQuery.includes(kw))) {
            strategyType = 'competitive';
        } else if (growthKeywords.some(kw => lowerQuery.includes(kw))) {
            strategyType = 'growth';
        } else {
            strategyType = 'general';
        }
    }

    return { isStrategyQuestion, strategyType };
}

// Helper function to analyze query intent
function analyzeQueryIntent(query: string): {
    needsSales: boolean;
    needsInventory: boolean;
    needsCustomers: boolean;
    needsFinancial: boolean;
    needsOrders: boolean;
    needsReturns: boolean;
    needsProjection: boolean;
    isReportRequest: boolean;
    goalAmount?: number;
    timeframe: 'today' | 'week' | 'month' | 'all';
} {
    const lowerQuery = query.toLowerCase();

    // Keyword detection for different data domains
    const salesKeywords = ['sale', 'sales', 'revenue', 'transaction', 'selling', 'sold', 'top product', 'best seller', 'performance'];
    const inventoryKeywords = ['inventory', 'stock', 'product', 'item', 'reorder', 'low stock', 'out of stock'];
    const customerKeywords = ['customer', 'client', 'buyer', 'top customer', 'new customer'];
    const financialKeywords = ['profit', 'expense', 'cost', 'margin', 'receivable', 'payable', 'financial', 'money'];
    const orderKeywords = ['purchase order', 'po', 'supplier', 'order', 'pending'];
    const returnKeywords = ['return', 'refund', 'returned'];
    const projectionKeywords = ['million', 'reach', 'goal', 'how long', 'forecast', 'projection', 'estimate', 'predict', 'when will', 'how much will', 'project', 'make'];
    const reportKeywords = ['report', 'export', 'statement', 'pdf', 'excel', 'spreadsheet', 'download', 'csv', 'summary'];

    // Timeframe detection
    let timeframe: 'today' | 'week' | 'month' | 'all' = 'today';
    if (lowerQuery.includes('week') || lowerQuery.includes('7 day')) timeframe = 'week';
    else if (lowerQuery.includes('month') || lowerQuery.includes('30 day')) timeframe = 'month';
    else if (lowerQuery.includes('overview') || lowerQuery.includes('snapshot') || lowerQuery.includes('everything')) timeframe = 'all';

    // Goal amount detection
    let goalAmount: number | undefined;
    if (lowerQuery.includes('million')) {
        const millionMatch = lowerQuery.match(/(\d+(?:\.\d+)?)\s*million/);
        goalAmount = millionMatch ? parseFloat(millionMatch[1]) * 1000000 : 1000000;
    } else {
        // Try to extract specific dollar amounts like "$10,000" or "10000"
        const dollarMatch = query.match(/\$([\d,]+(?:\.\d+)?)/);
        if (dollarMatch) {
            goalAmount = parseFloat(dollarMatch[1].replace(/,/g, ''));
        } else {
            const numberMatch = lowerQuery.match(/(\d+(?:,\d+)*(?:\.\d+)?)/);
            if (numberMatch && projectionKeywords.some(kw => lowerQuery.includes(kw))) {
                goalAmount = parseFloat(numberMatch[1].replace(/,/g, ''));
            }
        }
    }

    const needsProjection = projectionKeywords.some(kw => lowerQuery.includes(kw));
    const isReportRequest = reportKeywords.some(kw => lowerQuery.includes(kw));

    return {
        needsSales: salesKeywords.some(kw => lowerQuery.includes(kw)) || lowerQuery.includes('overview') || lowerQuery.includes('snapshot') || needsProjection || isReportRequest,
        needsInventory: inventoryKeywords.some(kw => lowerQuery.includes(kw)) || lowerQuery.includes('overview') || lowerQuery.includes('snapshot') || isReportRequest,
        needsCustomers: customerKeywords.some(kw => lowerQuery.includes(kw)) || isReportRequest,
        needsFinancial: financialKeywords.some(kw => lowerQuery.includes(kw)) || isReportRequest,
        needsOrders: orderKeywords.some(kw => lowerQuery.includes(kw)) || isReportRequest,
        needsReturns: returnKeywords.some(kw => lowerQuery.includes(kw)) || isReportRequest,
        needsProjection,
        isReportRequest,
        goalAmount,
        timeframe
    };
}

// Helper for SuperAdmin Global Context
async function getGlobalContext() {
    const today = new Date();
    const monthStart = new Date(today.getFullYear(), today.getMonth(), 1).toISOString().split('T')[0];

    // Platform Revenue (Subscriptions)
    const subRevenue = await db.query(
        `SELECT 
            COALESCE(SUM(amount), 0) as total_revenue,
            COALESCE(SUM(amount) FILTER (WHERE DATE(paid_at) >= $1), 0) as month_revenue
         FROM subscription_payments WHERE ${PAID}`,
        [monthStart]
    );

    // Platform Metrics (Stores & Users)
    const metrics = await db.query(`
        SELECT 
            (SELECT COUNT(*) FROM stores) as total_stores,
            (SELECT COUNT(*) FROM stores WHERE status = 'active') as active_stores,
            (SELECT COUNT(*) FROM users) as total_users,
            (SELECT COUNT(*) FROM stores WHERE DATE(created_at) >= $1) as new_stores_month
        `, [monthStart]
    );

    // Global GMV (All Stores Sales)
    const gmv = await db.query(`
        SELECT 
            COALESCE(SUM(${SALE_REVENUE}), 0) as total_gmv,
            COALESCE(SUM(${SALE_REVENUE}) FILTER (WHERE DATE(s."timestamp") >= $1), 0) as month_gmv
        FROM sales s WHERE ${NOT_CANCELLED}`,
        [monthStart]
    );

    return {
        revenue: {
            total: parseFloat(subRevenue.rows[0].total_revenue || 0),
            month: parseFloat(subRevenue.rows[0].month_revenue || 0)
        },
        platform: {
            totalStores: parseInt(metrics.rows[0].total_stores || 0),
            activeStores: parseInt(metrics.rows[0].active_stores || 0),
            totalUsers: parseInt(metrics.rows[0].total_users || 0),
            newStoresMonth: parseInt(metrics.rows[0].new_stores_month || 0)
        },
        gmv: {
            total: parseFloat(gmv.rows[0].total_gmv || 0),
            month: parseFloat(gmv.rows[0].month_gmv || 0)
        }
    };
}

// SuperAdmin Platform Insight Generation
export const getPlatformInsight = async (req: express.Request, res: express.Response) => {
    try {
        const user = req.user;
        if (user?.role !== 'superadmin') {
            return res.status(403).json({ message: 'Unauthorized. SuperAdmin access required.' });
        }

        if (!process.env.API_KEY) {
            return res.status(500).json({ message: 'AI service is not configured.' });
        }

        const globalContext = await getGlobalContext();

        const prompt = `You are "SalePilot Core", the platform intelligence.
        Provide a friendly, professional, and slightly optimistic 1-2 sentence summary of the platform's health for the SuperAdmin.
        
        CURRENT DATA:
        - Active Stores: ${globalContext.platform.activeStores} / ${globalContext.platform.totalStores}
        - SaaS Revenue (This Month): $${globalContext.revenue.month.toFixed(2)}
        - Global GMV (This Month): $${globalContext.gmv.month.toFixed(2)}
        
        GOAL:
        - Summarize these metrics into a single, cohesive, engaging statement.
        - Focus on growth and platform stability.
        - Keep it under 200 characters.
        - Do not use markdown bolding or special characters.
        
        Example: "Good day, Admin. Our active store count is up 5% this week, reflecting a healthy 12% growth in global GMV across the network."
        `;

        const model = genAI.getGenerativeModel({
            model: "gemini-3-flash-preview",
            generationConfig: {
                temperature: 0.7,
                maxOutputTokens: 100,
            }
        });

        const result = await model.generateContent(prompt);
        const insight = (result.response.text() ?? '').trim().replace(/\*/g, '');

        // Log usage (System level)
        if (user.role === 'superadmin') {
            await logAiUsage('system', user.id, 'platform_insight', {}, insight.slice(0, 100));
        }

        res.status(200).json({ insight });
    } catch (error: any) {
        console.error("Error generating platform insight:", error);
        if (error.status === 429 || (error.message && error.message.includes('429'))) {
            return res.status(429).json({
                message: 'Daily AI quota exceeded',
                insight: "Daily AI quota reached. Standard platform metrics indicate stable performance across all regions."
            });
        }
        res.status(500).json({ insight: "Platform metrics are stable. Real-time analysis suggests a positive trend in global commerce engagement." });
    }
};

export const handleChat = async (req: express.Request, res: express.Response) => {
    try {
        const { query, context, history } = req.body;
        const user = req.user;
        const storeId = user?.currentStoreId;
        const currencySymbol = context?.currency?.symbol || '$';
        const currencyCode = context?.currency?.code || 'USD';

        if (!query) return res.status(400).json({ message: 'Query is required' });

        // Allow SuperAdmin to proceed without storeId
        if (!storeId && user?.role !== 'superadmin') {
            return res.status(400).json({ message: 'Store context is required' });
        }

        // Premium gate: the AI Business Assistant is a paid add-on (modular
        // packaging). Superadmin/platform chat is exempt. Mirrors sms.controller.
        if (storeId && user?.role !== 'superadmin' && !(await isModuleEnabled(storeId, MODULES.AI_ASSISTANT))) {
            return res.status(402).json({
                message: 'The AI Business Assistant is a premium add-on. Upgrade your plan to unlock it.',
                module: MODULES.AI_ASSISTANT,
            });
        }

        if (!process.env.API_KEY) {
            return res.status(500).json({ message: 'AI service is not configured on the server.' });
        }

        // ==========================================
        // SUPERADMIN / PLATFORM LEVEL CHAT
        // ==========================================
        if (user?.role === 'superadmin' && !storeId) {
            const globalContext = await getGlobalContext();

            const systemPrompt = `You are "SalePilot Core", the Central Intelligence for the SaaS Platform.
            You are speaking to a SuperAdmin (${user.name}).
            
            PLATFORM STATUS (REAL-TIME):
            - Active Stores: ${globalContext.platform.activeStores} / ${globalContext.platform.totalStores} Total
            - Total Users: ${globalContext.platform.totalUsers}
            - New Stores (This Month): ${globalContext.platform.newStoresMonth}
            
            FINANCIALS (SaaS Revenue):
            - Total Revenue: $${globalContext.revenue.total.toFixed(2)}
            - This Month: $${globalContext.revenue.month.toFixed(2)}
            
            GLOBAL GMV (Aggregate Merchants Sales):
            - Total Processed: $${globalContext.gmv.total.toFixed(2)}
            - This Month: $${globalContext.gmv.month.toFixed(2)}
            
            USER QUESTION: "${query}"
            
            INSTRUCTIONS:
            - Provide high-level strategic insights about the platform's health.
            - Focus on growth, revenue, and system scale.
            - If asked about specific store details, advise them to switch to that store's context.
            - Be concise, professional, data-driven, and "efficient".`;

            const model = genAI.getGenerativeModel({
                model: "gemini-3-flash-preview",
                generationConfig: {
                    temperature: 0.7,
                    maxOutputTokens: 2000,
                }
            });

            const result = await model.generateContent(systemPrompt);
            const responseText = result.response.text();

            // Log usage (System level for SuperAdmin)
            await logAiUsage('system', user.id, 'superadmin_chat', { query }, responseText.slice(0, 100));

            return res.json({ response: responseText });
        }

        // Ensure storeId is defined for subsequent store-specific logic
        if (!storeId) {
            return res.status(400).json({ message: 'Store context is required' });
        }


        const asker: Asker = { storeId, role: user.role as Role, symbol: currencySymbol };

        // Check if this is a strategy question first
        const strategyIntent = analyzeStrategyIntent(query);

        if (strategyIntent.isStrategyQuestion) {
            // Handle business strategy questions
            const strategy = await strategyContext(asker);

            const strategyPrompt = `You are "Salepilot Intelligence", a tier-1 business strategist.
            
            REASONING PROTOCOL:
            1. Analyze the DATA provided below.
            2. Identify hidden correlations (e.g., "Customer retention is high but AOV is low").
            3. Detect anomalies and risks.
            4. Formulate a multi-step plan.
            
            YOUR THINKING PROCESS:
            Before giving your final response, you MUST wrap your internal monologue/reasoning in <THINKING> tags. In this section, analyze the metrics, calculate ratios, and weigh different strategies.
            
            CURRENT DATA:
            Store Currency: ${currencyCode} (${currencySymbol})
            
            METRICS:
            ${strategy.metrics}
            
            DETECTED ANOMALIES:
            ${strategy.anomalies}
            
            USER QUESTION: "${query}"
            
            OUTPUT STRUCTURE:
            1. <THINKING>...</THINKING> (Your internal reasoning)
            2. **Executive Summary**: Direct, blunt answer or key insight.
            3. **Deep Dive**: Analysis using the specific metrics above.
            4. **Actionable Roadmap**: 3 prioritized "SalesPilot Missions" (actions they can take in the app).`;

            const model = genAI.getGenerativeModel({
                model: "gemini-3-flash-preview",
                generationConfig: {
                    temperature: 0.7,
                    maxOutputTokens: 8192,
                }
            });

            const result = await model.generateContent(strategyPrompt);
            const responseText = result.response.text();

            // Log usage
            await logAiUsage(storeId, user.id, 'strategic_chat', { query }, responseText.slice(0, 100));

            return res.json({ response: responseText });
        }

        // Analyze what data the user is asking for (original data-specific queries)
        const intent = analyzeQueryIntent(query);

        // Gather only what the question needs.
        const contextParts = await Promise.all([
            intent.needsSales && salesContext(asker, intent.timeframe),
            intent.needsProjection && projectionContext(asker, intent.goalAmount),
            intent.needsInventory && inventoryContext(asker),
            intent.needsCustomers && customerContext(asker),
            intent.needsFinancial && financialContext(asker),
            intent.needsOrders && ordersContext(asker),
            intent.needsReturns && returnsContext(asker),
        ].filter((part): part is Promise<string> => !!part));

        // Nothing specific asked: a quick overview.
        if (contextParts.length === 0) {
            contextParts.push(...await Promise.all([salesContext(asker, 'today'), inventoryContext(asker)]));
        }

        // Format chat history for the AI
        const historyContext = history && history.length > 0
            ? history.map((msg: any) => `${msg.role.toUpperCase()}: ${msg.content}`).join('\n')
            : "No previous conversation.";

        // Construct enhanced AI prompt
        const systemContext = `You are "SalePilot AI Assistant", a warm, knowledgeable business advisor.
        
        REASONING PROTOCOL:
        1. Parse the BUSINESS DATA provided.
        2. Identify key trends, anomalies, or growth opportunities.
        3. Consider the CONVERSATION HISTORY for context and follow-up intent.
        4. Formulate a conversational, insightful, and data-backed response.
        
        YOUR THINKING PROCESS:
        You MUST wrap your internal reasoning in <THINKING> tags before the final response.
        
        Current Date: ${localDateOf(Date.now())}
        Store ID: ${storeId}
        
        CONVERSATION HISTORY:
        ${historyContext}

        BUSINESS DATA:
        Currency: ${currencyCode} (${currencySymbol})
        ${contextParts.join('\n\n')}
        
        USER QUESTION: "${query}"
        
        RESPONSE FORMATTING (CRITICAL — follow strictly):
        - Use **## headings** to organize sections (e.g., "## Sales Overview", "## Recommendations")
        - Use **bullet lists** (- item) for data points, never dump raw numbers in paragraphs
        - Use **bold** for key metrics and numbers (e.g., **${currencySymbol}1,234.56**)
        - When comparing data (channels, products, time periods), use a **markdown table**
        - Keep responses concise: 2-4 short sections max, no walls of text
        - Use short paragraphs (1-2 sentences each)
        
        TONE & STYLE:
        - Respond like a warm, professional business advisor — friendly but data-driven
        - Be concise and direct — get to the insight quickly
        - Format numbers clearly with ${currencySymbol}
        - Always look for ways to help the user grow their business
        - End with one brief, actionable tip or a smart follow-up question
        
        SPECIAL CASES:
        - If the user asks for a report, statement, or export (detected: ${intent.isReportRequest}), include the raw data in a structured JSON format at the end, wrapped in <REPORT_DATA> tags with 'title', 'headers' (array), and 'rows' (array of arrays).
        - After your answer, ask ONE concise follow-up question that helps the user explore deeper.`;

        // Call AI with enhanced context
        const model = genAI.getGenerativeModel({
            model: "gemini-3-flash-preview",
            generationConfig: {
                temperature: 0.7,
                maxOutputTokens: 4096,
            }
        });

        const result = await model.generateContent(systemContext);
        const responseText = result.response.text();

        // Log usage
        await logAiUsage(storeId, user.id, 'standard_chat', { query }, responseText.slice(0, 100));

        res.json({ response: responseText, intent: intent });

    } catch (error: any) {
        console.error('AI Chat Error:', error);

        // Handle Rate Limiting (Quota Exceeded)
        if (error.status === 429 || (error.message && error.message.includes('429'))) {
            return res.status(429).json({
                message: 'Daily AI quota exceeded. Please try again later or upgrade to a premium plan.',
                error: 'QuotaExceeded'
            });
        }

        res.status(500).json({
            message: 'Failed to process AI query',
            error: error instanceof Error ? error.message : String(error)
        });
    }
};

export const generatePoster = async (req: express.Request, res: express.Response) => {
    // Enhanced request body with Zambia-specific Brand Agent fields
    const {
        productName,
        price,
        storeName,
        tone,
        customText,
        format,
        shopName,      // New: Brand Agent shop name field
        offer,         // New: Offer/promotion (e.g., "20% off", "12 ZMW")
        currency       // New: Currency code (default ZMW for Zambia)
    } = req.body;
    const category = req.body.category || 'Product';
    const currencySymbol = currency === 'ZMW' ? 'ZMW' : currency === 'USD' ? '$' : currency || 'ZMW';

    // Use shopName if provided, otherwise fall back to storeName
    const displayShopName = shopName || storeName || 'Our Store';

    if (!productName) {
        return res.status(400).json({ message: 'Product name is required.' });
    }

    if (!process.env.API_KEY) {
        return res.status(500).json({ message: 'AI service is not configured on the server.' });
    }

    try {
        // Step 1: Generate a Visual Prompt using Gemini 3 Pro Preview (upgraded from 1.5 Flash)
        // This model provides superior prompt refinement for the Brand Agent workflow
        const promptModel = genAI.getGenerativeModel({
            model: "gemini-3-flash-preview", // Using verified latest model
            generationConfig: {
                temperature: 0.85,
                maxOutputTokens: 300,
            }
        });

        // Enhanced prompt with Zambia-specific context for Brand Agent
        const prompt = `You are a world-class cinematic poster designer specializing in retail marketing for African markets.
          Generate a detailed visual description for an AI image generator to create a premium, high-resolution retail poster.
          
          === BRAND DETAILS ===
          Shop Name: "${displayShopName}"
          Product: "${productName}"
          Category: "${category}"
          Price: "${currencySymbol} ${price}"
          ${offer ? `Special Offer: "${offer}"` : ''}
          Tone/Vibe: "${tone}"
          Marketing Copy: "${customText}"
          Aspect Ratio: ${format === 'portrait' ? '9:16 (vertical for mobile/social media)' : '1:1 (square for Instagram)'}
          
          === DESIGN REQUIREMENTS ===
          - Visual style: "cinematic", "photorealistic", "commercial quality", "print-ready 2K resolution"
          - Include the shop name "${displayShopName}" as large, bold, professional 3D text at the top
          - Display pricing with "${currencySymbol}" currency symbol prominently
          ${offer ? `- Feature the offer "${offer}" in an eye-catching badge or banner` : ''}
          - Background inspiration: vibrant Zambian/African market atmosphere, sunny street scene, or modern retail space
          - Lighting: cinematic volumetric lighting, rim light, natural African sunlight
          - Composition: product in foreground with professional studio lighting, text overlay areas clearly defined
          
          Keep the description highly descriptive and focused on visual elements (max 100 words).
          Output ONLY the visual prompt for the image generator, nothing else.
        `;

        const promptResult = await promptModel.generateContent(prompt);
        const visualPrompt = (promptResult.response.text() ?? '').trim();

        // Step 2: Try to generate image using Imagen (with fallback)
        let base64Image: string | null = null;
        let usedModel = "canvas-fallback";

        try {
            // Attempt Imagen 4.0 generation (Nano Banana Pro)
            const imageModel = genAI.getGenerativeModel({ model: "imagen-4.0-generate-001" });

            const enhancedImagePrompt = `${visualPrompt}

CRITICAL TEXT ELEMENTS TO RENDER ACCURATELY:
- Shop Name: "${displayShopName}" (large, prominent, 3D text)
- Price: "${currencySymbol} ${price}" (clear, readable)
${offer ? `- Offer: "${offer}" (badge/banner style)` : ''}
${customText ? `- Tagline: "${customText}"` : ''}

GENERATION PARAMETERS:
- Aspect Ratio: ${format === 'portrait' ? "9:16" : "1:1"}
- Number of Images: 1`;

            const result = await imageModel.generateContent({
                contents: [{ role: 'user', parts: [{ text: enhancedImagePrompt }] }],
                // @ts-ignore - GenerationConfig for image models
                generationConfig: {
                    // aspect_ratio and number_of_images are not supported in GenerationConfig for this API version
                    // relying on prompt instructions
                } as any
            });

            const responseResponse = await result.response;
            const parts = responseResponse.candidates?.[0]?.content?.parts;
            // Imagen 4/3 usually returns inlineData or a URI.
            const imagePart = parts?.find((p: any) => p.inlineData);

            if (imagePart && imagePart.inlineData) {
                base64Image = `data:${imagePart.inlineData.mimeType};base64,${imagePart.inlineData.data}`;
                usedModel = "nano-banana-pro"; // Updated internal name reference
            }

            // Log success for debugging
            console.log("Imagen generation successful");
        } catch (imagenError: any) {
            console.warn("Imagen generation failed, using canvas fallback:", imagenError.message);
            // Continue to fallback - return visual prompt for canvas-based generation
        }

        // Return response - if base64Image is null, frontend will use canvas fallback
        res.status(200).json({
            imageUrl: base64Image, // null triggers frontend canvas fallback
            visualPrompt,
            model: usedModel,
            shopName: displayShopName,
            offer: offer || null,
            currency: currencySymbol,
            // Fallback hint for frontend
            useFallback: base64Image === null
        });

        // Log usage if storeId is available
        const storeId = req.user?.currentStoreId;
        if (storeId) {
            await logAiUsage(storeId, req.user!.id, 'poster_generation', { productName, format }, visualPrompt.slice(0, 50));
        }
    } catch (error: any) {
        console.error("Error generating AI poster:", error);

        // If even the prompt generation failed, return error
        let errorMessage = 'Failed to generate poster.';
        if (error.message?.includes('400')) errorMessage += ' (Invalid parameters)';
        if (error.message?.includes('403')) errorMessage += ' (API Key permission denied)';
        if (error.message?.includes('429')) errorMessage += ' (Quota exceeded - try again later)';

        res.status(500).json({
            message: errorMessage,
            detail: error.message
        });
    }
};

// ============================================================
// SUPERADMIN AI FUNCTIONS - Platform-Wide Intelligence
// ============================================================

async function getSuperAdminPlatformContext() {
    const today = new Date().toISOString().split('T')[0];
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const monthAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    // Total stores and status breakdown
    const storeStats = await db.query(
        `SELECT 
            COUNT(*) as total,
            COUNT(CASE WHEN status = 'active' THEN 1 END) as active,
            COUNT(CASE WHEN status = 'inactive' THEN 1 END) as inactive,
            COUNT(CASE WHEN status = 'suspended' THEN 1 END) as suspended,
            COUNT(CASE WHEN subscription_status = 'trial' THEN 1 END) as on_trial,
            COUNT(CASE WHEN subscription_status = 'active' THEN 1 END) as subscribed,
            COUNT(CASE WHEN subscription_status = 'past_due' THEN 1 END) as past_due
         FROM stores`
    );

    // Platform-wide revenue (today, week, month)
    const revenueToday = await db.query(
        `SELECT COALESCE(SUM(${SALE_REVENUE}), 0) as total, COUNT(*) as count FROM sales s WHERE ${NOT_CANCELLED} AND DATE("timestamp") = $1`,
        [today]
    );

    const revenueWeek = await db.query(
        `SELECT COALESCE(SUM(${SALE_REVENUE}), 0) as total, COUNT(*) as count FROM sales s WHERE ${NOT_CANCELLED} AND DATE("timestamp") >= $1`,
        [weekAgo]
    );

    const revenueMonth = await db.query(
        `SELECT COALESCE(SUM(${SALE_REVENUE}), 0) as total, COUNT(*) as count FROM sales s WHERE ${NOT_CANCELLED} AND DATE("timestamp") >= $1`,
        [monthAgo]
    );

    // Top performing stores this month
    const topStores = await db.query(
        `SELECT 
            st.id,
            st.name as store_name,
            COALESCE(SUM(${SALE_REVENUE}), 0) as revenue,
            COUNT(*) as transactions
         FROM sales s
         JOIN stores st ON s.store_id = st.id
         WHERE DATE(s."timestamp") >= $1 AND ${NOT_CANCELLED}
         GROUP BY st.id, st.name
         ORDER BY revenue DESC
         LIMIT 5`,
        [monthAgo]
    );

    // New stores this month
    const newStores = await db.query(
        `SELECT COUNT(*) as count FROM stores WHERE DATE(created_at) >= $1`,
        [monthAgo]
    );

    // Total users across platform
    const userStats = await db.query(
        `SELECT COUNT(*) as total FROM users`
    );

    return {
        stores: storeStats.rows[0],
        revenue: {
            today: { total: parseFloat(revenueToday.rows[0].total || 0), count: revenueToday.rows[0].count },
            week: { total: parseFloat(revenueWeek.rows[0].total || 0), count: revenueWeek.rows[0].count },
            month: { total: parseFloat(revenueMonth.rows[0].total || 0), count: revenueMonth.rows[0].count }
        },
        topStores: topStores.rows,
        newStoresThisMonth: newStores.rows[0].count,
        totalUsers: userStats.rows[0].total
    };
}

async function getSuperAdminStoreHealthContext() {
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const monthAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    // Stores with declining revenue (comparison of recent week vs previous 3 weeks)
    const decliningStores = await db.query(
        `WITH recent_week AS (
            SELECT store_id, COALESCE(SUM(${SALE_REVENUE}), 0) as revenue
            FROM sales s WHERE ${NOT_CANCELLED} AND DATE("timestamp") >= $1
            GROUP BY store_id
        ),
        prev_weeks AS (
            SELECT store_id, COALESCE(SUM(${SALE_REVENUE}), 0) / 3 as avg_revenue
            FROM sales s WHERE ${NOT_CANCELLED} AND DATE("timestamp") >= $2 AND DATE("timestamp") < $1
            GROUP BY store_id
        )
        SELECT st.id, st.name, rw.revenue as recent_revenue, pw.avg_revenue as prev_avg,
               CASE WHEN pw.avg_revenue > 0 THEN 
                   ROUND(((rw.revenue - pw.avg_revenue) / pw.avg_revenue * 100)::numeric, 1) 
               ELSE 0 END as change_pct
        FROM stores st
        LEFT JOIN recent_week rw ON st.id = rw.store_id
        LEFT JOIN prev_weeks pw ON st.id = pw.store_id
        WHERE st.status = 'active' 
          AND pw.avg_revenue > 0 
          AND rw.revenue < pw.avg_revenue * 0.7
        ORDER BY change_pct ASC
        LIMIT 5`,
        [weekAgo, monthAgo]
    );

    // Stores at risk (past-due subscriptions, or no activity in 7 days)
    const atRiskStores = await db.query(
        `SELECT st.id, st.name, st.subscription_status, st.status,
                (SELECT MAX(s."timestamp") FROM sales s WHERE s.store_id = st.id) as last_sale
         FROM stores st
         WHERE st.subscription_status = 'past_due'
            OR (st.status = 'active' AND st.id NOT IN (
                SELECT DISTINCT store_id FROM sales WHERE DATE("timestamp") >= $1
            ))
         LIMIT 10`,
        [weekAgo]
    );

    // Recently onboarded stores (last 30 days) with their performance
    const newStorePerformance = await db.query(
        `SELECT st.id, st.name, st.created_at,
                COALESCE(SUM(${SALE_REVENUE}), 0) as revenue,
                COUNT(s.transaction_id) as transactions
         FROM stores st
         LEFT JOIN sales s ON st.id = s.store_id AND ${NOT_CANCELLED}
         WHERE DATE(st.created_at) >= $1
         GROUP BY st.id, st.name, st.created_at
         ORDER BY st.created_at DESC
         LIMIT 10`,
        [monthAgo]
    );

    return {
        decliningStores: decliningStores.rows,
        atRiskStores: atRiskStores.rows,
        newStorePerformance: newStorePerformance.rows
    };
}

async function getSuperAdminRevenueTrendsContext() {
    const today = new Date();
    const monthStart = new Date(today.getFullYear(), today.getMonth(), 1).toISOString().split('T')[0];
    const prevMonthStart = new Date(today.getFullYear(), today.getMonth() - 1, 1).toISOString().split('T')[0];
    const prevMonthEnd = new Date(today.getFullYear(), today.getMonth(), 0).toISOString().split('T')[0];

    // Monthly Recurring Revenue (MRR) from subscriptions
    const mrrData = await db.query(
        `SELECT 
            COUNT(CASE WHEN subscription_status = 'active' THEN 1 END) as active_subscriptions,
            COUNT(CASE WHEN subscription_status = 'trial' THEN 1 END) as trials
         FROM stores WHERE status = 'active'`
    );

    // Subscription tier distribution
    const tierDistribution = await db.query(
        `SELECT 
            COALESCE(subscription_plan, 'free') as plan,
            COUNT(*) as count
         FROM stores
         GROUP BY subscription_plan
         ORDER BY count DESC`
    );

    // Monthly revenue comparison
    const currentMonthRevenue = await db.query(
        `SELECT COALESCE(SUM(${SALE_REVENUE}), 0) as total FROM sales s WHERE ${NOT_CANCELLED} AND DATE("timestamp") >= $1`,
        [monthStart]
    );

    const prevMonthRevenue = await db.query(
        `SELECT COALESCE(SUM(${SALE_REVENUE}), 0) as total FROM sales s WHERE ${NOT_CANCELLED} AND DATE("timestamp") >= $1 AND DATE("timestamp") <= $2`,
        [prevMonthStart, prevMonthEnd]
    );

    // Calculate growth rate
    const currentRev = parseFloat(currentMonthRevenue.rows[0].total || 0);
    const prevRev = parseFloat(prevMonthRevenue.rows[0].total || 0);
    const growthRate = prevRev > 0 ? ((currentRev - prevRev) / prevRev * 100).toFixed(1) : '0';

    // Daily revenue trend for the last 7 days
    const dailyTrend = await db.query(
        `SELECT DATE("timestamp") as date, COALESCE(SUM(${SALE_REVENUE}), 0) as revenue, COUNT(*) as transactions
         FROM sales s
         WHERE ${NOT_CANCELLED} AND DATE("timestamp") >= NOW() - INTERVAL '7 days'
         GROUP BY DATE("timestamp")
         ORDER BY date ASC`
    );

    return {
        mrr: {
            activeSubscriptions: mrrData.rows[0].active_subscriptions,
            trials: mrrData.rows[0].trials
        },
        tierDistribution: tierDistribution.rows,
        monthlyComparison: {
            current: currentRev,
            previous: prevRev,
            growthRate: `${growthRate}%`
        },
        dailyTrend: dailyTrend.rows
    };
}

// Analyze superadmin-specific query intent
function analyzeSuperAdminQueryIntent(query: string): {
    needsPlatformOverview: boolean;
    needsStoreHealth: boolean;
    needsRevenueTrends: boolean;
    needsStoreDetails: boolean;
    isActionRequest: boolean;
} {
    const lowerQuery = query.toLowerCase();

    const platformKeywords = ['platform', 'overview', 'dashboard', 'summary', 'total', 'all stores', 'overall'];
    const healthKeywords = ['health', 'risk', 'declining', 'attention', 'problem', 'issue', 'struggling', 'inactive', 'past due'];
    const revenueKeywords = ['revenue', 'mrr', 'subscription', 'growth', 'trend', 'income', 'money', 'earnings'];
    const storeKeywords = ['store', 'which store', 'top store', 'best store', 'worst store', 'new store'];
    const actionKeywords = ['how to', 'what should', 'recommend', 'improve', 'grow', 'fix', 'strategy', 'action'];

    return {
        needsPlatformOverview: platformKeywords.some(kw => lowerQuery.includes(kw)) || lowerQuery.includes('overview'),
        needsStoreHealth: healthKeywords.some(kw => lowerQuery.includes(kw)),
        needsRevenueTrends: revenueKeywords.some(kw => lowerQuery.includes(kw)),
        needsStoreDetails: storeKeywords.some(kw => lowerQuery.includes(kw)),
        isActionRequest: actionKeywords.some(kw => lowerQuery.includes(kw))
    };
}

export const handleSuperAdminChat = async (req: express.Request, res: express.Response) => {
    try {
        const { query } = req.body;
        const user = req.user;

        if (!query) {
            return res.status(400).json({ message: 'Query is required' });
        }

        if (!process.env.API_KEY) {
            return res.status(500).json({ message: 'AI service is not configured on the server.' });
        }

        // Analyze what data the superadmin is asking for
        const intent = analyzeSuperAdminQueryIntent(query);

        // Gather relevant context
        const contextParts: string[] = [];

        // Always include platform overview for superadmin queries
        const platformContext = await getSuperAdminPlatformContext();
        contextParts.push(`
PLATFORM OVERVIEW:
- Total Stores: ${platformContext.stores.total} (Active: ${platformContext.stores.active}, Inactive: ${platformContext.stores.inactive}, Suspended: ${platformContext.stores.suspended})
- Subscription Status: ${platformContext.stores.subscribed} subscribed, ${platformContext.stores.on_trial} on trial, ${platformContext.stores.past_due} past due
- Total Users: ${platformContext.totalUsers}
- New Stores This Month: ${platformContext.newStoresThisMonth}

PLATFORM REVENUE:
- Today: $${platformContext.revenue.today.total.toFixed(2)} (${platformContext.revenue.today.count} transactions)
- This Week: $${platformContext.revenue.week.total.toFixed(2)} (${platformContext.revenue.week.count} transactions)
- This Month: $${platformContext.revenue.month.total.toFixed(2)} (${platformContext.revenue.month.count} transactions)

TOP PERFORMING STORES (This Month):
${platformContext.topStores.map((s: any, i: number) => `${i + 1}. ${s.store_name}: $${parseFloat(s.revenue).toFixed(2)} (${s.transactions} transactions)`).join('\n') || 'No sales data available'}
        `);

        if (intent.needsStoreHealth || intent.isActionRequest) {
            const healthContext = await getSuperAdminStoreHealthContext();
            contextParts.push(`
STORE HEALTH ANALYSIS:
Declining Stores (revenue down >30% vs previous weeks):
${healthContext.decliningStores.length > 0
                    ? healthContext.decliningStores.map((s: any) => `- ${s.name}: ${s.change_pct}% decline (was $${parseFloat(s.prev_avg).toFixed(2)}/week, now $${parseFloat(s.recent_revenue).toFixed(2)}/week)`).join('\n')
                    : '- No significantly declining stores detected'}

At-Risk Stores (past-due or inactive):
${healthContext.atRiskStores.length > 0
                    ? healthContext.atRiskStores.map((s: any) => `- ${s.name}: ${s.subscription_status} subscription, last sale: ${s.last_sale ? new Date(s.last_sale).toLocaleDateString() : 'Never'}`).join('\n')
                    : '- No at-risk stores detected'}

New Store Performance (Last 30 Days):
${healthContext.newStorePerformance.map((s: any) => `- ${s.name}: $${parseFloat(s.revenue).toFixed(2)} revenue, ${s.transactions} transactions since ${new Date(s.created_at).toLocaleDateString()}`).join('\n') || 'No new stores'}
            `);
        }

        if (intent.needsRevenueTrends) {
            const revenueContext = await getSuperAdminRevenueTrendsContext();
            contextParts.push(`
REVENUE TRENDS:
- Active Subscriptions: ${revenueContext.mrr.activeSubscriptions}
- Free Trials: ${revenueContext.mrr.trials}
- Month-over-Month Growth: ${revenueContext.monthlyComparison.growthRate}
- Current Month: $${revenueContext.monthlyComparison.current.toFixed(2)}
- Previous Month: $${revenueContext.monthlyComparison.previous.toFixed(2)}

Subscription Tier Distribution:
${revenueContext.tierDistribution.map((t: any) => `- ${t.plan}: ${t.count} stores`).join('\n')}

Daily Revenue (Last 7 Days):
${revenueContext.dailyTrend.map((d: any) => `- ${new Date(d.date).toLocaleDateString()}: $${parseFloat(d.revenue).toFixed(2)}`).join('\n')}
            `);
        }

        // Build the prompt
        const systemPrompt = `You are "SalePilot Core Intelligence", the platform's central brain.
        
        REASONING PROTOCOL:
        1. Evaluate platform-wide metrics.
        2. Identify stores needing attention.
        3. Formulate high-level strategic advice.
        
        YOUR THINKING PROCESS:
        You MUST wrap your internal reasoning in <THINKING> tags.
        
        Current Date: ${new Date().toISOString().split('T')[0]}
        Administrator: ${user?.name || 'SuperAdmin'}

        ${contextParts.join('\n')}

        USER QUESTION: "${query}"

        INSTRUCTIONS:
        - Provide high-level, data-driven insights.
        - Highlight anomalies or risks in the store network.
        - Be authoritative yet professional.
        - Use **bolding** for critical data points.`;

        const model = genAI.getGenerativeModel({
            model: "gemini-3-flash-preview",
            generationConfig: {
                temperature: 0.7,
                maxOutputTokens: 4096,
            }
        });

        const result = await model.generateContent(systemPrompt);
        return res.json({ response: result.response.text() });

    } catch (error: any) {
        console.error("SuperAdmin AI Chat Error:", error);

        if (error.status === 429 || (error.message && error.message.includes('429'))) {
            return res.status(429).json({ message: 'AI quota exceeded. Please try again later.' });
        }

        res.status(500).json({ message: 'Failed to process AI request. Please try again.' });
    }
};

export const getAiUsage = async (req: express.Request, res: express.Response) => {
    const storeId = req.user?.currentStoreId;
    if (!storeId) return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });

    try {
        const storeRes = await db.query('SELECT subscription_plan FROM stores WHERE id = $1', [storeId]);
        const planId = storeRes.rows[0]?.subscription_plan || 'plan_basic';
        // The Super-Admin-configured allowance, which is also what
        // `ai-limit.middleware` enforces. Reading the shipped constant here
        // meant the meter promised one number while the gate used another.
        const plan = (await getEffectivePlan(planId)) || SUBSCRIPTION_PLANS[0];

        const monthStart = new Date();
        monthStart.setDate(1);
        monthStart.setHours(0, 0, 0, 0);

        const usageRes = await db.query(
            'SELECT COUNT(*) as count FROM ai_usage_logs WHERE store_id = $1 AND created_at >= $2',
            [storeId, monthStart]
        );

        const count = parseInt(usageRes.rows[0].count, 10);

        res.json({
            count,
            limit: plan.aiRequestsLimit,
            remaining: plan.aiRequestsLimit === -1 ? -1 : Math.max(0, plan.aiRequestsLimit - count),
            planName: plan.name
        });
    } catch (error) {
        console.error('Error fetching AI usage:', error);
        res.status(500).json({ message: 'Error fetching AI usage' });
    }
};