-- ════════════════════════════════════════════════════════════════════════════
-- Percentage (%) or fixed amount (₹) discounts, per line and for the whole
-- invoice, on customer bills and purchase invoices.
--
-- Run AFTER 20261214000000_typed_gst_rates.sql. Back up first.
--
-- What it adds (nothing existing is removed or changed in meaning):
--   • Columns, all with defaults, so every existing row keeps its values:
--       invoice_items.discount_type            'percent' | 'amount'
--       invoices.overall_discount_type         'percent' | 'amount'
--       invoices.overall_discount_value        the % or ₹ entered (null on old bills)
--       purchase_invoice_items.discount_type   'percent' | 'amount'
--       purchase_invoice_items.overall_discount_share  this line's ₹ share
--       supplier_bills.overall_discount_type / _value / _amount
--   • private.allocate_discount(): splits a ₹ overall discount across lines
--     in proportion to each line's value after its own discount. Worked in
--     paise; leftover paise go to the lines with the largest remainders, so
--     the shares always add up to exactly the amount entered.
--   • New overloads (the app calls these from now on):
--       create_invoice(..., p_overall_discount_type, p_overall_discount_value, ..., p_payments)
--       create_purchase_invoice(..., p_overall_discount_type, p_overall_discount_value)
--     The existing create_invoice and create_purchase_invoice functions are
--     NOT changed, so anything still calling them works exactly as before.
--   • correct_invoice_prices / correct_purchase_invoice_prices: a line with a
--     ₹ discount keeps its ₹ discount when its price is corrected, and a ₹
--     overall discount keeps each line's ₹ share. Bills made before this
--     migration are corrected exactly as before.
--
-- Discount maths (same for both kinds of invoice; GST is "extra"):
--   gross    = round(quantity × price, 2)
--   line disc = % : round(gross × % / 100, 2)      ₹ : the amount (0 … gross)
--   net      = gross − line disc
--   overall  = % : round(net × % / 100, 2) per line ₹ : allocated as above
--   taxable  = net − overall share
--   GST      = intra: 2 × round(taxable × rate / 200, 2); inter: round(taxable × rate / 100, 2)
--   total    = taxable + GST
--
-- Rollback (nothing else depends on it):
--   drop function if exists public.create_invoice(uuid, boolean, date, date, text, numeric, text, jsonb, jsonb);
--   drop function if exists public.create_purchase_invoice(uuid, text, date, date, text, text, boolean, boolean, jsonb, jsonb, text, numeric);
--   then re-run correct_invoice_prices from 20261213000000_price_corrections.sql,
--   correct_purchase_invoice_prices from 20261214000000_typed_gst_rates.sql and
--   finance_guard_bill from its last migration; the new columns can stay.
-- ════════════════════════════════════════════════════════════════════════════

begin;

-- ─── Columns ──────────────────────────────────────────────────────────────

alter table public.invoice_items
  add column if not exists discount_type text not null default 'percent';
alter table public.invoice_items drop constraint if exists invoice_items_discount_type_check;
alter table public.invoice_items
  add constraint invoice_items_discount_type_check check (discount_type in ('percent', 'amount'));

alter table public.invoices
  add column if not exists overall_discount_type text not null default 'percent',
  add column if not exists overall_discount_value numeric(12,2);
alter table public.invoices drop constraint if exists invoices_overall_discount_check;
alter table public.invoices
  add constraint invoices_overall_discount_check check (
    overall_discount_type in ('percent', 'amount')
    and (overall_discount_value is null or overall_discount_value >= 0)
    and (overall_discount_type <> 'percent' or overall_discount_value is null or overall_discount_value <= 100));

alter table public.purchase_invoice_items
  add column if not exists discount_type text not null default 'percent',
  add column if not exists overall_discount_share numeric(12,2) not null default 0;
alter table public.purchase_invoice_items drop constraint if exists purchase_invoice_items_discount_type_check;
alter table public.purchase_invoice_items
  add constraint purchase_invoice_items_discount_type_check check (
    discount_type in ('percent', 'amount') and overall_discount_share >= 0);

alter table public.supplier_bills
  add column if not exists overall_discount_type text not null default 'percent',
  add column if not exists overall_discount_value numeric(12,2),
  add column if not exists overall_discount_amount numeric(12,2) not null default 0;
alter table public.supplier_bills drop constraint if exists supplier_bills_overall_discount_check;
alter table public.supplier_bills
  add constraint supplier_bills_overall_discount_check check (
    overall_discount_type in ('percent', 'amount')
    and (overall_discount_value is null or overall_discount_value >= 0)
    and (overall_discount_type <> 'percent' or overall_discount_value is null or overall_discount_value <= 100)
    and overall_discount_amount >= 0);

-- ─── Helpers ──────────────────────────────────────────────────────────────

-- Line discount in ₹ for either type. Raises a readable error when invalid.
create or replace function private.line_discount(
  p_gross numeric, p_type text, p_value numeric, p_label text
)
returns numeric
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_value numeric := coalesce(p_value, 0);
begin
  if coalesce(p_type, 'percent') = 'percent' then
    if v_value < 0 or v_value > 100 then
      raise exception '%: discount must be between 0 and 100%%.', p_label;
    end if;
    return round(p_gross * v_value / 100, 2);
  elsif p_type = 'amount' then
    v_value := round(v_value, 2);
    if v_value < 0 then
      raise exception '%: discount cannot be negative.', p_label;
    end if;
    if v_value > p_gross then
      raise exception '%: discount (₹%) cannot be more than the line amount (₹%).', p_label, v_value, p_gross;
    end if;
    return v_value;
  end if;
  raise exception '%: discount type must be %% or ₹.', p_label;
end;
$$;

-- The % shown for a ₹ discount (kept for display and older screens)
create or replace function private.discount_pct(p_gross numeric, p_disc numeric)
returns numeric
language sql
immutable
set search_path = ''
as $$
  select case when coalesce(p_gross, 0) > 0 then least(100, round(p_disc / p_gross * 100, 2)) else 0 end;
$$;

-- Splits p_amount (₹) across lines in proportion to p_nets, in paise. The
-- shares add up exactly to p_amount and no share is above its line's net.
create or replace function private.allocate_discount(p_nets numeric[], p_amount numeric)
returns numeric[]
language plpgsql
immutable
set search_path = ''
as $$
declare
  n int := coalesce(array_length(p_nets, 1), 0);
  v_total numeric := 0;
  v_d numeric := round(coalesce(p_amount, 0) * 100);
  v_net numeric;
  v_floor numeric[] := '{}';
  v_rem numeric[] := '{}';
  v_left numeric;
  v_out numeric[] := '{}';
  r record;
begin
  for i in 1 .. n loop
    v_total := v_total + round(coalesce(p_nets[i], 0) * 100);
  end loop;
  if v_d < 0 then
    raise exception 'Overall discount cannot be negative.';
  end if;
  if v_d > v_total then
    raise exception 'Overall discount (₹%) cannot be more than the bill amount after item discounts (₹%).',
      round(p_amount, 2), round(v_total / 100, 2);
  end if;
  if n = 0 then
    return v_out;
  end if;
  v_left := v_d;
  for i in 1 .. n loop
    v_net := round(coalesce(p_nets[i], 0) * 100);
    if v_total = 0 then
      v_floor[i] := 0; v_rem[i] := 0;
    else
      v_floor[i] := div(v_d * v_net, v_total);
      v_rem[i] := mod(v_d * v_net, v_total);
    end if;
    v_left := v_left - v_floor[i];
  end loop;
  -- leftover paise: largest remainder first, earlier line on a tie
  for r in
    select i from generate_subscripts(v_floor, 1) as i
     order by v_rem[i] desc, i
     limit v_left::int
  loop
    v_floor[r.i] := v_floor[r.i] + 1;
  end loop;
  for i in 1 .. n loop
    v_out[i] := round(v_floor[i] / 100.0, 2);
  end loop;
  return v_out;
end;
$$;

revoke all on function private.line_discount(numeric, text, numeric, text) from public;
revoke all on function private.discount_pct(numeric, numeric) from public;
revoke all on function private.allocate_discount(numeric[], numeric) from public;
grant execute on function private.line_discount(numeric, text, numeric, text) to authenticated;
grant execute on function private.discount_pct(numeric, numeric) to authenticated;
grant execute on function private.allocate_discount(numeric[], numeric) to authenticated;

-- ─── Customer bills ───────────────────────────────────────────────────────
-- Items: {product_id?, description, quantity, unit_price, tax_rate?,
--         discount_type: 'percent'|'amount', discount_percentage (for %),
--         discount_amount (for ₹)}
-- p_payments: [{"method": "cash"|"upi", "amount": n}] as before.

create or replace function public.create_invoice(
  p_customer_id uuid,
  p_is_draft boolean,
  p_issue_date date,
  p_due_date date,
  p_overall_discount_type text,
  p_overall_discount_value numeric,
  p_notes text,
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
    v_taxable := v_net - v_share;
    v_tax_rate := (v_item->>'tax_rate')::numeric;
    v_tax := case when v_supply_type = 'inter'
                  then round(v_taxable * v_tax_rate / 100, 2)
                  else 2 * round(v_taxable * v_tax_rate / 200, 2)
             end;
    v_line_total := v_taxable + v_tax;

    v_subtotal := v_subtotal + v_net;
    v_overall_disc := v_overall_disc + v_share;
    v_tax_total := v_tax_total + v_tax;
    v_total := v_total + v_line_total;

    v_lines := v_lines || ((v_item - 'net') || jsonb_build_object('tax_amount', v_tax, 'total_amount', v_line_total));
  end loop;

  if p_is_draft then
    v_status := 'draft';
  else
    v_status := 'due';
  end if;

  v_invoice_number := public.next_invoice_number(p_issue_date, p_is_draft);

  insert into invoices (
    invoice_number, customer_id, status, issue_date, due_date,
    subtotal, tax_amount, discount_amount, total_amount, amount_paid,
    notes, created_by, place_of_supply, supply_type,
    overall_discount_type, overall_discount_value
  ) values (
    v_invoice_number, p_customer_id, v_status::invoice_status, p_issue_date, p_due_date,
    v_subtotal, v_tax_total, v_overall_disc, v_total, 0,
    nullif(p_notes, ''), v_user, coalesce(v_customer_state, v_shop_state), v_supply_type,
    v_otype, case when v_ovalue > 0 then v_ovalue else null end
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
$$;

revoke all on function public.create_invoice(uuid, boolean, date, date, text, numeric, text, jsonb, jsonb) from public, anon;
grant execute on function public.create_invoice(uuid, boolean, date, date, text, numeric, text, jsonb, jsonb) to authenticated;

-- ─── Purchase invoices ────────────────────────────────────────────────────
-- Same as the existing create_purchase_invoice plus the discount type per
-- line ({discount_type, discount_percentage | discount_amount}) and an
-- overall discount. supplier_bills.discount_amount is the total of all
-- discounts (lines + overall), so subtotal − discount_amount = taxable.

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
  p_payments jsonb,
  p_overall_discount_type text,
  p_overall_discount_value numeric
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
  v_otype text := coalesce(nullif(p_overall_discount_type, ''), 'percent');
  v_ovalue numeric := round(coalesce(p_overall_discount_value, 0), 2);
  v_item jsonb;
  v_pay jsonb;
  v_line int := 0;
  v_qty numeric; v_cost numeric; v_dtype text; v_dvalue numeric; v_rate numeric;
  v_gross numeric; v_disc numeric; v_net numeric; v_share numeric; v_taxable numeric; v_tax numeric; v_total numeric;
  v_subtotal numeric := 0; v_disc_total numeric := 0; v_overall_total numeric := 0; v_tax_total numeric := 0; v_grand numeric := 0;
  v_paid numeric := 0;
  v_product record;
  v_pid uuid; v_unit text; v_hsn text;
  v_pre jsonb := '[]'::jsonb;
  v_nets numeric[] := '{}';
  v_shares numeric[];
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

  -- Pass 1: validate each line and work out its own discount
  for v_item in select * from jsonb_array_elements(p_items)
  loop
    v_line := v_line + 1;
    v_qty := (v_item->>'quantity')::numeric;
    v_cost := (v_item->>'unit_cost')::numeric;
    v_dtype := coalesce(nullif(v_item->>'discount_type', ''), 'percent');
    v_dvalue := case when v_dtype = 'amount'
                     then coalesce((v_item->>'discount_amount')::numeric, 0)
                     else coalesce((v_item->>'discount_percentage')::numeric, 0) end;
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
    v_disc := private.line_discount(v_gross, v_dtype, v_dvalue,
      'Line ' || v_line || ' ("' || trim(v_item->>'description') || '")');
    v_net := v_gross - v_disc;
    v_nets := v_nets || v_net;

    v_pre := v_pre || jsonb_build_object(
      'line_no', v_line,
      'product_id', v_pid,
      'description', trim(v_item->>'description'),
      'hsn_sac', coalesce(nullif(trim(v_item->>'hsn_sac'), ''), v_hsn),
      'unit', v_unit,
      'quantity', v_qty,
      'unit_cost', v_cost,
      'discount_type', v_dtype,
      'discount_percentage', case when v_dtype = 'amount' then private.discount_pct(v_gross, v_disc) else v_dvalue end,
      'discount_amount', v_disc,
      'tax_rate', v_rate,
      'gross', v_gross,
      'net', v_net
    );
  end loop;

  if v_otype = 'amount' then
    v_shares := private.allocate_discount(v_nets, v_ovalue);
  end if;

  -- Pass 2: overall share, GST and totals
  for v_item in select * from jsonb_array_elements(v_pre)
  loop
    v_line := (v_item->>'line_no')::int;
    v_net := (v_item->>'net')::numeric;
    v_share := case when v_otype = 'amount' then v_shares[v_line]
                    else round(v_net * v_ovalue / 100, 2) end;
    v_taxable := v_net - v_share;
    v_rate := (v_item->>'tax_rate')::numeric;
    v_tax := case when v_supply = 'inter' then round(v_taxable * v_rate / 100, 2)
                  else 2 * round(v_taxable * v_rate / 200, 2) end;
    v_total := v_taxable + v_tax;

    v_subtotal := v_subtotal + (v_item->>'gross')::numeric;
    v_disc_total := v_disc_total + (v_item->>'discount_amount')::numeric + v_share;
    v_overall_total := v_overall_total + v_share;
    v_tax_total := v_tax_total + v_tax;
    v_grand := v_grand + v_total;

    v_lines := v_lines || ((v_item - 'gross' - 'net') || jsonb_build_object(
      'overall_discount_share', v_share,
      'taxable_amount', v_taxable,
      'tax_amount', v_tax,
      'total_amount', v_total));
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
    is_purchase_invoice, subtotal, discount_amount, tax_amount, supply_type, stock_updated,
    overall_discount_type, overall_discount_value, overall_discount_amount
  ) values (
    p_supplier_id, v_bill_no, p_bill_date, p_due_date, v_grand, nullif(trim(coalesce(p_notes, '')), ''),
    true, v_subtotal, v_disc_total, v_tax_total, v_supply, coalesce(p_update_stock, true),
    v_otype, case when v_ovalue > 0 then v_ovalue else null end, v_overall_total
  )
  returning id into v_bill_id;

  insert into purchase_invoice_items (
    bill_id, line_no, product_id, description, hsn_sac, unit, quantity, unit_cost,
    discount_type, discount_percentage, discount_amount, overall_discount_share,
    taxable_amount, tax_rate, tax_amount, total_amount
  )
  select v_bill_id, (l->>'line_no')::int, (l->>'product_id')::uuid, l->>'description',
         l->>'hsn_sac', l->>'unit', (l->>'quantity')::numeric, (l->>'unit_cost')::numeric,
         l->>'discount_type', (l->>'discount_percentage')::numeric, (l->>'discount_amount')::numeric,
         (l->>'overall_discount_share')::numeric,
         (l->>'taxable_amount')::numeric, (l->>'tax_rate')::numeric,
         (l->>'tax_amount')::numeric, (l->>'total_amount')::numeric
    from jsonb_array_elements(v_lines) l;

  -- Stock in (as before). Cost per unit is after all discounts, before GST.
  if coalesce(p_update_stock, true) then
    for v_stock in
      select (l->>'product_id')::uuid as product_id,
             sum((l->>'quantity')::numeric) as qty,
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

  -- Payments made now go through pay_supplier (as before)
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

revoke all on function public.create_purchase_invoice(uuid, text, date, date, text, text, boolean, boolean, jsonb, jsonb, text, numeric) from public, anon;
grant execute on function public.create_purchase_invoice(uuid, text, date, date, text, text, boolean, boolean, jsonb, jsonb, text, numeric) to authenticated;

-- ─── Price corrections: keep ₹ discounts as ₹ ─────────────────────────────
-- Same as before, except:
--   • a ₹ line discount stays the same ₹ (a new value can be sent as
--     discount_amount); it cannot be more than the corrected line amount;
--   • a ₹ overall discount keeps each corrected line's ₹ share (reduced only
--     if the line becomes smaller than its share); a % overall discount uses
--     the % entered on the bill (older bills: worked out as before).

create or replace function public.correct_invoice_prices(
  p_invoice_id uuid,
  p_lines jsonb,
  p_refund_method text,
  p_note text
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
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
         total_amount, amount_paid, supply_type, overall_discount_type, overall_discount_value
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
    v_old_share := v_net - (v_item.total_amount - coalesce(v_item.tax_amount, 0));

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
    v_taxable := v_net - v_share;
    v_tax := case when v_supply = 'inter' then round(v_taxable * coalesce(v_item.tax_rate, 0) / 100, 2)
                  else 2 * round(v_taxable * coalesce(v_item.tax_rate, 0) / 200, 2) end;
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
$$;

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
  v_cost numeric; v_dp numeric; v_rate numeric; v_dtype text; v_opct numeric;
  v_gross numeric; v_disc numeric; v_net numeric; v_share numeric; v_taxable numeric; v_tax numeric; v_total numeric;
  v_subtotal numeric := 0; v_disc_total numeric := 0; v_overall_total numeric := 0; v_tax_total numeric := 0; v_grand numeric := 0;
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

  v_opct := case when v_bill.overall_discount_type = 'percent' then coalesce(v_bill.overall_discount_value, 0) else 0 end;

  perform set_config('app.price_correction', 'on', true);

  for v_item in select * from purchase_invoice_items where bill_id = p_bill_id order by line_no for update
  loop
    v_line := (select l from jsonb_array_elements(p_lines) l where (l->>'item_id')::uuid = v_item.id limit 1);
    if v_line is null then
      v_subtotal := v_subtotal + round(v_item.quantity * v_item.unit_cost, 2);
      v_disc_total := v_disc_total + v_item.discount_amount + coalesce(v_item.overall_discount_share, 0);
      v_overall_total := v_overall_total + coalesce(v_item.overall_discount_share, 0);
      v_tax_total := v_tax_total + v_item.tax_amount;
      v_grand := v_grand + v_item.total_amount;
      continue;
    end if;

    v_dtype := coalesce(v_item.discount_type, 'percent');
    v_cost := round(coalesce((v_line->>'unit_cost')::numeric, v_item.unit_cost), 2);
    v_rate := coalesce((v_line->>'tax_rate')::numeric, v_item.tax_rate);
    if v_cost < 0 then
      raise exception 'Line % ("%"): cost cannot be negative.', v_item.line_no, v_item.description;
    end if;
    if not private.valid_gst_rate(v_rate) then
      raise exception 'Line % ("%"): GST must be between 0 and 100%% (up to 2 decimals).', v_item.line_no, v_item.description;
    end if;

    v_gross := round(v_item.quantity * v_cost, 2);
    if v_dtype = 'amount' then
      v_disc := private.line_discount(v_gross, 'amount',
        coalesce((v_line->>'discount_amount')::numeric, v_item.discount_amount),
        'Line ' || v_item.line_no || ' ("' || v_item.description || '")');
      v_dp := private.discount_pct(v_gross, v_disc);
    else
      v_dp := coalesce((v_line->>'discount_percentage')::numeric, v_item.discount_percentage);
      v_disc := private.line_discount(v_gross, 'percent', v_dp,
        'Line ' || v_item.line_no || ' ("' || v_item.description || '")');
    end if;
    v_net := v_gross - v_disc;
    v_share := case when v_bill.overall_discount_type = 'amount'
                    then least(coalesce(v_item.overall_discount_share, 0), v_net)
                    else round(v_net * v_opct / 100, 2) end;
    v_taxable := v_net - v_share;
    v_tax := case when v_bill.supply_type = 'inter' then round(v_taxable * v_rate / 100, 2)
                  else 2 * round(v_taxable * v_rate / 200, 2) end;
    v_total := v_taxable + v_tax;

    v_subtotal := v_subtotal + v_gross;
    v_disc_total := v_disc_total + v_disc + v_share;
    v_overall_total := v_overall_total + v_share;
    v_tax_total := v_tax_total + v_tax;
    v_grand := v_grand + v_total;

    if v_cost <> v_item.unit_cost or v_rate <> v_item.tax_rate
       or (v_dtype = 'amount' and v_disc <> v_item.discount_amount)
       or (v_dtype <> 'amount' and v_dp <> v_item.discount_percentage) then
      v_changed := v_changed + 1;
      v_label := coalesce(v_bill.bill_number, '(no number)') || ' · ' || v_item.description;
      update purchase_invoice_items
         set unit_cost = v_cost, discount_percentage = v_dp, discount_amount = v_disc,
             overall_discount_share = v_share,
             taxable_amount = v_taxable, tax_rate = v_rate, tax_amount = v_tax, total_amount = v_total
       where id = v_item.id;
      if v_cost <> v_item.unit_cost then
        perform private.price_log_write('purchase_invoice', p_bill_id, 'unit_cost', v_label, v_item.unit_cost, v_cost,
          jsonb_build_object('item_id', v_item.id, 'line_total_before', v_item.total_amount, 'line_total_after', v_total), p_note);
      end if;
      if v_dtype = 'amount' and v_disc <> v_item.discount_amount then
        perform private.price_log_write('purchase_invoice', p_bill_id, 'discount_amount', v_label, v_item.discount_amount, v_disc,
          jsonb_build_object('item_id', v_item.id), p_note);
      elsif v_dtype <> 'amount' and v_dp <> v_item.discount_percentage then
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
         overall_discount_amount = v_overall_total,
         overall_discount_value = case when overall_discount_type = 'amount' and overall_discount_value is not null
                                       then v_overall_total else overall_discount_value end,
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

-- ─── Guard: a purchase invoice's discount fields change only with it ──────

create or replace function public.finance_guard_bill()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_rpc boolean := coalesce(current_setting('app.finance_rpc', true), '') = 'on';
  v_purchase_rpc boolean := coalesce(current_setting('app.purchase_rpc', true), '') = 'on';
begin
  if tg_op = 'INSERT' then
    if new.amount_paid <> 0 or new.status <> 'unpaid' then
      raise exception 'A new bill starts unpaid. Record payments with Pay Supplier.';
    end if;
    if (new.is_purchase_invoice or new.stock_updated) and not v_purchase_rpc then
      raise exception 'Create purchase invoices with "New Purchase Invoice".';
    end if;
    return new;
  end if;
  if tg_op = 'DELETE' then
    raise exception 'Bills cannot be deleted. Cancel the bill instead.';
  end if;
  if not v_rpc and (new.amount_paid <> old.amount_paid or new.status <> old.status) then
    raise exception 'Bill payments and status change only through Pay Supplier or Cancel.';
  end if;
  if new.supplier_id <> old.supplier_id then
    raise exception 'A bill cannot be moved to another supplier.';
  end if;
  if old.status = 'cancelled' and not v_rpc then
    raise exception 'This bill is cancelled and cannot be edited.';
  end if;
  if new.is_purchase_invoice <> old.is_purchase_invoice then
    raise exception 'A bill cannot be turned into a purchase invoice or back.';
  end if;
  if old.is_purchase_invoice and not v_purchase_rpc and (
       new.amount <> old.amount or new.tax_amount <> old.tax_amount
       or new.subtotal is distinct from old.subtotal
       or new.discount_amount <> old.discount_amount
       or new.supply_type is distinct from old.supply_type
       or new.stock_updated <> old.stock_updated
       or new.overall_discount_type <> old.overall_discount_type
       or new.overall_discount_value is distinct from old.overall_discount_value
       or new.overall_discount_amount <> old.overall_discount_amount) then
    raise exception 'A purchase invoice''s amounts come from its items. Cancel it and enter it again to change them.';
  end if;
  if not old.is_purchase_invoice and (new.tax_amount <> old.tax_amount or new.stock_updated) then
    raise exception 'GST and stock are recorded only on purchase invoices.';
  end if;
  -- Keep status consistent with the amounts (e.g. after the amount is edited)
  if new.status <> 'cancelled' then
    new.status := case when new.amount_paid = 0 then 'unpaid'
                       when new.amount_paid >= new.amount then 'paid'
                       else 'partially_paid' end;
  end if;
  return new;
end;
$$;

commit;
