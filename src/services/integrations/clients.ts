/**
 * The apps that may ask a user to connect their SalePilot account.
 *
 * Listed here rather than registered over the API: every one is a public
 * client (a page in a browser, which cannot keep a secret), so what proves who
 * is asking is the exact address the answer is sent back to.
 */

export const SCOPES = {
    'stores:read': 'See the names of the shops you can manage',
    'products:read': 'See the products in those shops, with prices and stock',
    'products:write': 'Add products, and change the ones you choose to update',
} as const;

export type Scope = keyof typeof SCOPES;

export interface IntegrationClient {
    id: string;
    name: string;
    scopes: Scope[];
    /** Comma-separated origins, e.g. https://import.salepilot.space */
    originsEnv: string;
}

const CLIENTS: IntegrationClient[] = [
    {
        id: 'stock-importer',
        name: 'SalePilot Stock Importer',
        scopes: ['stores:read', 'products:read', 'products:write'],
        originsEnv: 'STOCK_IMPORTER_ORIGINS',
    },
];

const devAllowed = () => process.env.NODE_ENV !== 'production' || process.env.CORS_ALLOW_DEV_ORIGINS === 'true';
const LOCAL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

const originsOf = (client: IntegrationClient): string[] =>
    (process.env[client.originsEnv] || '')
        .split(',')
        .map(o => o.trim().replace(/\/+$/, '').toLowerCase())
        // Anything but https would send the code across the network in the open.
        .filter(o => o.startsWith('https://'));

export const findClient = (id: unknown): IntegrationClient | undefined =>
    CLIENTS.find(c => c.id === id);

const originAllowed = (client: IntegrationClient, origin: string): boolean =>
    originsOf(client).includes(origin.toLowerCase()) || (devAllowed() && LOCAL.test(origin));

/** May a page on this origin call /api/v1? */
export const isIntegrationOrigin = (origin: string): boolean =>
    CLIENTS.some(c => originAllowed(c, origin));

/** The answer only ever goes to the root of an allowed origin: exact, no wildcards. */
export const redirectAllowed = (client: IntegrationClient, redirectUri: unknown): redirectUri is string => {
    if (typeof redirectUri !== 'string') return false;
    try {
        const url = new URL(redirectUri);
        return redirectUri === `${url.origin}/` && originAllowed(client, url.origin);
    } catch {
        return false;
    }
};
