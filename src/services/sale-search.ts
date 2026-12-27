/**
 * What typing in the Sales History search box finds. One rule, for GET /sales
 * and GET /sales/activity alike.
 *
 * Each returns a query giving the ids that match, for `id IN (…)`. They start
 * from the few products and customers with that name and go to their sales.
 * Asking every sale in turn whether it holds such a product took seconds on a
 * shop with 20,000 of them. Keep them as `IN (… UNION ALL …)`: an OR of
 * separate lookups makes Postgres go back to checking sale by sale.
 *
 * Both expect the store id at $1, and `term` to be the placeholder of the
 * search text already wrapped in %.
 */

/** Sales by receipt number, or by customer: the linked record or the name kept on the sale. */
const salesByReceiptOrCustomer = (term: string) => `
    SELECT transaction_id FROM sales
     WHERE store_id = $1 AND (transaction_id ILIKE ${term} OR customer_details->>'name' ILIKE ${term})
    UNION ALL
    SELECT transaction_id FROM sales
     WHERE store_id = $1 AND customer_id IN (SELECT id FROM customers WHERE store_id = $1 AND name ILIKE ${term})`;

/** Ids of the sales that match, the products sold included. */
export const matchingSales = (term: string) => `${salesByReceiptOrCustomer(term)}
    UNION ALL
    SELECT sale_id FROM sale_items
     WHERE store_id = $1 AND product_id IN (
        SELECT id FROM products
         WHERE store_id = $1 AND (name ILIKE ${term} OR sku ILIKE ${term} OR barcode ILIKE ${term}))`;

/** Ids of the refunds that match: by their own number, the sale's number or customer, or an item given back. */
export const matchingRefunds = (term: string) => `
    SELECT id FROM returns WHERE store_id = $1 AND id ILIKE ${term}
    UNION ALL
    SELECT id FROM returns WHERE store_id = $1 AND original_sale_id IN (${salesByReceiptOrCustomer(term)})
    UNION ALL
    SELECT return_id FROM return_items WHERE store_id = $1 AND product_name ILIKE ${term}`;
