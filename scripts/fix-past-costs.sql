-- Fix past sales of ONE product that were recorded at a mistyped cost.
-- 1. Correct the product's cost price in the app FIRST.
-- 2. Fill in the three values below, then paste everything into psql.
-- 3. Look at the result, then type COMMIT; to keep it or ROLLBACK; to undo it.
-- Closed periods are left alone. What customers paid is never changed.
BEGIN;
DO $fix$
DECLARE
    v_store   text    := 'PUT_STORE_ID';
    v_product text    := 'PUT_PRODUCT_ID';
    v_wrong   numeric := 0;               -- the WRONG cost, e.g. 200
    -- Where the wrong value entered the books. Opening stock: 'owner_equity'.
    -- Added with "Receiving Stock": 'gr_ir'. Purchase order: 'stock_revaluation'.
    v_source  text    := 'owner_equity';
    v_new numeric; v_name text; v_lock date; v_cogs text; v_contra text; v_reval text; n int;
BEGIN
    SELECT p.cost_price, p.name, c.cogs_account_id INTO v_new, v_name, v_cogs
      FROM products p LEFT JOIN categories c ON c.id = p.category_id AND c.store_id = p.store_id
     WHERE p.id = v_product AND p.store_id = v_store FOR UPDATE OF p;
    IF v_name IS NULL THEN RAISE EXCEPTION 'Product not found in that store'; END IF;
    IF v_new IS NULL OR v_new <= 0 OR v_wrong <= v_new THEN
        RAISE EXCEPTION 'Cost in the app is %, wrong cost given is %. Correct the cost in the app first.', v_new, v_wrong;
    END IF;
    SELECT books_locked_until::date INTO v_lock FROM store_settings WHERE store_id = v_store;
    SELECT id INTO v_contra FROM accounts WHERE store_id = v_store AND sub_type = v_source LIMIT 1;
    SELECT id INTO v_reval FROM accounts WHERE store_id = v_store AND sub_type = 'stock_revaluation' LIMIT 1;
    IF v_cogs IS NULL OR NOT EXISTS (SELECT 1 FROM accounts WHERE id = v_cogs AND store_id = v_store) THEN
        SELECT id INTO v_cogs FROM accounts WHERE store_id = v_store AND sub_type = 'cogs' LIMIT 1;
    END IF;
    IF v_cogs IS NULL OR v_contra IS NULL THEN RAISE EXCEPTION 'Accounts not found for this store'; END IF;

    CREATE TEMP TABLE _lines ON COMMIT DROP AS
        SELECT si.id, si.sale_id, si.quantity, s.timestamp AS ts
          FROM sale_items si JOIN sales s ON s.transaction_id = si.sale_id AND s.store_id = si.store_id
         WHERE si.store_id = v_store AND si.product_id = v_product AND si.cost_at_sale = v_wrong
           AND s.fulfillment_status IS DISTINCT FROM 'cancelled'
           AND (v_lock IS NULL OR (s.timestamp AT TIME ZONE 'UTC')::date > v_lock);

    CREATE TEMP TABLE _post ON COMMIT DROP AS
        SELECT 'je_' || substr(md5(random()::text || clock_timestamp()::text || x.k), 1, 24) AS id, x.*
          FROM (
            -- each sale: too much cost was charged
            SELECT 's' || id AS k, ts, 'Past sales cost fixed: ' || v_name AS descr, v_contra AS dr, v_cogs AS cr,
                   ROUND((v_wrong - v_new) * quantity, 2) AS amt, NULL::text AS line_key FROM _lines
            UNION ALL
            -- each return to the shelf: too much cost was given back
            SELECT 'r' || ri.ctid::text, r.timestamp, 'Past sales cost fixed: ' || v_name, v_cogs, v_contra,
                   ROUND((v_wrong - v_new) * ri.quantity, 2), NULL
              FROM return_items ri JOIN returns r ON r.id = ri.return_id AND r.store_id = ri.store_id
             WHERE ri.store_id = v_store AND ri.product_id = v_product AND ri.add_to_stock
               AND r.original_sale_id IN (SELECT sale_id FROM _lines)
            UNION ALL
            -- the write-down made when the cost was corrected in the app
            SELECT 'v' || je.id, je.date, 'Stock value correction moved: ' || v_name, CASE l.type WHEN 'debit' THEN v_contra ELSE v_reval END, CASE l.type WHEN 'debit' THEN v_reval ELSE v_contra END, l.amount, 'recost:' || je.id
              FROM journal_entries je JOIN journal_entry_lines l ON l.journal_entry_id = je.id AND l.store_id = je.store_id
             WHERE je.store_id = v_store AND l.account_id = v_reval AND v_contra <> v_reval
               AND (je.source_id = v_product OR (je.source_id IS NULL
                    AND (SELECT COUNT(*) FROM products WHERE store_id = v_store AND name = v_name) = 1))
               AND starts_with(je.description, 'Cost price corrected: ' || v_name || ' (')
               AND (starts_with(je.description, 'Cost price corrected: ' || v_name || ' (' || ROUND(v_wrong, 2)::text || ' -> ')
                    OR right(je.description, length(' -> ' || ROUND(v_wrong, 2)::text || ')')) = ' -> ' || ROUND(v_wrong, 2)::text || ')')
               AND (v_lock IS NULL OR (je.date AT TIME ZONE 'UTC')::date > v_lock)
               AND NOT EXISTS (SELECT 1 FROM journal_entries d WHERE d.store_id = v_store AND d.source_line_id = 'recost:' || je.id)
          ) x WHERE x.amt >= 0.01;

    INSERT INTO journal_entries (id, date, description, source_type, source_id, store_id, source_line_id)
        SELECT id, ts, descr, 'manual', v_product, v_store, line_key FROM _post;
    INSERT INTO journal_entry_lines (journal_entry_id, account_id, type, amount, account_name, store_id)
        SELECT p.id, a.id, t.side, p.amt, a.name, v_store
          FROM _post p CROSS JOIN LATERAL (VALUES (p.dr, 'debit'), (p.cr, 'credit')) t(acc, side)
          JOIN accounts a ON a.id = t.acc;
    UPDATE accounts a SET balance = a.balance + d.net * (CASE WHEN a.is_debit_normal THEN 1 ELSE -1 END)
      FROM (SELECT acc, SUM(v) AS net FROM (SELECT dr AS acc, amt AS v FROM _post UNION ALL SELECT cr, -amt FROM _post) q GROUP BY acc) d
     WHERE a.id = d.acc AND a.store_id = v_store;
    UPDATE sale_items SET cost_at_sale = v_new WHERE id IN (SELECT id FROM _lines);
    GET DIAGNOSTICS n = ROW_COUNT;
    RAISE NOTICE '%: % past sale lines moved from % to %. Type COMMIT; to keep or ROLLBACK; to undo.', v_name, n, v_wrong, v_new;
END $fix$;
