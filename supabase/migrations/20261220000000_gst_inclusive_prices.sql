-- Customer bills: selling price INCLUDES GST (MRP style)
--
-- Run after 20261219000000_cancel_refund_and_zero_bills.sql (it keeps that
-- migration's "a ₹0 bill is paid" change in create_invoice). Safe to run
-- again.
--
-- New customer bills treat the price typed on a line as the final price with
-- GST inside it. After the line discount and its share of any overall
-- discount, the line amount is what the customer pays; GST is taken out of it:
--   IGST (other state):      tax = round(amount × rate / (100 + rate), 2)
--   CGST + SGST (same state): tax = 2 × round(amount × rate / (2 × (100 + rate)), 2)
--   taxable value = amount − tax
-- e.g. ₹5.00 at 5% (same state): GST ₹0.24 (CGST ₹0.12 + SGST ₹0.12),
-- taxable ₹4.76, customer pays ₹5.00.
--
-- Bills saved before this change keep GST on top: invoices.prices_include_gst
-- is false for them, and editing or correcting them uses the old maths, so
-- their amounts never change. Purchase invoices are not affected.
--
-- A sales return from a GST-inclusive bill is worth the returned units'
-- share of what the customer paid for the line, with the GST inside it
-- taken out the same way (returns from older bills are valued as before).

alter table public.invoices
  add column if not exists prices_include_gst boolean not null default false;

comment on column public.invoices.prices_include_gst is
  'true: unit prices include GST (taxable = line amount − GST); false: GST is added on top (bills made before 2026-12-19).';

-- Taxable value and GST of one line amount (after all discounts).
-- p_inclusive = false is exactly the earlier "GST on top" maths.
create or replace function private.line_gst(
  p_amount numeric, p_rate numeric, p_supply text, p_inclusive boolean
)
returns table(taxable numeric, tax numeric)
language sql
immutable
set search_path = ''
as $$
  select
    case when p_inclusive then p_amount - t.tax else p_amount end,
    t.tax
  from (
    select case
      when p_inclusive and p_supply = 'inter'
        then round(p_amount * coalesce(p_rate, 0) / (100 + coalesce(p_rate, 0)), 2)
      when p_inclusive
        then 2 * round(p_amount * coalesce(p_rate, 0) / (2 * (100 + coalesce(p_rate, 0))), 2)
      when p_supply = 'inter'
        then round(p_amount * coalesce(p_rate, 0) / 100, 2)
      else 2 * round(p_amount * coalesce(p_rate, 0) / 200, 2)
    end as tax
  ) t;
$$;

revoke all on function private.line_gst(numeric, numeric, text, boolean) from public;
grant execute on function private.line_gst(numeric, numeric, text, boolean) to authenticated;

-- ─── New customer bills: price includes GST ──────────────────────────────

CREATE OR REPLACE FUNCTION public.create_invoice(p_customer_id uuid, p_is_draft boolean, p_issue_date date, p_due_date date, p_overall_discount_type text, p_overall_discount_value numeric, p_notes text, p_items jsonb, p_payments jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_user uuid := auth.uid();
  v_otype text := coalesce(nullif(p_overall_discount_type, ''), 'percent');
  v_ovalue numeric := round(coalesce(p_overall_discount_value, 0), 2);
  v_item jsonb;
  v_pre jsonb := '[]'::jsonb;
  v_nets numeric[] := '{}';
  v_shares numeric[];
  v_idx int := 0;
  v_qty numeric;
  v_price numeric;
  v_dtype text;
  v_dvalue numeric;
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
  v_payment jsonb;
  v_method text;
  v_amount numeric;
  v_count int := 0;
  v_paid numeric;
  -- New bills: the selling price includes GST (MRP style)
  v_inclusive boolean := true;
begin
  if not public.is_app_admin() then
    raise exception 'Not authorised';
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Add at least one item to the bill.';
  end if;

  if v_otype not in ('percent', 'amount') then
    raise exception 'Overall discount type must be %% or ₹.';
  end if;
  if v_ovalue < 0 then
    raise exception 'Overall discount cannot be negative.';
  end if;
  if v_otype = 'percent' and v_ovalue > 100 then
    raise exception 'Overall discount must be between 0 and 100%%.';
  end if;

  -- Payments: validate before anything is written
  if p_payments is null then
    p_payments := '[]'::jsonb;
  end if;
  if jsonb_typeof(p_payments) <> 'array' then
    raise exception 'Payments must be a list.';
  end if;
  for v_payment in select * from jsonb_array_elements(p_payments)
  loop
    v_method := lower(trim(coalesce(v_payment->>'method', '')));
    v_amount := round(coalesce((v_payment->>'amount')::numeric, 0), 2);
    if v_method not in ('cash', 'upi') then
      raise exception 'Payment method must be Cash or UPI.';
    end if;
    if v_amount < 0 then
      raise exception 'Payment amounts cannot be negative.';
    end if;
    if v_amount > 0 then
      v_count := v_count + 1;
    end if;
  end loop;
  if p_is_draft and v_count > 0 then
    raise exception 'A draft invoice cannot have a payment.';
  end if;

  if not exists (select 1 from customers where id = p_customer_id) then
    raise exception 'Customer not found.';
  end if;

  -- CGST + SGST within the shop's state, IGST across states (as before)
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

  -- Pass 1: validate each line and work out its own discount
  for v_item in select * from jsonb_array_elements(p_items)
  loop
    v_qty := (v_item->>'quantity')::numeric;
    v_price := (v_item->>'unit_price')::numeric;
    v_dtype := coalesce(nullif(v_item->>'discount_type', ''), 'percent');
    v_dvalue := case when v_dtype = 'amount'
                     then coalesce((v_item->>'discount_amount')::numeric, 0)
                     else coalesce((v_item->>'discount_percentage')::numeric, 0) end;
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

    -- GST rate: a product line always uses the product's own setting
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

    v_gross := round(v_qty * v_price, 2);
    v_line_disc := private.line_discount(v_gross, v_dtype, v_dvalue, 'Item "' || trim(v_item->>'description') || '"');
    v_net := v_gross - v_line_disc;
    v_nets := v_nets || v_net;

    v_pre := v_pre || jsonb_build_object(
      'product_id', nullif(v_item->>'product_id', ''),
      'hsn_sac', v_hsn,
      'description', trim(v_item->>'description'),
      'quantity', v_qty,
      'unit_price', v_price,
      'tax_rate', v_tax_rate,
      'discount_type', v_dtype,
      'discount_percentage', case when v_dtype = 'amount' then private.discount_pct(v_gross, v_line_disc) else v_dvalue end,
      'discount_amount', v_line_disc,
      'net', v_net
    );
  end loop;

  -- Overall discount: ₹ is split across the lines; % applies to each line
  if v_otype = 'amount' then
    v_shares := private.allocate_discount(v_nets, v_ovalue);
  end if;

  -- Pass 2: overall share, GST and totals
  for v_item in select * from jsonb_array_elements(v_pre)
  loop
    v_idx := v_idx + 1;
    v_net := (v_item->>'net')::numeric;
    v_share := case when v_otype = 'amount' then v_shares[v_idx]
                    else round(v_net * v_ovalue / 100, 2) end;
    v_tax_rate := (v_item->>'tax_rate')::numeric;
    select g.taxable, g.tax into v_taxable, v_tax
      from private.line_gst(v_net - v_share, v_tax_rate, v_supply_type, v_inclusive) g;
    v_line_total := v_taxable + v_tax;

    v_subtotal := v_subtotal + v_net;
    v_overall_disc := v_overall_disc + v_share;
    v_tax_total := v_tax_total + v_tax;
    v_total := v_total + v_line_total;

    v_lines := v_lines || ((v_item - 'net') || jsonb_build_object('tax_amount', v_tax, 'total_amount', v_line_total));
  end loop;

  if p_is_draft then
    v_status := 'draft';
  elsif v_total <= 0 then
    -- Nothing to pay (e.g. a 100% discount): the bill is settled, not due
    v_status := 'paid';
  else
    v_status := 'due';
  end if;

  v_invoice_number := public.next_invoice_number(p_issue_date, p_is_draft);

  insert into invoices (
    invoice_number, customer_id, status, issue_date, due_date,
    subtotal, tax_amount, discount_amount, total_amount, amount_paid,
    notes, created_by, place_of_supply, supply_type,
    overall_discount_type, overall_discount_value, prices_include_gst
  ) values (
    v_invoice_number, p_customer_id, v_status::invoice_status, p_issue_date, p_due_date,
    v_subtotal, v_tax_total, v_overall_disc, v_total, 0,
    nullif(p_notes, ''), v_user, coalesce(v_customer_state, v_shop_state), v_supply_type,
    v_otype, case when v_ovalue > 0 then v_ovalue else null end, v_inclusive
  )
  returning id into v_invoice_id;

  insert into invoice_items (
    invoice_id, product_id, hsn_sac, description, quantity, unit_price,
    tax_rate, tax_amount, discount_type, discount_percentage, discount_amount, total_amount
  )
  select
    v_invoice_id, (l->>'product_id')::uuid, l->>'hsn_sac', l->>'description',
    (l->>'quantity')::numeric, (l->>'unit_price')::numeric,
    (l->>'tax_rate')::numeric, (l->>'tax_amount')::numeric,
    l->>'discount_type', (l->>'discount_percentage')::numeric, (l->>'discount_amount')::numeric,
    (l->>'total_amount')::numeric
  from jsonb_array_elements(v_lines) with ordinality as x(l, n)
  order by n;

  -- Deduct stock (as before): one locked, conditional update per product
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

  -- Payments (as before): one row per method through record_payment()
  select coalesce(sum(round(coalesce((e->>'amount')::numeric, 0), 2)), 0)
    into v_paid from jsonb_array_elements(p_payments) e;
  if v_paid > v_total then
    raise exception 'Payments (%) cannot exceed the invoice total (%).', v_paid, v_total;
  end if;

  for v_payment in select * from jsonb_array_elements(p_payments)
  loop
    v_method := lower(trim(v_payment->>'method'));
    v_amount := round(coalesce((v_payment->>'amount')::numeric, 0), 2);
    continue when v_amount = 0;

    perform public.record_payment(
      v_invoice_id, v_amount, v_method, p_issue_date,
      'Initial payment for Invoice #' || v_invoice_number ||
        case when v_count > 1 then ' (' || upper(v_method) || ')' else '' end
    );
  end loop;

  select status::text, amount_paid into v_status, v_paid
    from invoices where id = v_invoice_id;

  return jsonb_build_object(
    'id', v_invoice_id,
    'invoice_number', v_invoice_number,
    'total_amount', v_total,
    'status', v_status,
    'amount_paid', v_paid
  );
end;
$function$;

-- ─── Editing a bill keeps the maths it was made with ────────────────────

CREATE OR REPLACE FUNCTION public.edit_invoice(p_invoice_id uuid, p_due_date date, p_notes text, p_items jsonb, p_overall_discount_type text, p_overall_discount_value numeric, p_refund_method text, p_note text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_inv record;
  v_supply text;
  v_otype text := coalesce(nullif(p_overall_discount_type, ''), 'percent');
  v_ovalue numeric := round(coalesce(p_overall_discount_value, 0), 2);
  v_item jsonb;
  v_old record;
  v_line_product record;
  v_idx int := 0;
  v_qty numeric; v_price numeric; v_dtype text; v_dvalue numeric; v_rate numeric;
  v_gross numeric; v_ldisc numeric; v_net numeric; v_share numeric; v_taxable numeric; v_tax numeric; v_total numeric;
  v_subtotal numeric := 0; v_overall numeric := 0; v_tax_total numeric := 0; v_grand numeric := 0;
  v_pid uuid; v_hsn text;
  v_pre jsonb := '[]'::jsonb;
  v_nets numeric[] := '{}';
  v_shares numeric[];
  v_lines jsonb := '[]'::jsonb;
  v_stock record;
  v_product record;
  v_before jsonb;
  v_after jsonb;
  v_excess numeric := 0;
  v_paid numeric;
  v_status text;
  v_method text := nullif(lower(trim(coalesce(p_refund_method, ''))), '');
  v_kind text;
begin
  if not public.is_app_admin() then
    raise exception 'Not authorised';
  end if;

  select * into v_inv from invoices where id = p_invoice_id for update;
  if not found then
    raise exception 'Invoice not found.';
  end if;
  if v_inv.status::text = 'draft' then
    raise exception 'This is a draft: open it with "Make bill" to change it.';
  end if;
  if v_inv.status::text = 'cancelled' then
    raise exception 'A cancelled invoice cannot be edited.';
  end if;
  if p_due_date is null then
    raise exception 'Enter the due date.';
  end if;
  if v_otype not in ('percent', 'amount') then
    raise exception 'Overall discount type must be %% or ₹.';
  end if;
  if v_ovalue < 0 then
    raise exception 'Overall discount cannot be negative.';
  end if;
  if v_otype = 'percent' and v_ovalue > 100 then
    raise exception 'Overall discount must be between 0 and 100%%.';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'A bill needs at least one item.';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_items) l
     where nullif(l->>'item_id', '') is not null
       and not exists (select 1 from invoice_items i where i.id = (l->>'item_id')::uuid and i.invoice_id = p_invoice_id)
  ) then
    raise exception 'A line does not belong to this invoice.';
  end if;
  if (select count(*) - count(distinct l->>'item_id') from jsonb_array_elements(p_items) l where nullif(l->>'item_id', '') is not null) > 0 then
    raise exception 'A line appears twice in the edit.';
  end if;

  v_supply := case when v_inv.supply_type = 'inter' then 'inter' else 'intra' end;
  v_before := private.sales_invoice_snapshot(p_invoice_id);

  -- Pass 1: validate and work out each line's own discount
  for v_item in select * from jsonb_array_elements(p_items)
  loop
    v_qty := (v_item->>'quantity')::numeric;
    v_price := (v_item->>'unit_price')::numeric;
    v_dtype := coalesce(nullif(v_item->>'discount_type', ''), 'percent');
    v_dvalue := case when v_dtype = 'amount'
                     then coalesce((v_item->>'discount_amount')::numeric, 0)
                     else coalesce((v_item->>'discount_percentage')::numeric, 0) end;

    if coalesce(trim(v_item->>'description'), '') = '' then
      raise exception 'Every item needs a description.';
    end if;
    if v_qty is null or v_qty <= 0 then
      raise exception 'Quantity for "%" must be greater than 0.', v_item->>'description';
    end if;
    if v_price is null or v_price < 0 then
      raise exception 'Price for "%" cannot be negative.', v_item->>'description';
    end if;

    v_pid := null; v_hsn := null;
    if nullif(v_item->>'item_id', '') is not null then
      select product_id, hsn_sac, tax_rate into v_old from invoice_items where id = (v_item->>'item_id')::uuid;
      v_pid := v_old.product_id; v_hsn := v_old.hsn_sac;
      if v_pid is not null then
        v_rate := v_old.tax_rate;   -- billed rate is kept for a product line
      else
        v_rate := coalesce((v_item->>'tax_rate')::numeric, v_old.tax_rate, 0);
      end if;
    elsif nullif(v_item->>'product_id', '') is not null then
      select id, gst_applicable, tax_rate, hsn_sac into v_line_product
        from products where id = (v_item->>'product_id')::uuid;
      if not found then
        raise exception 'A product on this bill no longer exists.';
      end if;
      v_pid := v_line_product.id; v_hsn := v_line_product.hsn_sac;
      v_rate := case when v_line_product.gst_applicable then v_line_product.tax_rate else 0 end;
    else
      v_rate := coalesce((v_item->>'tax_rate')::numeric, 0);
    end if;
    if not private.valid_gst_rate(v_rate) then
      raise exception 'GST rate for "%" must be between 0 and 100%% (up to 2 decimals).', v_item->>'description';
    end if;

    v_gross := round(v_qty * v_price, 2);
    v_ldisc := private.line_discount(v_gross, v_dtype, v_dvalue, 'Item "' || trim(v_item->>'description') || '"');
    v_net := v_gross - v_ldisc;
    v_nets := v_nets || v_net;

    v_pre := v_pre || jsonb_build_object(
      'item_id', nullif(v_item->>'item_id', ''),
      'product_id', v_pid,
      'hsn_sac', v_hsn,
      'description', trim(v_item->>'description'),
      'quantity', v_qty,
      'unit_price', v_price,
      'tax_rate', v_rate,
      'discount_type', v_dtype,
      'discount_percentage', case when v_dtype = 'amount' then private.discount_pct(v_gross, v_ldisc) else v_dvalue end,
      'discount_amount', v_ldisc,
      'net', v_net
    );
  end loop;

  if v_otype = 'amount' then
    v_shares := private.allocate_discount(v_nets, v_ovalue);
  end if;

  -- Pass 2: overall share, GST and totals (same maths as create_invoice)
  for v_item in select * from jsonb_array_elements(v_pre)
  loop
    v_idx := v_idx + 1;
    v_net := (v_item->>'net')::numeric;
    v_share := case when v_otype = 'amount' then v_shares[v_idx] else round(v_net * v_ovalue / 100, 2) end;
    v_rate := (v_item->>'tax_rate')::numeric;
    -- same maths the bill was made with: GST on top (older bills) or inside the price
    select g.taxable, g.tax into v_taxable, v_tax
      from private.line_gst(v_net - v_share, v_rate, v_supply, coalesce(v_inv.prices_include_gst, false)) g;
    v_total := v_taxable + v_tax;

    v_subtotal := v_subtotal + v_net;
    v_overall := v_overall + v_share;
    v_tax_total := v_tax_total + v_tax;
    v_grand := v_grand + v_total;

    v_lines := v_lines || ((v_item - 'net') || jsonb_build_object('tax_amount', v_tax, 'total_amount', v_total));
  end loop;

  if v_grand <= 0 then
    raise exception 'The bill total must be greater than 0.';
  end if;

  perform set_config('app.invoice_edit', 'on', true);
  perform set_config('app.price_correction', 'on', true);

  -- Stock: only the difference per product (more sold → deduct, less → return)
  for v_stock in
    select product_id, sum(new_qty) - sum(old_qty) as delta from (
      select (l->>'product_id')::uuid as product_id, (l->>'quantity')::numeric as new_qty, 0::numeric as old_qty
        from jsonb_array_elements(v_lines) l where l->>'product_id' is not null
      union all
      select product_id, 0, quantity from invoice_items where invoice_id = p_invoice_id and product_id is not null
    ) x group by product_id having sum(new_qty) - sum(old_qty) <> 0 order by product_id
  loop
    select id, name, stock_quantity, is_active into v_product from products where id = v_stock.product_id for update;
    if not found then
      raise exception 'A product on this bill no longer exists.';
    end if;
    if v_stock.delta > 0 then
      if not v_product.is_active then
        raise exception 'Product "%" is no longer active.', v_product.name;
      end if;
      if v_product.stock_quantity < v_stock.delta then
        raise exception 'Insufficient stock for "%". Extra requested: %, Available: %.',
          v_product.name, v_stock.delta, v_product.stock_quantity;
      end if;
    end if;
    update products set stock_quantity = v_product.stock_quantity - v_stock.delta where id = v_stock.product_id;
    insert into stock_movements (
      product_id, movement_type, quantity, quantity_before, quantity_after,
      reference_id, reference_type, notes, created_by
    ) values (
      v_stock.product_id,
      case when v_stock.delta > 0 then 'sale' else 'return' end::stock_movement_type,
      -v_stock.delta, v_product.stock_quantity, v_product.stock_quantity - v_stock.delta,
      p_invoice_id, 'invoice_edit',
      'Invoice #' || v_inv.invoice_number || ' edited: ' ||
        case when v_stock.delta > 0 then 'sold ' || v_stock.delta || ' more' else 'returned ' || -v_stock.delta end,
      auth.uid()
    );
  end loop;

  -- Lines: remove, update, add
  delete from invoice_items
   where invoice_id = p_invoice_id
     and id not in (select (l->>'item_id')::uuid from jsonb_array_elements(v_lines) l where l->>'item_id' is not null);

  update invoice_items i
     set description = l->>'description', quantity = (l->>'quantity')::numeric,
         unit_price = (l->>'unit_price')::numeric, tax_rate = (l->>'tax_rate')::numeric,
         tax_amount = (l->>'tax_amount')::numeric, discount_type = l->>'discount_type',
         discount_percentage = (l->>'discount_percentage')::numeric,
         discount_amount = (l->>'discount_amount')::numeric, total_amount = (l->>'total_amount')::numeric
    from jsonb_array_elements(v_lines) l
   where l->>'item_id' is not null and i.id = (l->>'item_id')::uuid;

  insert into invoice_items (
    invoice_id, product_id, hsn_sac, description, quantity, unit_price,
    tax_rate, tax_amount, discount_type, discount_percentage, discount_amount, total_amount
  )
  select p_invoice_id, (l->>'product_id')::uuid, l->>'hsn_sac', l->>'description',
         (l->>'quantity')::numeric, (l->>'unit_price')::numeric,
         (l->>'tax_rate')::numeric, (l->>'tax_amount')::numeric,
         l->>'discount_type', (l->>'discount_percentage')::numeric, (l->>'discount_amount')::numeric,
         (l->>'total_amount')::numeric
    from jsonb_array_elements(v_lines) with ordinality as x(l, n)
   where l->>'item_id' is null
   order by n;

  -- Payments stay. Paid more than the new total → refund the difference.
  v_paid := v_inv.amount_paid;
  if v_paid > v_grand then
    v_excess := v_paid - v_grand;
    if v_method is null or v_method not in ('cash', 'upi', 'bank_transfer') then
      raise exception 'The customer has paid % but the edited total is %. Choose how the extra % is refunded (Cash, UPI or Bank).',
        v_paid, v_grand, v_excess;
    end if;
    v_kind := case v_method when 'cash' then 'cash' when 'upi' then 'upi' else 'bank' end;
    if not exists (select 1 from finance_default_accounts where kind = v_kind and effective_from <= now()) then
      raise exception 'There is no default % account to refund from.', initcap(v_kind);
    end if;
    insert into customer_refunds (invoice_id, amount, payment_method, note)
    values (p_invoice_id, v_excess, v_method, 'Excess after invoice edit');
    v_paid := v_grand;
  end if;
  v_status := case when v_paid >= v_grand then 'paid' when v_paid > 0 then 'partially_paid' else 'due' end;

  update invoices
     set subtotal = v_subtotal, discount_amount = v_overall, tax_amount = v_tax_total,
         total_amount = v_grand, amount_paid = v_paid, status = v_status::invoice_status,
         due_date = p_due_date, notes = nullif(p_notes, ''),
         overall_discount_type = v_otype, overall_discount_value = case when v_ovalue > 0 then v_ovalue else null end
   where id = p_invoice_id;

  v_after := private.sales_invoice_snapshot(p_invoice_id);
  insert into invoice_edit_history (entity_type, entity_id, document_number, note, before, after, summary)
  values ('sales_invoice', p_invoice_id, v_inv.invoice_number, nullif(trim(coalesce(p_note, '')), ''), v_before, v_after,
          private.edit_summary(v_before, v_after, 'total_amount', 'unit_price') || jsonb_build_object('refund', v_excess));

  perform private.price_log_write('sales_invoice', p_invoice_id, 'total', v_inv.invoice_number || ' · invoice edited',
    v_inv.total_amount, v_grand,
    jsonb_build_object('source', 'invoice edit', 'tax_before', v_inv.tax_amount, 'tax_after', v_tax_total,
                       'paid_before', v_inv.amount_paid, 'paid_after', v_paid, 'refund', v_excess,
                       'status_before', v_inv.status, 'status_after', v_status,
                       'lines_before', jsonb_array_length(v_before->'items'), 'lines_after', jsonb_array_length(v_after->'items')),
    p_note);

  perform set_config('app.price_correction', 'off', true);
  perform set_config('app.invoice_edit', 'off', true);

  return jsonb_build_object('total_amount', v_grand, 'tax_amount', v_tax_total, 'amount_paid', v_paid,
                            'amount_due', v_grand - v_paid, 'refund', v_excess, 'status', v_status);
end;
$function$;

-- ─── Price corrections keep the maths the bill was made with ────────────

CREATE OR REPLACE FUNCTION public.correct_invoice_prices(p_invoice_id uuid, p_lines jsonb, p_refund_method text, p_note text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_inv record;
  v_item record;
  v_line jsonb;
  v_pct numeric;
  v_supply text;
  v_price numeric; v_dp numeric; v_dtype text; v_old_share numeric;
  v_gross numeric; v_ldisc numeric; v_net numeric; v_share numeric; v_taxable numeric; v_tax numeric; v_total numeric;
  v_subtotal numeric := 0; v_disc_total numeric := 0; v_tax_total numeric := 0; v_grand numeric := 0;
  v_changed int := 0;
  v_excess numeric := 0;
  v_paid numeric;
  v_status text;
  v_method text := nullif(lower(trim(coalesce(p_refund_method, ''))), '');
  v_kind text;
  v_label text;
begin
  if not public.is_app_admin() then
    raise exception 'Not authorised';
  end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 then
    raise exception 'Choose at least one line to correct.';
  end if;

  select id, invoice_number, status::text as status, subtotal, discount_amount, tax_amount,
         total_amount, amount_paid, supply_type, overall_discount_type, overall_discount_value,
         coalesce(prices_include_gst, false) as prices_include_gst
    into v_inv from invoices where id = p_invoice_id for update;
  if not found then
    raise exception 'Invoice not found.';
  end if;
  if v_inv.status = 'draft' then
    raise exception 'This is a draft: open it and change the prices before confirming it.';
  end if;
  if v_inv.status = 'cancelled' then
    raise exception 'A cancelled invoice cannot be corrected.';
  end if;

  v_supply := case when v_inv.supply_type = 'inter' then 'inter' else 'intra' end;
  v_pct := case
    when v_inv.overall_discount_type = 'percent' and v_inv.overall_discount_value is not null
      then v_inv.overall_discount_value
    when coalesce(v_inv.subtotal, 0) > 0 then coalesce(v_inv.discount_amount, 0) / v_inv.subtotal * 100
    else 0 end;

  -- every line in p_lines must belong to this invoice
  if exists (
    select 1 from jsonb_array_elements(p_lines) l
     where not exists (select 1 from invoice_items i where i.id = (l->>'item_id')::uuid and i.invoice_id = p_invoice_id)
  ) then
    raise exception 'A line does not belong to this invoice.';
  end if;

  perform set_config('app.price_correction', 'on', true);

  for v_item in
    select * from invoice_items where invoice_id = p_invoice_id order by created_at, id for update
  loop
    v_line := (select l from jsonb_array_elements(p_lines) l where (l->>'item_id')::uuid = v_item.id limit 1);
    v_gross := round(v_item.quantity * v_item.unit_price, 2);
    v_net := v_gross - coalesce(v_item.discount_amount, 0);
    -- the line's amount after the overall discount: its total when the price
    -- includes GST, otherwise its total less GST
    v_old_share := v_net - case when v_inv.prices_include_gst then v_item.total_amount
                                else v_item.total_amount - coalesce(v_item.tax_amount, 0) end;

    if v_line is null then
      -- unchanged line: keep its stored amounts
      v_subtotal := v_subtotal + v_net;
      v_disc_total := v_disc_total + v_old_share;
      v_tax_total := v_tax_total + coalesce(v_item.tax_amount, 0);
      v_grand := v_grand + v_item.total_amount;
      continue;
    end if;

    v_dtype := coalesce(v_item.discount_type, 'percent');
    v_price := round(coalesce((v_line->>'unit_price')::numeric, v_item.unit_price), 2);
    if v_price < 0 then
      raise exception 'Price for "%" cannot be negative.', v_item.description;
    end if;

    v_gross := round(v_item.quantity * v_price, 2);
    if v_dtype = 'amount' then
      v_ldisc := private.line_discount(v_gross, 'amount',
        coalesce((v_line->>'discount_amount')::numeric, v_item.discount_amount), 'Item "' || v_item.description || '"');
      v_dp := private.discount_pct(v_gross, v_ldisc);
    else
      v_dp := coalesce((v_line->>'discount_percentage')::numeric, v_item.discount_percentage, 0);
      v_ldisc := private.line_discount(v_gross, 'percent', v_dp, 'Item "' || v_item.description || '"');
    end if;
    v_net := v_gross - v_ldisc;
    v_share := case when v_inv.overall_discount_type = 'amount'
                    then least(v_old_share, v_net)
                    else round(v_net * v_pct / 100, 2) end;
    select g.taxable, g.tax into v_taxable, v_tax
      from private.line_gst(v_net - v_share, coalesce(v_item.tax_rate, 0), v_supply, v_inv.prices_include_gst) g;
    v_total := v_taxable + v_tax;

    v_subtotal := v_subtotal + v_net;
    v_disc_total := v_disc_total + v_share;
    v_tax_total := v_tax_total + v_tax;
    v_grand := v_grand + v_total;

    if v_price <> v_item.unit_price
       or (v_dtype = 'amount' and v_ldisc <> coalesce(v_item.discount_amount, 0))
       or (v_dtype <> 'amount' and v_dp <> coalesce(v_item.discount_percentage, 0)) then
      v_changed := v_changed + 1;
      v_label := v_inv.invoice_number || ' · ' || v_item.description;
      update invoice_items
         set unit_price = v_price, discount_percentage = v_dp, discount_amount = v_ldisc,
             tax_amount = v_tax, total_amount = v_total
       where id = v_item.id;
      if v_price <> v_item.unit_price then
        perform private.price_log_write('sales_invoice', p_invoice_id, 'unit_price', v_label, v_item.unit_price, v_price,
          jsonb_build_object('item_id', v_item.id, 'quantity', v_item.quantity,
                             'line_total_before', v_item.total_amount, 'line_total_after', v_total), p_note);
      end if;
      if v_dtype = 'amount' and v_ldisc <> coalesce(v_item.discount_amount, 0) then
        perform private.price_log_write('sales_invoice', p_invoice_id, 'discount_amount', v_label, v_item.discount_amount, v_ldisc,
          jsonb_build_object('item_id', v_item.id, 'line_total_before', v_item.total_amount, 'line_total_after', v_total), p_note);
      elsif v_dtype <> 'amount' and v_dp <> coalesce(v_item.discount_percentage, 0) then
        perform private.price_log_write('sales_invoice', p_invoice_id, 'discount_percentage', v_label, v_item.discount_percentage, v_dp,
          jsonb_build_object('item_id', v_item.id, 'line_total_before', v_item.total_amount, 'line_total_after', v_total), p_note);
      end if;
    end if;
  end loop;

  if v_changed = 0 then
    raise exception 'Nothing to change: the prices are the same.';
  end if;
  if v_grand <= 0 then
    raise exception 'The corrected invoice total must be greater than 0.';
  end if;

  -- Payments stay as they are. If the customer has paid more than the new
  -- total, the difference is refunded and recorded.
  v_paid := v_inv.amount_paid;
  if v_paid > v_grand then
    v_excess := v_paid - v_grand;
    if v_method is null or v_method not in ('cash', 'upi', 'bank_transfer') then
      raise exception 'The customer has paid % but the corrected total is %. Choose how the extra % is refunded (Cash, UPI or Bank).',
        v_paid, v_grand, v_excess;
    end if;
    v_kind := case v_method when 'cash' then 'cash' when 'upi' then 'upi' else 'bank' end;
    if not exists (select 1 from finance_default_accounts where kind = v_kind and effective_from <= now()) then
      raise exception 'There is no default % account to refund from.', initcap(v_kind);
    end if;
    insert into customer_refunds (invoice_id, amount, payment_method, note)
    values (p_invoice_id, v_excess, v_method, 'Excess after price correction');
    v_paid := v_grand;
  end if;
  v_status := case when v_paid >= v_grand then 'paid' when v_paid > 0 then 'partially_paid' else 'due' end;

  update invoices
     set subtotal = v_subtotal, discount_amount = v_disc_total, tax_amount = v_tax_total,
         total_amount = v_grand, amount_paid = v_paid, status = v_status::invoice_status,
         overall_discount_value = case when overall_discount_type = 'amount' and overall_discount_value is not null
                                       then v_disc_total else overall_discount_value end,
         price_corrected_at = now()
   where id = p_invoice_id;

  perform private.price_log_write('sales_invoice', p_invoice_id, 'total', v_inv.invoice_number || ' · invoice total',
    v_inv.total_amount, v_grand,
    jsonb_build_object('tax_before', v_inv.tax_amount, 'tax_after', v_tax_total,
                       'paid_before', v_inv.amount_paid, 'paid_after', v_paid, 'refund', v_excess,
                       'status_before', v_inv.status, 'status_after', v_status), p_note);

  perform set_config('app.price_correction', 'off', true);

  return jsonb_build_object('total_amount', v_grand, 'tax_amount', v_tax_total, 'amount_paid', v_paid,
                            'amount_due', v_grand - v_paid, 'refund', v_excess, 'status', v_status);
end;
$function$;

revoke all on function public.create_invoice(uuid, boolean, date, date, text, numeric, text, jsonb, jsonb) from public, anon;
grant execute on function public.create_invoice(uuid, boolean, date, date, text, numeric, text, jsonb, jsonb) to authenticated;
revoke all on function public.edit_invoice(uuid, date, text, jsonb, text, numeric, text, text) from public, anon;
grant execute on function public.edit_invoice(uuid, date, text, jsonb, text, numeric, text, text) to authenticated;
revoke all on function public.correct_invoice_prices(uuid, jsonb, text, text) from public, anon;
grant execute on function public.correct_invoice_prices(uuid, jsonb, text, text) to authenticated;

-- ─── Sales returns from a bill whose price includes GST ──────────────────
-- The returned units are worth their share of what the customer paid for
-- the line; the GST inside that is taken out the same way as on the bill.
-- (Bills with GST on top keep the earlier valuation exactly.) As before,
-- the last units returned take exactly what is left of the line.

create or replace function private.sales_return_line_value(
  p_line_qty numeric, p_line_taxable numeric, p_line_tax numeric, p_rate numeric, p_supply text,
  p_returned_qty numeric, p_returned_taxable numeric, p_returned_tax numeric, p_qty numeric,
  p_inclusive boolean
)
returns table(taxable numeric, tax numeric)
language sql
immutable
set search_path = ''
as $$
  select v.taxable, v.tax
    from private.return_line_value(p_line_qty, p_line_taxable, p_line_tax, p_rate, p_supply,
                                   p_returned_qty, p_returned_taxable, p_returned_tax, p_qty) v
   where not coalesce(p_inclusive, false)
  union all
  select p_line_taxable - p_returned_taxable, p_line_tax - p_returned_tax
   where coalesce(p_inclusive, false) and p_qty = p_line_qty - p_returned_qty
  union all
  select g.taxable, g.tax
    from private.line_gst(round((p_line_taxable + p_line_tax) * p_qty / p_line_qty, 2), p_rate, p_supply, true) g
   where coalesce(p_inclusive, false) and p_qty <> p_line_qty - p_returned_qty;
$$;

revoke all on function private.sales_return_line_value(numeric, numeric, numeric, numeric, text, numeric, numeric, numeric, numeric, boolean) from public;
grant execute on function private.sales_return_line_value(numeric, numeric, numeric, numeric, text, numeric, numeric, numeric, numeric, boolean) to authenticated;

CREATE OR REPLACE FUNCTION public.create_sales_return(p_invoice_id uuid, p_return_date date, p_items jsonb, p_refund_method text, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_inv record;
  v_item jsonb;
  v_line record;
  v_ret record;
  v_val record;
  v_qty numeric;
  v_taxable numeric := 0; v_tax numeric := 0; v_total numeric;
  v_lines jsonb := '[]'::jsonb;
  v_applied numeric; v_refund numeric;
  v_method text := nullif(lower(trim(coalesce(p_refund_method, ''))), '');
  v_kind text;
  v_return_id uuid;
  v_number text;
  v_seq integer;
  v_stock record;
  v_product record;
  v_paid numeric;
  v_status text;
begin
  if not public.is_app_admin() then
    raise exception 'Not authorised';
  end if;

  select * into v_inv from invoices where id = p_invoice_id for update;
  if not found then
    raise exception 'Invoice not found.';
  end if;
  if v_inv.status::text in ('draft', 'cancelled') then
    raise exception 'Only a confirmed invoice can have a return (this one is %).', v_inv.status;
  end if;
  if p_return_date is null or p_return_date < v_inv.issue_date then
    raise exception 'The return date cannot be before the invoice date (%).', to_char(v_inv.issue_date, 'DD Mon YYYY');
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Choose at least one item to return.';
  end if;
  if (select count(*) - count(distinct l->>'invoice_item_id') from jsonb_array_elements(p_items) l) > 0 then
    raise exception 'An item appears twice in the return.';
  end if;

  for v_item in select * from jsonb_array_elements(p_items)
  loop
    v_qty := (v_item->>'quantity')::numeric;
    select * into v_line from invoice_items
     where id = nullif(v_item->>'invoice_item_id', '')::uuid and invoice_id = p_invoice_id for update;
    if not found then
      raise exception 'An item does not belong to this invoice.';
    end if;
    if v_qty is null or v_qty <= 0 then
      raise exception 'Return quantity for "%" must be greater than 0.', v_line.description;
    end if;
    if v_qty <> round(v_qty, 2) then
      raise exception 'Return quantity for "%" can have at most 2 decimals.', v_line.description;
    end if;
    select coalesce(sum(quantity), 0) as qty, coalesce(sum(taxable_amount), 0) as taxable, coalesce(sum(tax_amount), 0) as tax
      into v_ret from sales_return_items where invoice_item_id = v_line.id;
    if v_qty > v_line.quantity - v_ret.qty then
      raise exception 'Only % of "%" can still be returned (sold %, already returned %).',
        trim_scale(v_line.quantity - v_ret.qty), v_line.description, trim_scale(v_line.quantity), trim_scale(v_ret.qty);
    end if;
    select * into v_val from private.sales_return_line_value(
      v_line.quantity, v_line.total_amount - coalesce(v_line.tax_amount, 0), coalesce(v_line.tax_amount, 0),
      coalesce(v_line.tax_rate, 0), case when v_inv.supply_type = 'inter' then 'inter' else 'intra' end,
      v_ret.qty, v_ret.taxable, v_ret.tax, v_qty, coalesce(v_inv.prices_include_gst, false));
    v_taxable := v_taxable + v_val.taxable;
    v_tax := v_tax + v_val.tax;
    v_lines := v_lines || jsonb_build_object(
      'invoice_item_id', v_line.id, 'product_id', v_line.product_id, 'description', v_line.description,
      'quantity', v_qty, 'unit_value', round(v_val.taxable / v_qty, 4),
      'taxable_amount', v_val.taxable, 'tax_rate', coalesce(v_line.tax_rate, 0),
      'tax_amount', v_val.tax, 'total_amount', v_val.taxable + v_val.tax);
  end loop;

  v_total := v_taxable + v_tax;
  if v_total <= 0 then
    raise exception 'The returned items have no value.';
  end if;

  -- First reduce what is still owed on the bill, refund the rest
  v_applied := least(v_total, greatest(v_inv.total_amount - v_inv.amount_paid, 0));
  v_refund := v_total - v_applied;
  if v_refund > 0 then
    if v_method is null or v_method not in ('cash', 'upi', 'bank_transfer') then
      raise exception 'This return is worth % but only % is still owed on the bill. Choose how the % is refunded (Cash, UPI or Bank).',
        v_total, v_applied, v_refund;
    end if;
    v_kind := case v_method when 'cash' then 'cash' when 'upi' then 'upi' else 'bank' end;
    if not exists (select 1 from finance_default_accounts where kind = v_kind and effective_from <= now()) then
      raise exception 'There is no default % account to refund from.', initcap(v_kind);
    end if;
  end if;

  update return_sequences set last_number = last_number + 1 where kind = 'sales' returning last_number into v_seq;
  v_number := 'SR-' || lpad(v_seq::text, 4, '0');

  perform set_config('app.returns_rpc', 'on', true);
  insert into sales_returns (return_number, invoice_id, customer_id, return_date, reason, taxable_amount, tax_amount,
                             total_amount, applied_to_due, refund_amount, refund_method)
  values (v_number, p_invoice_id, v_inv.customer_id, p_return_date, nullif(trim(coalesce(p_reason, '')), ''),
          v_taxable, v_tax, v_total, v_applied, v_refund, case when v_refund > 0 then v_method end)
  returning id into v_return_id;

  insert into sales_return_items (return_id, invoice_item_id, product_id, description, quantity, unit_value,
                                  taxable_amount, tax_rate, tax_amount, total_amount)
  select v_return_id, (l->>'invoice_item_id')::uuid, (l->>'product_id')::uuid, l->>'description',
         (l->>'quantity')::numeric, (l->>'unit_value')::numeric, (l->>'taxable_amount')::numeric,
         (l->>'tax_rate')::numeric, (l->>'tax_amount')::numeric, (l->>'total_amount')::numeric
    from jsonb_array_elements(v_lines) l;
  perform set_config('app.returns_rpc', 'off', true);

  -- Returned goods go back into stock (one movement per product)
  for v_stock in
    select (l->>'product_id')::uuid as product_id, sum((l->>'quantity')::numeric) as qty
      from jsonb_array_elements(v_lines) l where l->>'product_id' is not null
     group by 1 order by 1
  loop
    select id, stock_quantity into v_product from products where id = v_stock.product_id for update;
    if found then
      update products set stock_quantity = v_product.stock_quantity + v_stock.qty where id = v_stock.product_id;
      insert into stock_movements (product_id, movement_type, quantity, quantity_before, quantity_after,
                                   reference_id, reference_type, notes, created_by)
      values (v_stock.product_id, 'return'::stock_movement_type, v_stock.qty,
              v_product.stock_quantity, v_product.stock_quantity + v_stock.qty,
              v_return_id, 'sales_return', 'Sales return ' || v_number || ' (invoice #' || v_inv.invoice_number || ')', auth.uid());
    end if;
  end loop;

  -- The bill: the part applied to the due counts as settled; payments stay
  v_paid := v_inv.amount_paid + v_applied;
  v_status := case when v_paid >= v_inv.total_amount then 'paid' when v_paid > 0 then 'partially_paid' else 'due' end;
  update invoices set amount_paid = v_paid, status = v_status::invoice_status where id = p_invoice_id;

  if v_refund > 0 then
    perform set_config('app.price_correction', 'on', true);
    insert into customer_refunds (invoice_id, amount, payment_method, refund_date, note)
    values (p_invoice_id, v_refund, v_method, p_return_date, 'Sales return ' || v_number);
    perform set_config('app.price_correction', 'off', true);
  end if;

  return jsonb_build_object('id', v_return_id, 'return_number', v_number, 'total_amount', v_total,
                            'tax_amount', v_tax, 'applied_to_due', v_applied, 'refund_amount', v_refund);
end;
$function$;

revoke all on function public.create_sales_return(uuid, date, jsonb, text, text) from public, anon;
grant execute on function public.create_sales_return(uuid, date, jsonb, text, text) to authenticated;
