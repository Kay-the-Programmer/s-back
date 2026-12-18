/** "K1,234.50" / "1,234.50 $" from store_settings.currency ({symbol, position}). */
export const moneyFormatter = (currency: unknown) => {
    const c = (currency && typeof currency === 'object' ? currency : {}) as { symbol?: string; position?: string };
    const symbol = c.symbol ?? '';
    return (v: number) => {
        const body = (Math.round((Number(v) || 0) * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        return c.position === 'after' ? `${body} ${symbol}`.trim() : `${symbol}${body}`;
    };
};
