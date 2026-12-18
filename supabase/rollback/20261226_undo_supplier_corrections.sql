-- Undo audit batch 3 (20261226000000_supplier_corrections.sql): supplier corrections.
-- Puts back the functions as they were, removes apply_supplier_advance and the cost helper,
-- and drops the two new columns (supplier_bills.update_cost_price, purchase_invoice_items.cost_before).
-- Cost prices already put back by a cancel stay as they are (each change is in the price history).

drop function if exists public.apply_supplier_advance(uuid, uuid, numeric);

do $undo$
declare
  f text;
  d text;
  d2 text;
begin
  f := 'public.create_purchase_invoice(uuid,text,date,date,text,text,boolean,boolean,jsonb,jsonb,text,numeric)';
  d := replace(pg_get_functiondef(f::regprocedure), chr(13), '');  -- live copies have Windows line ends
  d2 := replace(d, E'overall_discount_amount, update_cost_price\n  ) values (', E'overall_discount_amount\n  ) values (');
  d2 := replace(d2, E'v_overall_total,\n    coalesce(p_update_stock, true) and coalesce(p_update_cost_price, true)\n  )\n  returning id into v_bill_id;',
                    E'v_overall_total\n  )\n  returning id into v_bill_id;');
  d2 := replace(d2, E'total_amount, cost_before\n  )\n  select v_bill_id,', E'total_amount\n  )\n  select v_bill_id,');
  d2 := replace(d2, E'(l->>''total_amount'')::numeric,\n         (select pc.cost_price from products pc where pc.id = (l->>''product_id'')::uuid)\n    from jsonb_array_elements(v_lines) l;',
                    E'(l->>''total_amount'')::numeric\n    from jsonb_array_elements(v_lines) l;');
  if position('overall_discount_amount, update_cost_price' in d2) > 0 or position('cost_before' in d2) > 0
     or position(E'and coalesce(p_update_cost_price, true)\n  )' in d2) > 0 then
    raise exception 'create_purchase_invoice: could not undo.';
  end if;
  if d2 <> d then execute d2; end if;

  f := 'public.edit_purchase_invoice(uuid,text,date,date,text,text,jsonb,text,numeric,jsonb,text)';
  d := replace(pg_get_functiondef(f::regprocedure), chr(13), '');  -- live copies have Windows line ends
  d2 := replace(d, E'  v_old_costs jsonb;\n', '');
  d2 := regexp_replace(d2, '  -- the cost each product had before this invoice \(from its first line\)\n.*?order by product_id, created_at, line_no\) x;\n', '');
  d2 := replace(d2, E'total_amount, cost_before\n  )\n  select p_bill_id,', E'total_amount\n  )\n  select p_bill_id,');
  d2 := replace(d2, E'(l->>''total_amount'')::numeric,\n         (select pc.cost_price from products pc where pc.id = (l->>''product_id'')::uuid)\n    from jsonb_array_elements(v_lines) l\n   where l->>''item_id'' is null;',
                    E'(l->>''total_amount'')::numeric\n    from jsonb_array_elements(v_lines) l\n   where l->>''item_id'' is null;');
  d2 := replace(d2, 'if v_bill.stock_updated and v_bill.update_cost_price then', 'if v_bill.stock_updated then');
  d2 := replace(d2, 'and ob.stock_updated and ob.update_cost_price and', 'and ob.stock_updated and');
  d2 := regexp_replace(d2, '\n  -- Products taken off the invoice: their cost goes back\n.*?  end loop;\n(\n  v_after := )', E'\\1');
  if position('cost_before' in d2) > 0 or position('update_cost_price' in d2) > 0 or position('v_old_costs' in d2) > 0 then
    raise exception 'edit_purchase_invoice: could not undo.';
  end if;
  if d2 <> d then execute d2; end if;

  f := 'public.correct_purchase_invoice_prices(uuid,jsonb,jsonb,text)';
  d := replace(pg_get_functiondef(f::regprocedure), chr(13), '');  -- live copies have Windows line ends
  d2 := replace(d, 'if v_bill.stock_updated and v_bill.update_cost_price then', 'if v_bill.stock_updated then');
  d2 := replace(d2, 'and ob.stock_updated and ob.update_cost_price', 'and ob.stock_updated');
  if position('update_cost_price' in d2) > 0 then
    raise exception 'correct_purchase_invoice_prices: could not undo.';
  end if;
  if d2 <> d then execute d2; end if;

  f := 'public.correct_supplier_payment(uuid,numeric,text,uuid,text)';
  d := replace(pg_get_functiondef(f::regprocedure), chr(13), '');  -- live copies have Windows line ends
  d2 := regexp_replace(d, '    if v_new_paid < 0 then\n      raise exception ''The supplier has already given back money.*?\n    end if;\n', '');
  if position('already given back' in d2) > 0 then
    raise exception 'correct_supplier_payment: could not undo.';
  end if;
  if d2 <> d then execute d2; end if;
end
$undo$;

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
      select product_id, sum(quantity) as qty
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
    end loop;
  end if;

  perform set_config('app.finance_rpc', 'on', true);
  update supplier_bills set status = 'cancelled' where id = p_bill_id;
  perform set_config('app.finance_rpc', 'off', true);
end;
$function$

;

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
    select id, amount, amount_paid into v_bill
      from supplier_bills where id = v_pay.supplier_bill_id for update;
    v_new_paid := greatest(v_bill.amount_paid - v_pay.amount, 0);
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
$function$

;

drop function if exists private.restore_cost_after_purchase(uuid, uuid, numeric, numeric, text, text);
alter table public.purchase_invoice_items drop column if exists cost_before;
alter table public.supplier_bills drop column if exists update_cost_price;
