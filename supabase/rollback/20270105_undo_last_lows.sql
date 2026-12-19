-- Rollback for 20270105000000_last_lows.sql (audit batch 13: L6 part)
-- Puts back edit_invoice and correct_invoice_prices as they were (a total of ₹0 refused again).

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
  perform private.check_bill_decimals(p_items, p_overall_discount_value, null);
  perform set_config('app.sales_rpc', 'on', true);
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

  -- GST per rate: worked out on each rate's total and spread over its lines
  v_lines := private.spread_gst_by_rate(v_lines, v_supply, coalesce(v_inv.prices_include_gst, false));
  select coalesce(sum((l->>'tax_amount')::numeric), 0), coalesce(sum((l->>'total_amount')::numeric), 0)
    into v_tax_total, v_grand
    from jsonb_array_elements(v_lines) l;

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
$function$

;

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
  v_spread jsonb;
  v_changed int := 0;
  v_excess numeric := 0;
  v_paid numeric;
  v_status text;
  v_method text := nullif(lower(trim(coalesce(p_refund_method, ''))), '');
  v_kind text;
  v_label text;
begin
  perform private.check_bill_decimals(p_lines, null, null);
  perform set_config('app.sales_rpc', 'on', true);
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

  -- GST per rate: worked out on each rate's total and spread over the bill's lines
  select jsonb_agg(jsonb_build_object('id', i.id, 'tax_rate', coalesce(i.tax_rate, 0),
                                      'tax_amount', coalesce(i.tax_amount, 0), 'total_amount', i.total_amount)
                   order by i.line_no nulls first, i.created_at, i.id)
    into v_spread
    from invoice_items i where i.invoice_id = p_invoice_id;
  v_spread := private.spread_gst_by_rate(v_spread, v_supply, v_inv.prices_include_gst);
  update invoice_items i
     set tax_amount = (l->>'tax_amount')::numeric, total_amount = (l->>'total_amount')::numeric
    from jsonb_array_elements(v_spread) l
   where i.id = (l->>'id')::uuid
     and (coalesce(i.tax_amount, 0) <> (l->>'tax_amount')::numeric or i.total_amount <> (l->>'total_amount')::numeric);
  select coalesce(sum(i.tax_amount), 0), coalesce(sum(i.total_amount), 0)
    into v_tax_total, v_grand
    from invoice_items i where i.invoice_id = p_invoice_id;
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
$function$

;

