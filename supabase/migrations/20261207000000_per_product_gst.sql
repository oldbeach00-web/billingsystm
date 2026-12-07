-- ════════════════════════════════════════════════════════════════════════════
-- Per-product GST (GST extra)
--
-- Run AFTER 20261117010000_split_payments.sql. Back up first.
--
--   • products.gst_applicable: Yes/No per product, default No. When Yes,
--     products.tax_rate must be 5, 12, 18 or 28. When No, GST is 0% whatever
--     tax_rate holds (older products keep their stored value, unused).
--   • create_invoice() adds GST on top of each line's discounted price, using
--     the product's own rate (custom lines may pick 0/5/12/18/28), and stores
--     tax_rate / tax_amount per item and tax_amount on the invoice.
--   • supply_type = 'inter' (IGST) when the shop state (Settings → shop_state)
--     and the customer's state are both set and differ; otherwise 'intra'
--     (CGST + SGST, half each). place_of_supply stores the state used.
--   • The 8-argument split-payment create_invoice() calls this function, so it
--     picks up GST without changes.
--
-- Changes no existing rows: every past invoice keeps its stored amounts.
-- Rollback: re-run 20261029000000_remove_gst.sql, then
--   alter table public.products drop constraint if exists products_gst_rate_check;
--   alter table public.products drop column if exists gst_applicable;
-- ════════════════════════════════════════════════════════════════════════════

begin;

alter table public.products
  add column if not exists gst_applicable boolean not null default false;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'products_gst_rate_check'
  ) then
    alter table public.products
      add constraint products_gst_rate_check
      check (not gst_applicable or tax_rate in (5, 12, 18, 28));
  end if;
end $$;

-- ─── create_invoice (per-product GST) ──────────────────────────────────────
-- Amount math must match src/lib/billing.ts (computeLineAmounts).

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
    -- client can't change it); a custom line may pick 0, 5, 12, 18 or 28.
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
      if v_tax_rate not in (0, 5, 12, 18, 28) then
        raise exception 'GST rate for "%" must be 0, 5, 12, 18 or 28%%.', v_item->>'description';
      end if;
    end if;

    -- GST extra: tax is added on top of the discounted price
    v_gross := round(v_qty * v_price, 2);
    v_line_disc := round(v_gross * v_disc_pct / 100, 2);
    v_net := v_gross - v_line_disc;
    v_share := round(v_net * p_overall_discount_pct / 100, 2);
    v_taxable := v_net - v_share;
    v_tax := round(v_taxable * v_tax_rate / 100, 2);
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

commit;
