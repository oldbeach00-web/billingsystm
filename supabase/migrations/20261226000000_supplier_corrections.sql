-- Audit batch 3: supplier corrections (audit report 18 Dec 2026: H5, H7, M13, M14; H6 is in the app)
--
-- 1. H5: cancelling a purchase invoice, or taking a product off it in an edit, puts the
--    product's cost price back: to the latest other purchase of it, or else to the cost it
--    had before this invoice. Only when this invoice set the current cost and no later
--    purchase has set it since.
-- 2. M13: the "Update product cost price" choice is kept on the invoice, and Edit and
--    Correct prices follow it.
-- 3. H7: a supplier payment on a cancelled bill can't be deleted or corrected, and a
--    payment can't be deleted or lowered below what the supplier has already given back on
--    that bill (that left the bill and the supplier balance disagreeing).
-- 4. M14: an advance (a payment on account) can be applied to a bill later, in full or in
--    part, with apply_supplier_advance.
--
-- Existing rows keep their values. Rollback: supabase/rollback/20261226_undo_supplier_corrections.sql

-- New columns -------------------------------------------------------------------------------
alter table public.supplier_bills add column if not exists update_cost_price boolean not null default true;
comment on column public.supplier_bills.update_cost_price is
  'Purchase invoices: whether this invoice sets the products'' cost price ("Update product cost price").';
alter table public.purchase_invoice_items add column if not exists cost_before numeric(12,2);
comment on column public.purchase_invoice_items.cost_before is
  'The product''s cost price just before this line was saved; used to put it back if the invoice is cancelled.';

-- Puts a product's cost back after a purchase invoice stops counting for it -----------------
create or replace function private.restore_cost_after_purchase(
  p_bill_id uuid, p_product_id uuid, p_bill_unit_cost numeric, p_cost_before numeric,
  p_source text, p_note text)
returns void
language plpgsql
set search_path = public
as $$
declare
  v_bill record;
  v_cost numeric;
  v_new numeric;
  v_other uuid;
  v_prev text := coalesce(current_setting('app.price_correction', true), '');
begin
  select id, bill_date, created_at, stock_updated, update_cost_price into v_bill
    from supplier_bills where id = p_bill_id;
  if not found or not v_bill.stock_updated or not v_bill.update_cost_price then
    return;
  end if;

  select cost_price into v_cost from products where id = p_product_id for update;
  -- Someone changed the cost after this invoice set it: leave their change alone
  if not found or v_cost is distinct from p_bill_unit_cost then
    return;
  end if;
  -- A later purchase sets the cost: leave it
  if exists (
    select 1 from purchase_invoice_items oi join supplier_bills ob on ob.id = oi.bill_id
     where oi.product_id = p_product_id and ob.id <> p_bill_id and ob.status <> 'cancelled'
       and ob.stock_updated and ob.update_cost_price
       and (ob.bill_date, ob.created_at) > (v_bill.bill_date, v_bill.created_at)
  ) then
    return;
  end if;

  -- The latest other purchase that sets the cost, else the cost before this invoice
  select ob.id into v_other
    from purchase_invoice_items oi join supplier_bills ob on ob.id = oi.bill_id
   where oi.product_id = p_product_id and ob.id <> p_bill_id and ob.status <> 'cancelled'
     and ob.stock_updated and ob.update_cost_price
   order by ob.bill_date desc, ob.created_at desc
   limit 1;
  if v_other is not null then
    select round(sum(taxable_amount) / nullif(sum(quantity), 0), 2) into v_new
      from purchase_invoice_items where bill_id = v_other and product_id = p_product_id;
  end if;
  v_new := coalesce(v_new, p_cost_before);

  if v_new is null or v_new < 0 or v_new = v_cost then
    return;
  end if;

  perform set_config('app.price_correction', 'on', true);  -- this function writes the log itself
  update products set cost_price = v_new where id = p_product_id;
  perform set_config('app.price_correction', v_prev, true);
  perform private.price_log_write('product', p_product_id, 'cost_price',
    (select name from products where id = p_product_id), v_cost, v_new,
    jsonb_build_object('source', p_source, 'bill_id', p_bill_id,
                       'from', case when v_other is not null then 'latest other purchase' else 'cost before this invoice' end,
                       'other_bill_id', v_other),
    p_note);
end;
$$;
revoke all on function private.restore_cost_after_purchase(uuid, uuid, numeric, numeric, text, text) from public, anon;
grant execute on function private.restore_cost_after_purchase(uuid, uuid, numeric, numeric, text, text) to authenticated;

-- In-place edits of four functions (exact text checks; the migration stops if any is not found).
-- Line ends are made plain (\n) first: the live copies of these functions were saved with Windows line ends.
do $sup$
declare
  f text;
  d text;
  d2 text;
  n int;
begin
  -- create_purchase_invoice: keep the cost choice on the bill, and each line's cost before
  f := 'public.create_purchase_invoice(uuid,text,date,date,text,text,boolean,boolean,jsonb,jsonb,text,numeric)';
  d := replace(pg_get_functiondef(f::regprocedure), chr(13), '');  -- live copies have Windows line ends
  d2 := regexp_replace(d,
    'overall_discount_type, overall_discount_value, overall_discount_amount\s*\)\s*values\s*\(',
    E'overall_discount_type, overall_discount_value, overall_discount_amount, update_cost_price\n  ) values (');
  d2 := regexp_replace(d2,
    '(v_otype, case when v_ovalue > 0 then v_ovalue else null end, v_overall_total)\s*\)\s*returning id into v_bill_id;',
    E'\\1,\n    coalesce(p_update_stock, true) and coalesce(p_update_cost_price, true)\n  )\n  returning id into v_bill_id;');
  d2 := regexp_replace(d2,
    'taxable_amount, tax_rate, tax_amount, total_amount\s*\)\s*select v_bill_id,',
    E'taxable_amount, tax_rate, tax_amount, total_amount, cost_before\n  )\n  select v_bill_id,');
  d2 := regexp_replace(d2,
    '\(l->>''total_amount''\)::numeric\s*from jsonb_array_elements\(v_lines\) l;',
    E'(l->>''total_amount'')::numeric,\n         (select pc.cost_price from products pc where pc.id = (l->>''product_id'')::uuid)\n    from jsonb_array_elements(v_lines) l;');
  n := (length(d2) - length(replace(d2, 'update_cost_price', ''))) / length('update_cost_price')
     - (length(d) - length(replace(d, 'update_cost_price', ''))) / length('update_cost_price');
  if n <> 2 or position('cost_before' in d2) = 0 or position('pc.cost_price' in d2) = 0 then
    raise exception 'create_purchase_invoice: expected text not found (%).', n;
  end if;
  execute d2;

  -- edit_purchase_invoice: follow the stored cost choice; new lines keep their cost before;
  -- products taken off the invoice get their cost back
  f := 'public.edit_purchase_invoice(uuid,text,date,date,text,text,jsonb,text,numeric,jsonb,text)';
  d := replace(pg_get_functiondef(f::regprocedure), chr(13), '');  -- live copies have Windows line ends
  d2 := regexp_replace(d, '(\n  v_label text;\n)begin\n',
    E'\\1  v_old_costs jsonb;\nbegin\n');
  d2 := regexp_replace(d2,
    '(select \* into v_bill from supplier_bills where id = p_bill_id for update;\n)',
    E'\\1  -- the cost each product had before this invoice (from its first line)\n  select coalesce(jsonb_object_agg(x.product_id, x.cost_before), ''{}''::jsonb) into v_old_costs\n    from (select distinct on (product_id) product_id, cost_before\n            from purchase_invoice_items\n           where bill_id = p_bill_id and product_id is not null and cost_before is not null\n           order by product_id, created_at, line_no) x;\n');
  d2 := regexp_replace(d2,
    'taxable_amount, tax_rate, tax_amount, total_amount\s*\)\s*select p_bill_id,',
    E'taxable_amount, tax_rate, tax_amount, total_amount, cost_before\n  )\n  select p_bill_id,');
  d2 := regexp_replace(d2,
    '\(l->>''total_amount''\)::numeric\s*from jsonb_array_elements\(v_lines\) l\s*where l->>''item_id'' is null;',
    E'(l->>''total_amount'')::numeric,\n         (select pc.cost_price from products pc where pc.id = (l->>''product_id'')::uuid)\n    from jsonb_array_elements(v_lines) l\n   where l->>''item_id'' is null;');
  d2 := replace(d2,
    E'-- Cost price follows the latest purchase (same rule as a price correction)\n  if v_bill.stock_updated then',
    E'-- Cost price follows the latest purchase (same rule as a price correction)\n  if v_bill.stock_updated and v_bill.update_cost_price then');
  d2 := replace(d2,
    'and ob.stock_updated and (ob.bill_date, ob.created_at) > (p_bill_date, v_bill.created_at)',
    'and ob.stock_updated and ob.update_cost_price and (ob.bill_date, ob.created_at) > (p_bill_date, v_bill.created_at)');
  d2 := replace(d2, '
  v_after := private.purchase_invoice_snapshot(p_bill_id);', '
  -- Products taken off the invoice: their cost goes back
  for v_prod in
    select (it->>''product_id'')::uuid as product_id,
           round(sum((it->>''taxable_amount'')::numeric) / nullif(sum((it->>''quantity'')::numeric), 0), 2) as unit_cost
      from jsonb_array_elements(v_before->''items'') it
     where it->>''product_id'' is not null
       and not exists (select 1 from purchase_invoice_items n
                        where n.bill_id = p_bill_id and n.product_id = (it->>''product_id'')::uuid)
     group by 1
  loop
    perform private.restore_cost_after_purchase(p_bill_id, v_prod.product_id, v_prod.unit_cost,
      (v_old_costs->>(v_prod.product_id::text))::numeric, ''purchase invoice edit: product removed'', p_note);
  end loop;

  v_after := private.purchase_invoice_snapshot(p_bill_id);');
  if position('v_old_costs jsonb;' in d2) = 0 or position('into v_old_costs' in d2) = 0
     or position('total_amount, cost_before' in d2) = 0 or position('pc.cost_price' in d2) = 0
     or position('v_bill.stock_updated and v_bill.update_cost_price' in d2) = 0
     or position('ob.stock_updated and ob.update_cost_price' in d2) = 0
     or position('product removed' in d2) = 0 then
    raise exception 'edit_purchase_invoice: expected text not found.';
  end if;
  execute d2;

  -- correct_purchase_invoice_prices: follow the stored cost choice
  f := 'public.correct_purchase_invoice_prices(uuid,jsonb,jsonb,text)';
  d := replace(pg_get_functiondef(f::regprocedure), chr(13), '');  -- live copies have Windows line ends
  d2 := replace(d,
    E'-- Cost price follows the latest purchase only; stock quantities never change\n  if v_bill.stock_updated then',
    E'-- Cost price follows the latest purchase only; stock quantities never change\n  if v_bill.stock_updated and v_bill.update_cost_price then');
  d2 := regexp_replace(d2, 'and ob\.stock_updated(\s+and \(ob\.bill_date, ob\.created_at\) > \(v_bill\.bill_date, v_bill\.created_at\))',
    'and ob.stock_updated and ob.update_cost_price\1');
  if position('v_bill.stock_updated and v_bill.update_cost_price' in d2) = 0
     or position('ob.stock_updated and ob.update_cost_price' in d2) = 0 then
    raise exception 'correct_purchase_invoice_prices: expected text not found.';
  end if;
  execute d2;

  -- correct_supplier_payment: can't go below what the supplier already gave back on the bill
  f := 'public.correct_supplier_payment(uuid,numeric,text,uuid,text)';
  d := replace(pg_get_functiondef(f::regprocedure), chr(13), '');  -- live copies have Windows line ends
  d2 := replace(d, '
    v_new_paid := v_bill.amount_paid - v_pay.amount + v_amount;
', '
    v_new_paid := v_bill.amount_paid - v_pay.amount + v_amount;
    if v_new_paid < 0 then
      raise exception ''The supplier has already given back money on bill %, so this payment can''''t be lower than %.'',
        coalesce(v_bill.bill_number, ''''), v_pay.amount - v_bill.amount_paid;
    end if;
');
  if d2 = d then
    raise exception 'correct_supplier_payment: expected text not found.';
  end if;
  execute d2;
end
$sup$;

-- cancel_supplier_bill: also puts back the cost price of its products (H5) -----------------
CREATE OR REPLACE FUNCTION public.cancel_supplier_bill(p_bill_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_bill record;
  v_stock record;
  v_before numeric;
begin
  perform set_config('app.sales_rpc', 'on', true);
  if not public.is_app_admin() then
    raise exception 'Not authorised';
  end if;

  select id, bill_number, amount_paid, status, stock_updated into v_bill
    from supplier_bills where id = p_bill_id for update;

  if not found then
    raise exception 'Bill not found.';
  end if;
  if v_bill.status = 'cancelled' then
    raise exception 'This bill is already cancelled.';
  end if;
  if v_bill.amount_paid > 0 then
    raise exception 'This bill has payments against it and cannot be cancelled. Delete those payments first.';
  end if;

  if v_bill.stock_updated then
    for v_stock in
      select product_id, sum(quantity) as qty,
             round(sum(taxable_amount) / nullif(sum(quantity), 0), 2) as unit_cost,
             (array_agg(cost_before order by created_at, line_no) filter (where cost_before is not null))[1] as cost_before
        from purchase_invoice_items
       where bill_id = p_bill_id and product_id is not null
       group by 1
       order by 1
    loop
      select stock_quantity into v_before from products where id = v_stock.product_id for update;
      if v_before < v_stock.qty then
        raise exception 'Cannot cancel: only % of "%" is left in stock but this invoice added %. Some of it has been sold.',
          v_before, (select name from products where id = v_stock.product_id), v_stock.qty;
      end if;
      update products set stock_quantity = v_before - v_stock.qty where id = v_stock.product_id;
      insert into stock_movements (
        product_id, movement_type, quantity, quantity_before, quantity_after,
        reference_id, reference_type, notes, created_by
      ) values (
        v_stock.product_id, 'return'::stock_movement_type, -v_stock.qty,
        v_before, v_before - v_stock.qty, p_bill_id, 'purchase_invoice_cancel',
        'Purchase invoice ' || coalesce(v_bill.bill_number, '(no number)') || ' cancelled',
        auth.uid()
      );
      perform private.restore_cost_after_purchase(p_bill_id, v_stock.product_id, v_stock.unit_cost,
        v_stock.cost_before, 'purchase invoice cancelled', null);
    end loop;
  end if;

  perform set_config('app.finance_rpc', 'on', true);
  update supplier_bills set status = 'cancelled' where id = p_bill_id;
  perform set_config('app.finance_rpc', 'off', true);
end;
$function$;

-- delete_supplier_payment: refuse when it would break the bill (H7) ------------------------
CREATE OR REPLACE FUNCTION public.delete_supplier_payment(p_payment_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare v_pay record; v_bill record; v_new_paid numeric;
begin
  if not public.is_app_admin() then
    raise exception 'Not authorised';
  end if;

  select id, supplier_bill_id, amount into v_pay
    from supplier_payments where id = p_payment_id for update;
  if not found then
    raise exception 'Payment not found.';
  end if;

  perform set_config('app.finance_rpc', 'on', true);

  if v_pay.supplier_bill_id is not null then
    select id, bill_number, amount, amount_paid, status into v_bill
      from supplier_bills where id = v_pay.supplier_bill_id for update;
    if v_bill.status = 'cancelled' then
      raise exception 'Bill % is cancelled, so its payments can''t be deleted.', coalesce(v_bill.bill_number, '');
    end if;
    v_new_paid := v_bill.amount_paid - v_pay.amount;
    if v_new_paid < 0 then
      raise exception 'The supplier has already given back money on bill %, so this payment can''t be deleted. You can edit it down to % instead.',
        coalesce(v_bill.bill_number, ''), v_pay.amount - v_bill.amount_paid;
    end if;
    update supplier_bills
       set amount_paid = v_new_paid,
           status = case when v_new_paid = 0 then 'unpaid'
                         when v_new_paid >= v_bill.amount then 'paid'
                         else 'partially_paid' end
     where id = v_bill.id;
  end if;

  delete from supplier_payments where id = p_payment_id;

  perform set_config('app.finance_rpc', 'off', true);
end;
$function$;

-- apply_supplier_advance: put money paid on account against a bill (M14) -------------------
create or replace function public.apply_supplier_advance(p_payment_id uuid, p_bill_id uuid, p_amount numeric default null)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_pay record;
  v_bill record;
  v_due numeric;
  v_amount numeric;
  v_new_paid numeric;
  v_applied_id uuid;
begin
  if not public.is_app_admin() then
    raise exception 'Not authorised';
  end if;

  select * into v_pay from supplier_payments where id = p_payment_id for update;
  if not found then
    raise exception 'Payment not found.';
  end if;
  if v_pay.supplier_bill_id is not null then
    raise exception 'This payment is already against a bill.';
  end if;

  select id, supplier_id, bill_number, amount, amount_paid, status into v_bill
    from supplier_bills where id = p_bill_id for update;
  if not found or v_bill.supplier_id <> v_pay.supplier_id then
    raise exception 'Bill not found for this supplier.';
  end if;
  if v_bill.status = 'cancelled' then
    raise exception 'Bill % is cancelled.', coalesce(v_bill.bill_number, '');
  end if;

  v_due := v_bill.amount - v_bill.amount_paid;
  if v_due <= 0 then
    raise exception 'Bill % has nothing left to pay.', coalesce(v_bill.bill_number, '');
  end if;
  v_amount := round(coalesce(p_amount, least(v_pay.amount, v_due)), 2);
  if v_amount <= 0 then
    raise exception 'Enter an amount greater than 0.';
  end if;
  if v_amount > v_pay.amount then
    raise exception 'Only % was paid on account in this payment.', v_pay.amount;
  end if;
  if v_amount > v_due then
    raise exception 'Bill % has only % left to pay.', coalesce(v_bill.bill_number, ''), v_due;
  end if;

  perform set_config('app.finance_rpc', 'on', true);

  if v_amount = v_pay.amount then
    update supplier_payments set supplier_bill_id = p_bill_id where id = p_payment_id;
    v_applied_id := p_payment_id;
  else
    -- Part of the advance: split the payment, same day, mode and account
    update supplier_payments set amount = amount - v_amount where id = p_payment_id;
    insert into supplier_payments (supplier_id, supplier_bill_id, payment_date, amount, payment_mode,
                                   account_id, reference, notes)
    values (v_pay.supplier_id, p_bill_id, v_pay.payment_date, v_amount, v_pay.payment_mode,
            v_pay.account_id, v_pay.reference,
            concat_ws(' · ', nullif(v_pay.notes, ''), 'Part of an advance paid on ' || to_char(v_pay.payment_date, 'DD Mon YYYY')))
    returning id into v_applied_id;
  end if;

  v_new_paid := v_bill.amount_paid + v_amount;
  update supplier_bills
     set amount_paid = v_new_paid,
         status = case when v_new_paid >= amount then 'paid' else 'partially_paid' end
   where id = p_bill_id;

  perform set_config('app.finance_rpc', 'off', true);

  perform set_config('app.payment_correction', 'on', true);
  insert into payment_change_log (entity_type, entity_id, old_values, new_values, effects, note)
  values ('supplier_payment', p_payment_id,
          jsonb_build_object('amount', v_pay.amount, 'bill_id', null),
          jsonb_build_object('amount', v_pay.amount - v_amount, 'applied_amount', v_amount, 'applied_payment_id', v_applied_id),
          jsonb_build_object('bill_id', p_bill_id, 'bill_number', v_bill.bill_number,
                             'bill_paid_before', v_bill.amount_paid, 'bill_paid_after', v_new_paid),
          'Advance applied to bill');
  perform set_config('app.payment_correction', 'off', true);

  return jsonb_build_object('applied', v_amount, 'payment_id', v_applied_id, 'bill_paid', v_new_paid,
                            'left_on_account', v_pay.amount - v_amount);
end;
$$;
revoke all on function public.apply_supplier_advance(uuid, uuid, numeric) from public, anon;
grant execute on function public.apply_supplier_advance(uuid, uuid, numeric) to authenticated;
