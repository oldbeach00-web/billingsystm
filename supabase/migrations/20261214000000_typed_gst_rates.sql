-- ════════════════════════════════════════════════════════════════════════════
-- Typed GST rates
--
-- Run AFTER 20261213000000_price_corrections.sql. Back up first.
--
-- GST rates are no longer limited to 5 / 12 / 18 / 28%. Any rate from 0 to
-- 100% with up to two decimals is accepted (e.g. 0.25, 1.5, 3, 40):
--   • products: a product with GST "Yes" needs a rate above 0 and up to 100.
--   • custom lines on customer bills, purchase invoice lines and purchase
--     price corrections: 0 to 100%.
--   • The GST maths is unchanged: CGST and SGST are each half the rate rounded
--     to paise (always equal); IGST is the full rate.
--
-- Only the rate checks change. The three functions are re-created exactly as
-- they are now except for that check. No existing rows are changed: every
-- past bill keeps its stored rates and amounts.
--
-- Rollback (only if no product or bill line uses a new rate yet): re-run the
-- three functions from 20261207010000_equal_cgst_sgst.sql (create_invoice),
-- 20261211000000_purchase_invoices.sql (create_purchase_invoice) and
-- 20261213000000_price_corrections.sql (correct_purchase_invoice_prices),
-- then restore the two old checks:
--   alter table public.products drop constraint products_gst_rate_check,
--     add constraint products_gst_rate_check
--     check (not gst_applicable or tax_rate in (5, 12, 18, 28));
--   alter table public.purchase_invoice_items
--     drop constraint purchase_invoice_items_tax_rate_check,
--     add constraint purchase_invoice_items_tax_rate_check
--     check (tax_rate in (0, 5, 12, 18, 28));
--   drop function private.valid_gst_rate(numeric);
-- ════════════════════════════════════════════════════════════════════════════

begin;

-- ─── Shared rule: 0 to 100%, at most two decimals ─────────────────────────

create or replace function private.valid_gst_rate(p_rate numeric)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_rate is not null and p_rate >= 0 and p_rate <= 100 and p_rate = round(p_rate, 2);
$$;

revoke all on function private.valid_gst_rate(numeric) from public;
grant execute on function private.valid_gst_rate(numeric) to authenticated;

-- ─── Table checks ─────────────────────────────────────────────────────────

alter table public.products
  drop constraint if exists products_gst_rate_check;
alter table public.products
  add constraint products_gst_rate_check
  check (not gst_applicable or (tax_rate > 0 and tax_rate <= 100));

alter table public.purchase_invoice_items
  drop constraint if exists purchase_invoice_items_tax_rate_check;
alter table public.purchase_invoice_items
  add constraint purchase_invoice_items_tax_rate_check
  check (tax_rate >= 0 and tax_rate <= 100);

-- ─── create_invoice: custom lines accept any valid rate ───────────────────

create or replace function public.create_invoice(
  p_customer_id uuid,
  p_is_draft boolean,
  p_issue_date date,
  p_due_date date,
  p_overall_discount_pct numeric,
  p_amount_paid numeric,
  p_payment_method text,
  p_notes text,
  p_items jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_item jsonb;
  v_qty numeric;
  v_price numeric;
  v_disc_pct numeric;
  v_tax_rate numeric;
  v_gross numeric;
  v_line_disc numeric;
  v_net numeric;
  v_share numeric;
  v_taxable numeric;
  v_tax numeric;
  v_line_total numeric;
  v_subtotal numeric := 0;
  v_overall_disc numeric := 0;
  v_tax_total numeric := 0;
  v_total numeric := 0;
  v_paid numeric := round(coalesce(p_amount_paid, 0), 2);
  v_status text;
  v_invoice_id uuid;
  v_invoice_number text;
  v_lines jsonb := '[]'::jsonb;
  v_stock record;
  v_product record;
  v_after numeric;
  v_hsn text;
  v_line_product record;
  v_shop_state text;
  v_customer_state text;
  v_supply_type text;
begin
  if not public.is_app_admin() then
    raise exception 'Not authorised';
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Add at least one item to the bill.';
  end if;

  if p_overall_discount_pct is null or p_overall_discount_pct < 0 or p_overall_discount_pct > 100 then
    raise exception 'Overall discount must be between 0 and 100%%.';
  end if;

  if v_paid < 0 then
    raise exception 'Paid amount cannot be negative.';
  end if;

  if p_is_draft and v_paid > 0 then
    raise exception 'A draft invoice cannot have a payment.';
  end if;

  if not exists (select 1 from customers where id = p_customer_id) then
    raise exception 'Customer not found.';
  end if;

  -- CGST + SGST within the shop's state, IGST across states. Only when both
  -- the shop state (Settings) and the customer's state are known and differ
  -- is the sale inter-state; a customer with no state counts as local.
  select nullif(trim(value #>> '{}'), '') into v_shop_state
    from settings where key = 'shop_state';
  select nullif(trim(state), '') into v_customer_state
    from customers where id = p_customer_id;

  v_supply_type := case
    when v_shop_state is not null and v_customer_state is not null
      and regexp_replace(lower(v_shop_state), '[^a-z]', '', 'g')
       <> regexp_replace(lower(v_customer_state), '[^a-z]', '', 'g')
    then 'inter'
    else 'intra'
  end;

  -- Recalculate every line on the server
  for v_item in select * from jsonb_array_elements(p_items)
  loop
    v_qty := (v_item->>'quantity')::numeric;
    v_price := (v_item->>'unit_price')::numeric;
    v_disc_pct := coalesce((v_item->>'discount_percentage')::numeric, 0);
    v_hsn := null;

    if coalesce(trim(v_item->>'description'), '') = '' then
      raise exception 'Every item needs a description.';
    end if;
    if v_qty is null or v_qty <= 0 then
      raise exception 'Quantity for "%" must be greater than 0.', v_item->>'description';
    end if;
    if v_price is null or v_price < 0 then
      raise exception 'Price for "%" cannot be negative.', v_item->>'description';
    end if;
    if v_disc_pct < 0 or v_disc_pct > 100 then
      raise exception 'Discount for "%" must be between 0 and 100%%.', v_item->>'description';
    end if;

    -- GST rate: a product line always uses the product's own setting (the
    -- client can't change it); a custom line may use any rate from 0 to 100%
    -- with up to two decimals.
    if nullif(v_item->>'product_id', '') is not null then
      select gst_applicable, tax_rate, hsn_sac into v_line_product
        from products where id = (v_item->>'product_id')::uuid;
      if not found then
        raise exception 'A product on this bill no longer exists.';
      end if;
      v_tax_rate := case when v_line_product.gst_applicable then v_line_product.tax_rate else 0 end;
      v_hsn := v_line_product.hsn_sac;
    else
      v_tax_rate := coalesce((v_item->>'tax_rate')::numeric, 0);
      if not private.valid_gst_rate(v_tax_rate) then
        raise exception 'GST rate for "%" must be between 0 and 100%% (up to 2 decimals).', v_item->>'description';
      end if;
    end if;

    -- GST extra: tax is added on top of the discounted price
    v_gross := round(v_qty * v_price, 2);
    v_line_disc := round(v_gross * v_disc_pct / 100, 2);
    v_net := v_gross - v_line_disc;
    v_share := round(v_net * p_overall_discount_pct / 100, 2);
    v_taxable := v_net - v_share;
    -- CGST and SGST are each half the rate, rounded to paise, so they are
    -- always equal; IGST is the full rate
    v_tax := case when v_supply_type = 'inter'
                  then round(v_taxable * v_tax_rate / 100, 2)
                  else 2 * round(v_taxable * v_tax_rate / 200, 2)
             end;
    v_line_total := v_taxable + v_tax;

    v_subtotal := v_subtotal + v_net;
    v_overall_disc := v_overall_disc + v_share;
    v_tax_total := v_tax_total + v_tax;
    v_total := v_total + v_line_total;

    v_lines := v_lines || jsonb_build_object(
      'product_id', nullif(v_item->>'product_id', ''),
      'hsn_sac', v_hsn,
      'description', trim(v_item->>'description'),
      'quantity', v_qty,
      'unit_price', v_price,
      'tax_rate', v_tax_rate,
      'tax_amount', v_tax,
      'discount_percentage', v_disc_pct,
      'discount_amount', v_line_disc,
      'total_amount', v_line_total
    );
  end loop;

  if v_paid > v_total then
    raise exception 'Paid amount (%) cannot exceed the invoice total (%).', v_paid, v_total;
  end if;

  if p_is_draft then
    v_status := 'draft';
  elsif v_paid >= v_total then
    v_status := 'paid';
  elsif v_paid > 0 then
    v_status := 'partially_paid';
  else
    v_status := 'due';
  end if;

  v_invoice_number := public.next_invoice_number(p_issue_date, p_is_draft);

  insert into invoices (
    invoice_number, customer_id, status, issue_date, due_date,
    subtotal, tax_amount, discount_amount, total_amount, amount_paid,
    notes, created_by, place_of_supply, supply_type
  ) values (
    v_invoice_number, p_customer_id, v_status::invoice_status, p_issue_date, p_due_date,
    v_subtotal, v_tax_total, v_overall_disc, v_total, v_paid,
    nullif(p_notes, ''), v_user, coalesce(v_customer_state, v_shop_state), v_supply_type
  )
  returning id into v_invoice_id;

  insert into invoice_items (
    invoice_id, product_id, hsn_sac, description, quantity, unit_price,
    tax_rate, tax_amount, discount_percentage, discount_amount, total_amount
  )
  select
    v_invoice_id, (l->>'product_id')::uuid, l->>'hsn_sac', l->>'description',
    (l->>'quantity')::numeric, (l->>'unit_price')::numeric,
    (l->>'tax_rate')::numeric, (l->>'tax_amount')::numeric,
    (l->>'discount_percentage')::numeric, (l->>'discount_amount')::numeric,
    (l->>'total_amount')::numeric
  from jsonb_array_elements(v_lines) as l;

  -- Deduct stock: one locked, conditional update per product (sorted to
  -- avoid deadlocks between concurrent invoices)
  if not p_is_draft then
    for v_stock in
      select (l->>'product_id')::uuid as product_id, sum((l->>'quantity')::numeric) as qty
      from jsonb_array_elements(v_lines) as l
      where l->>'product_id' is not null
      group by 1
      order by 1
    loop
      select id, name, stock_quantity, is_active into v_product
        from products where id = v_stock.product_id for update;

      if not found then
        raise exception 'A product on this bill no longer exists.';
      end if;
      if not v_product.is_active then
        raise exception 'Product "%" is no longer active.', v_product.name;
      end if;
      if v_product.stock_quantity < v_stock.qty then
        raise exception 'Insufficient stock for "%". Requested: %, Available: %.',
          v_product.name, v_stock.qty, v_product.stock_quantity;
      end if;

      v_after := v_product.stock_quantity - v_stock.qty;

      update products set stock_quantity = v_after where id = v_stock.product_id;

      insert into stock_movements (
        product_id, movement_type, quantity, quantity_before, quantity_after,
        reference_id, reference_type, notes, created_by
      ) values (
        v_stock.product_id, 'sale'::stock_movement_type, -v_stock.qty,
        v_product.stock_quantity, v_after,
        v_invoice_id, 'invoice', 'Sale via Invoice #' || v_invoice_number, v_user
      );
    end loop;
  end if;

  if v_paid > 0 then
    insert into payments (
      invoice_id, payment_date, amount, payment_method, status, notes, created_by
    ) values (
      v_invoice_id, p_issue_date, v_paid,
      coalesce(nullif(p_payment_method, ''), 'cash')::payment_method,
      'completed'::payment_status,
      'Initial payment for Invoice #' || v_invoice_number, v_user
    );
  end if;

  return jsonb_build_object(
    'id', v_invoice_id,
    'invoice_number', v_invoice_number,
    'total_amount', v_total,
    'status', v_status
  );
end;
$$;

-- ─── create_purchase_invoice: any valid rate per line ─────────────────────

create or replace function public.create_purchase_invoice(
  p_supplier_id uuid,
  p_bill_number text,
  p_bill_date date,
  p_due_date date,
  p_supply_type text,
  p_notes text,
  p_update_stock boolean,
  p_update_cost_price boolean,
  p_items jsonb,
  p_payments jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_supply text := coalesce(nullif(p_supply_type, ''), 'intra');
  v_bill_no text := nullif(trim(coalesce(p_bill_number, '')), '');
  v_item jsonb;
  v_pay jsonb;
  v_line int := 0;
  v_qty numeric; v_cost numeric; v_disc_pct numeric; v_rate numeric;
  v_gross numeric; v_disc numeric; v_taxable numeric; v_tax numeric; v_total numeric;
  v_subtotal numeric := 0; v_disc_total numeric := 0; v_tax_total numeric := 0; v_grand numeric := 0;
  v_paid numeric := 0;
  v_product record;
  v_pid uuid; v_unit text; v_hsn text;
  v_lines jsonb := '[]'::jsonb;
  v_bill_id uuid;
  v_stock record;
  v_status text;
begin
  if not public.is_app_admin() then
    raise exception 'Not authorised';
  end if;
  if not exists (select 1 from suppliers where id = p_supplier_id) then
    raise exception 'Supplier not found.';
  end if;
  if p_bill_date is null then
    raise exception 'Enter the invoice date.';
  end if;
  if p_due_date is not null and p_due_date < p_bill_date then
    raise exception 'The due date cannot be before the invoice date.';
  end if;
  if v_supply not in ('intra', 'inter') then
    raise exception 'Supply type must be intra-state or inter-state.';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Add at least one item to the purchase invoice.';
  end if;
  if p_payments is null then
    p_payments := '[]'::jsonb;
  end if;
  if jsonb_typeof(p_payments) <> 'array' then
    raise exception 'Payments must be a list.';
  end if;

  -- The same supplier invoice number cannot be entered twice
  if v_bill_no is not null and exists (
    select 1 from supplier_bills
     where supplier_id = p_supplier_id and lower(bill_number) = lower(v_bill_no)
       and status <> 'cancelled'
  ) then
    raise exception 'Invoice % from this supplier is already recorded.', v_bill_no;
  end if;

  -- Recalculate every line on the server
  for v_item in select * from jsonb_array_elements(p_items)
  loop
    v_line := v_line + 1;
    v_qty := (v_item->>'quantity')::numeric;
    v_cost := (v_item->>'unit_cost')::numeric;
    v_disc_pct := coalesce((v_item->>'discount_percentage')::numeric, 0);
    v_rate := coalesce((v_item->>'tax_rate')::numeric, 0);

    if coalesce(trim(v_item->>'description'), '') = '' then
      raise exception 'Line %: enter a description.', v_line;
    end if;
    if v_qty is null or v_qty <= 0 then
      raise exception 'Line % ("%"): quantity must be greater than 0.', v_line, v_item->>'description';
    end if;
    if v_cost is null or v_cost < 0 then
      raise exception 'Line % ("%"): cost cannot be negative.', v_line, v_item->>'description';
    end if;
    if v_disc_pct < 0 or v_disc_pct > 100 then
      raise exception 'Line % ("%"): discount must be between 0 and 100%%.', v_line, v_item->>'description';
    end if;
    if not private.valid_gst_rate(v_rate) then
      raise exception 'Line % ("%"): GST must be between 0 and 100%% (up to 2 decimals).', v_line, v_item->>'description';
    end if;

    v_pid := null; v_unit := null; v_hsn := null;
    if nullif(v_item->>'product_id', '') is not null then
      select id, unit_of_measure, hsn_sac into v_pid, v_unit, v_hsn
        from products where id = (v_item->>'product_id')::uuid;
      if v_pid is null then
        raise exception 'Line %: the product no longer exists.', v_line;
      end if;
    end if;

    v_gross := round(v_qty * v_cost, 2);
    v_disc := round(v_gross * v_disc_pct / 100, 2);
    v_taxable := v_gross - v_disc;
    v_tax := case when v_supply = 'inter' then round(v_taxable * v_rate / 100, 2)
                  else 2 * round(v_taxable * v_rate / 200, 2) end;
    v_total := v_taxable + v_tax;

    v_subtotal := v_subtotal + v_gross;
    v_disc_total := v_disc_total + v_disc;
    v_tax_total := v_tax_total + v_tax;
    v_grand := v_grand + v_total;

    v_lines := v_lines || jsonb_build_object(
      'line_no', v_line,
      'product_id', v_pid,
      'description', trim(v_item->>'description'),
      'hsn_sac', coalesce(nullif(trim(v_item->>'hsn_sac'), ''), v_hsn),
      'unit', v_unit,
      'quantity', v_qty,
      'unit_cost', v_cost,
      'discount_percentage', v_disc_pct,
      'discount_amount', v_disc,
      'taxable_amount', v_taxable,
      'tax_rate', v_rate,
      'tax_amount', v_tax,
      'total_amount', v_total
    );
  end loop;

  if v_grand <= 0 then
    raise exception 'The purchase invoice total must be greater than 0.';
  end if;

  -- Validate payments before writing anything
  for v_pay in select * from jsonb_array_elements(p_payments)
  loop
    if coalesce((v_pay->>'amount')::numeric, 0) < 0 then
      raise exception 'Payment amounts cannot be negative.';
    end if;
    v_paid := v_paid + round(coalesce((v_pay->>'amount')::numeric, 0), 2);
  end loop;
  if v_paid > v_grand then
    raise exception 'Payments (%) cannot exceed the invoice total (%).', v_paid, v_grand;
  end if;

  perform set_config('app.purchase_rpc', 'on', true);

  insert into supplier_bills (
    supplier_id, bill_number, bill_date, due_date, amount, notes,
    is_purchase_invoice, subtotal, discount_amount, tax_amount, supply_type, stock_updated
  ) values (
    p_supplier_id, v_bill_no, p_bill_date, p_due_date, v_grand, nullif(trim(coalesce(p_notes, '')), ''),
    true, v_subtotal, v_disc_total, v_tax_total, v_supply, coalesce(p_update_stock, true)
  )
  returning id into v_bill_id;

  insert into purchase_invoice_items (
    bill_id, line_no, product_id, description, hsn_sac, unit, quantity, unit_cost,
    discount_percentage, discount_amount, taxable_amount, tax_rate, tax_amount, total_amount
  )
  select v_bill_id, (l->>'line_no')::int, (l->>'product_id')::uuid, l->>'description',
         l->>'hsn_sac', l->>'unit', (l->>'quantity')::numeric, (l->>'unit_cost')::numeric,
         (l->>'discount_percentage')::numeric, (l->>'discount_amount')::numeric,
         (l->>'taxable_amount')::numeric, (l->>'tax_rate')::numeric,
         (l->>'tax_amount')::numeric, (l->>'total_amount')::numeric
    from jsonb_array_elements(v_lines) l;

  -- Stock in: one locked update per product (sorted to avoid deadlocks)
  if coalesce(p_update_stock, true) then
    for v_stock in
      select (l->>'product_id')::uuid as product_id,
             sum((l->>'quantity')::numeric) as qty,
             -- cost per unit after discount, before GST (GST is claimed back)
             round(sum((l->>'taxable_amount')::numeric) / sum((l->>'quantity')::numeric), 2) as unit_cost
        from jsonb_array_elements(v_lines) l
       where l->>'product_id' is not null
       group by 1
       order by 1
    loop
      select id, stock_quantity into v_product from products where id = v_stock.product_id for update;

      update products
         set stock_quantity = v_product.stock_quantity + v_stock.qty,
             cost_price = case when coalesce(p_update_cost_price, true) then v_stock.unit_cost else cost_price end
       where id = v_stock.product_id;

      insert into stock_movements (
        product_id, movement_type, quantity, quantity_before, quantity_after,
        reference_id, reference_type, notes, created_by
      ) values (
        v_stock.product_id, 'purchase'::stock_movement_type, v_stock.qty,
        v_product.stock_quantity, v_product.stock_quantity + v_stock.qty,
        v_bill_id, 'purchase_invoice',
        'Purchase invoice ' || coalesce(v_bill_no, '(no number)') || ' from ' ||
          (select name from suppliers where id = p_supplier_id),
        v_user
      );
    end loop;
  end if;

  perform set_config('app.purchase_rpc', 'off', true);

  -- Payments made now go through pay_supplier (validates account and mode)
  for v_pay in select * from jsonb_array_elements(p_payments)
  loop
    continue when round(coalesce((v_pay->>'amount')::numeric, 0), 2) = 0;
    perform public.pay_supplier(
      p_supplier_id, v_bill_id, round((v_pay->>'amount')::numeric, 2),
      lower(trim(coalesce(v_pay->>'mode', ''))),
      nullif(v_pay->>'account_id', '')::uuid,
      p_bill_date,
      v_pay->>'reference',
      'Paid with purchase invoice ' || coalesce(v_bill_no, '')
    );
  end loop;

  select status into v_status from supplier_bills where id = v_bill_id;

  return jsonb_build_object(
    'id', v_bill_id,
    'bill_number', v_bill_no,
    'total_amount', v_grand,
    'tax_amount', v_tax_total,
    'amount_paid', v_paid,
    'status', v_status
  );
end;
$$;

-- ─── correct_purchase_invoice_prices: any valid rate per line ─────────────

create or replace function public.correct_purchase_invoice_prices(
  p_bill_id uuid,
  p_lines jsonb,
  p_refund jsonb,
  p_note text
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_bill record;
  v_item record;
  v_line jsonb;
  v_cost numeric; v_dp numeric; v_rate numeric;
  v_gross numeric; v_disc numeric; v_taxable numeric; v_tax numeric; v_total numeric;
  v_subtotal numeric := 0; v_disc_total numeric := 0; v_tax_total numeric := 0; v_grand numeric := 0;
  v_changed int := 0;
  v_excess numeric;
  v_paid numeric;
  v_status text;
  v_label text;
  v_prod record;
  v_new_cost numeric;
begin
  if not public.is_app_admin() then
    raise exception 'Not authorised';
  end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 then
    raise exception 'Choose at least one line to correct.';
  end if;

  select * into v_bill from supplier_bills where id = p_bill_id for update;
  if not found or not v_bill.is_purchase_invoice then
    raise exception 'Purchase invoice not found.';
  end if;
  if v_bill.status = 'cancelled' then
    raise exception 'A cancelled purchase invoice cannot be corrected.';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_lines) l
     where not exists (select 1 from purchase_invoice_items i where i.id = (l->>'item_id')::uuid and i.bill_id = p_bill_id)
  ) then
    raise exception 'A line does not belong to this purchase invoice.';
  end if;

  perform set_config('app.price_correction', 'on', true);

  for v_item in select * from purchase_invoice_items where bill_id = p_bill_id order by line_no for update
  loop
    v_line := (select l from jsonb_array_elements(p_lines) l where (l->>'item_id')::uuid = v_item.id limit 1);
    if v_line is null then
      v_subtotal := v_subtotal + round(v_item.quantity * v_item.unit_cost, 2);
      v_disc_total := v_disc_total + v_item.discount_amount;
      v_tax_total := v_tax_total + v_item.tax_amount;
      v_grand := v_grand + v_item.total_amount;
      continue;
    end if;

    v_cost := round(coalesce((v_line->>'unit_cost')::numeric, v_item.unit_cost), 2);
    v_dp := coalesce((v_line->>'discount_percentage')::numeric, v_item.discount_percentage);
    v_rate := coalesce((v_line->>'tax_rate')::numeric, v_item.tax_rate);
    if v_cost < 0 then
      raise exception 'Line % ("%"): cost cannot be negative.', v_item.line_no, v_item.description;
    end if;
    if v_dp < 0 or v_dp > 100 then
      raise exception 'Line % ("%"): discount must be between 0 and 100%%.', v_item.line_no, v_item.description;
    end if;
    if not private.valid_gst_rate(v_rate) then
      raise exception 'Line % ("%"): GST must be between 0 and 100%% (up to 2 decimals).', v_item.line_no, v_item.description;
    end if;

    v_gross := round(v_item.quantity * v_cost, 2);
    v_disc := round(v_gross * v_dp / 100, 2);
    v_taxable := v_gross - v_disc;
    v_tax := case when v_bill.supply_type = 'inter' then round(v_taxable * v_rate / 100, 2)
                  else 2 * round(v_taxable * v_rate / 200, 2) end;
    v_total := v_taxable + v_tax;

    v_subtotal := v_subtotal + v_gross;
    v_disc_total := v_disc_total + v_disc;
    v_tax_total := v_tax_total + v_tax;
    v_grand := v_grand + v_total;

    if v_cost <> v_item.unit_cost or v_dp <> v_item.discount_percentage or v_rate <> v_item.tax_rate then
      v_changed := v_changed + 1;
      v_label := coalesce(v_bill.bill_number, '(no number)') || ' · ' || v_item.description;
      update purchase_invoice_items
         set unit_cost = v_cost, discount_percentage = v_dp, discount_amount = v_disc,
             taxable_amount = v_taxable, tax_rate = v_rate, tax_amount = v_tax, total_amount = v_total
       where id = v_item.id;
      if v_cost <> v_item.unit_cost then
        perform private.price_log_write('purchase_invoice', p_bill_id, 'unit_cost', v_label, v_item.unit_cost, v_cost,
          jsonb_build_object('item_id', v_item.id, 'line_total_before', v_item.total_amount, 'line_total_after', v_total), p_note);
      end if;
      if v_dp <> v_item.discount_percentage then
        perform private.price_log_write('purchase_invoice', p_bill_id, 'discount_percentage', v_label, v_item.discount_percentage, v_dp,
          jsonb_build_object('item_id', v_item.id), p_note);
      end if;
      if v_rate <> v_item.tax_rate then
        perform private.price_log_write('purchase_invoice', p_bill_id, 'tax_rate', v_label, v_item.tax_rate, v_rate,
          jsonb_build_object('item_id', v_item.id), p_note);
      end if;
    end if;
  end loop;

  if v_changed = 0 then
    raise exception 'Nothing to change: the prices are the same.';
  end if;
  if v_grand <= 0 then
    raise exception 'The corrected total must be greater than 0.';
  end if;

  v_excess := private.price_correction_settle_bill(p_bill_id, v_grand, p_refund);
  v_paid := v_bill.amount_paid - v_excess;
  v_status := case when v_paid = 0 then 'unpaid' when v_paid >= v_grand then 'paid' else 'partially_paid' end;

  perform set_config('app.purchase_rpc', 'on', true);
  perform set_config('app.finance_rpc', 'on', true);
  update supplier_bills
     set amount = v_grand, subtotal = v_subtotal, discount_amount = v_disc_total, tax_amount = v_tax_total,
         amount_paid = v_paid, status = v_status, price_corrected_at = now()
   where id = p_bill_id;
  perform set_config('app.finance_rpc', 'off', true);
  perform set_config('app.purchase_rpc', 'off', true);

  -- Cost price follows the latest purchase only; stock quantities never change
  if v_bill.stock_updated then
    for v_prod in
      select i.product_id, round(sum(i.taxable_amount) / sum(i.quantity), 2) as unit_cost
        from purchase_invoice_items i
       where i.bill_id = p_bill_id
         and i.product_id in (
           select x.product_id from purchase_invoice_items x
            where x.id in (select (l->>'item_id')::uuid from jsonb_array_elements(p_lines) l)
              and x.product_id is not null)
       group by i.product_id
    loop
      if not exists (
        select 1 from purchase_invoice_items oi join supplier_bills ob on ob.id = oi.bill_id
         where oi.product_id = v_prod.product_id and ob.id <> p_bill_id and ob.status <> 'cancelled'
           and ob.stock_updated
           and (ob.bill_date, ob.created_at) > (v_bill.bill_date, v_bill.created_at)
      ) then
        select cost_price into v_new_cost from products where id = v_prod.product_id for update;
        if v_new_cost is distinct from v_prod.unit_cost then
          update products set cost_price = v_prod.unit_cost where id = v_prod.product_id;
          perform private.price_log_write('product', v_prod.product_id, 'cost_price',
            (select name from products where id = v_prod.product_id), v_new_cost, v_prod.unit_cost,
            jsonb_build_object('source', 'purchase invoice correction', 'bill_id', p_bill_id), p_note);
        end if;
      end if;
    end loop;
  end if;

  perform private.price_log_write('purchase_invoice', p_bill_id, 'total',
    coalesce(v_bill.bill_number, '(no number)') || ' · invoice total', v_bill.amount, v_grand,
    jsonb_build_object('tax_before', v_bill.tax_amount, 'tax_after', v_tax_total,
                       'paid_before', v_bill.amount_paid, 'paid_after', v_paid, 'refund', v_excess,
                       'status_before', v_bill.status, 'status_after', v_status), p_note);

  perform set_config('app.price_correction', 'off', true);

  return jsonb_build_object('total_amount', v_grand, 'tax_amount', v_tax_total, 'amount_paid', v_paid,
                            'amount_due', v_grand - v_paid, 'refund', v_excess, 'status', v_status);
end;
$$;

commit;
