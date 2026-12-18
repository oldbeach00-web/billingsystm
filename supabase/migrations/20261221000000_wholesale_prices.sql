-- Retail and Wholesale prices; Retail / Wholesale bills
--
-- Run after 20261220000000_gst_inclusive_prices.sql. Safe to run again.
--
-- • products.wholesale_price: each product's wholesale price (like the
--   retail price, it includes GST). The product form requires it; products
--   saved earlier have none until they are edited.
-- • invoices.price_type: 'retail' (every existing bill) or 'wholesale'.
--   New Invoice picks Retail or Wholesale for the whole bill and fills each
--   product line with that price. A wholesale bill is refused for a product
--   that has no wholesale price yet.
-- • create_invoice(..., p_price_type): the bill type is saved on the bill.
--   The earlier 9-argument create_invoice still works and makes a Retail bill.
-- • Changes to a product's wholesale price are kept in Change History, like
--   its retail and purchase prices.
-- Amounts, GST, payments and stock work exactly as before.

alter table public.products
  add column if not exists wholesale_price numeric(12,2);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'products_wholesale_price_check') then
    alter table public.products
      add constraint products_wholesale_price_check check (wholesale_price is null or wholesale_price >= 0);
  end if;
end $$;

comment on column public.products.wholesale_price is
  'Wholesale selling price (includes GST, like unit_price = the retail price). Null for products saved before wholesale prices existed.';

alter table public.invoices
  add column if not exists price_type text not null default 'retail';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'invoices_price_type_check') then
    alter table public.invoices
      add constraint invoices_price_type_check check (price_type in ('retail', 'wholesale'));
  end if;
end $$;

comment on column public.invoices.price_type is
  'retail or wholesale: which product price the bill was made with.';

-- Wholesale price changes go to Change History too
drop trigger if exists trg_products_price_log on public.products;
create trigger trg_products_price_log
  after update of unit_price, cost_price, wholesale_price on public.products
  for each row execute function public.log_price_change('product', 'name', 'unit_price', 'cost_price', 'wholesale_price');

-- ─── create_invoice with the bill type ────────────────────────────────────

CREATE OR REPLACE FUNCTION public.create_invoice(p_customer_id uuid, p_is_draft boolean, p_issue_date date, p_due_date date, p_overall_discount_type text, p_overall_discount_value numeric, p_notes text, p_items jsonb, p_payments jsonb, p_price_type text)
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
  -- Retail or Wholesale bill (decides which product price the screen uses)
  v_ptype text := lower(coalesce(nullif(trim(p_price_type), ''), 'retail'));
begin
  if not public.is_app_admin() then
    raise exception 'Not authorised';
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Add at least one item to the bill.';
  end if;

  if v_ptype not in ('retail', 'wholesale') then
    raise exception 'A bill must be Retail or Wholesale.';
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
      select name, gst_applicable, tax_rate, hsn_sac, wholesale_price into v_line_product
        from products where id = (v_item->>'product_id')::uuid;
      if not found then
        raise exception 'A product on this bill no longer exists.';
      end if;
      if v_ptype = 'wholesale' and v_line_product.wholesale_price is null then
        raise exception 'Set a wholesale price for "%" (Products → Edit) before billing it wholesale.', v_line_product.name;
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
    overall_discount_type, overall_discount_value, prices_include_gst, price_type
  ) values (
    v_invoice_number, p_customer_id, v_status::invoice_status, p_issue_date, p_due_date,
    v_subtotal, v_tax_total, v_overall_disc, v_total, 0,
    nullif(p_notes, ''), v_user, coalesce(v_customer_state, v_shop_state), v_supply_type,
    v_otype, case when v_ovalue > 0 then v_ovalue else null end, v_inclusive, v_ptype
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

revoke all on function public.create_invoice(uuid, boolean, date, date, text, numeric, text, jsonb, jsonb, text) from public, anon;
grant execute on function public.create_invoice(uuid, boolean, date, date, text, numeric, text, jsonb, jsonb, text) to authenticated;

-- The earlier 9-argument create_invoice makes a Retail bill (same maths)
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
begin
  return public.create_invoice(p_customer_id, p_is_draft, p_issue_date, p_due_date,
    p_overall_discount_type, p_overall_discount_value, p_notes, p_items, p_payments, 'retail');
end;
$$;

revoke all on function public.create_invoice(uuid, boolean, date, date, text, numeric, text, jsonb, jsonb) from public, anon;
grant execute on function public.create_invoice(uuid, boolean, date, date, text, numeric, text, jsonb, jsonb) to authenticated;
