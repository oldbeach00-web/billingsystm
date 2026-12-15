-- ════════════════════════════════════════════════════════════════════════════
-- Edit saved invoices: customer bills and purchase invoices.
--
-- Run AFTER 20261216000000_investments.sql. Back up first.
--
-- A saved (confirmed) invoice can be opened and edited: add a missing item,
-- change quantity / price / discount / GST, remove an item, change the
-- overall discount. Everything is recalculated on the server with the same
-- rules as when the invoice was first saved.
--
--   • Stock moves only by the DIFFERENCE per product (new qty − old qty), as
--     one stock movement per product per edit, so nothing is added or
--     deducted twice. Removing stock that has already been sold is refused.
--   • Payments are never changed. If the new total is below what was already
--     paid, the extra is recorded as a refund (customer refund / refund from
--     the supplier), exactly like "Correct prices".
--   • Supplier balances and customer dues follow automatically (they are
--     worked out from bills, payments and refunds).
--   • Every edit is kept in invoice_edit_history (before and after, who and
--     when) and the total change is listed on the Change History page.
--
-- Not editable here: drafts (use "Make bill"), cancelled invoices, the
-- customer / supplier of an invoice, and a customer bill's date and number.
--
-- Changes no existing data. Existing functions keep working as before; the
-- purchase-line guard additionally lets the edit function change lines.
--
-- Rollback: drop function public.edit_invoice(uuid, date, text, jsonb, text, numeric, text, text);
--           drop function public.edit_purchase_invoice(uuid, text, date, date, text, text, jsonb, text, numeric, jsonb, text);
--           drop table public.invoice_edit_history;
--           and re-run finance_guard_purchase_item from 20261213000000_price_corrections.sql.
-- ════════════════════════════════════════════════════════════════════════════

begin;

-- ─── Edit history ─────────────────────────────────────────────────────────

create table if not exists public.invoice_edit_history (
  id uuid primary key default gen_random_uuid(),
  entity_type text not null check (entity_type in ('sales_invoice', 'purchase_invoice')),
  entity_id uuid not null,
  document_number text,
  edited_at timestamptz not null default now(),
  edited_by uuid default auth.uid(),
  note text,
  before jsonb not null,
  after jsonb not null,
  summary jsonb not null
);

create index if not exists invoice_edit_history_entity_idx
  on public.invoice_edit_history (entity_type, entity_id, edited_at);

create or replace function public.finance_guard_edit_history()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' and coalesce(current_setting('app.invoice_edit', true), '') = 'on' then
    new.edited_by := auth.uid();
    new.edited_at := now();
    return new;
  end if;
  raise exception 'Edit history is recorded automatically and cannot be changed.';
end;
$$;

drop trigger if exists trg_invoice_edit_history_guard on public.invoice_edit_history;
create trigger trg_invoice_edit_history_guard before insert or update or delete on public.invoice_edit_history
  for each row execute function public.finance_guard_edit_history();

alter table public.invoice_edit_history enable row level security;
revoke all on public.invoice_edit_history from anon;
revoke update, delete, truncate, references, trigger on public.invoice_edit_history from authenticated;
grant select, insert on public.invoice_edit_history to authenticated;
drop policy if exists admin_read on public.invoice_edit_history;
create policy admin_read on public.invoice_edit_history for select to authenticated using (public.is_app_admin());
drop policy if exists admin_insert on public.invoice_edit_history;
create policy admin_insert on public.invoice_edit_history for insert to authenticated with check (public.is_app_admin());

-- ─── Purchase lines: as before, plus changes made by edit_purchase_invoice ─

create or replace function public.finance_guard_purchase_item()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if coalesce(current_setting('app.invoice_edit', true), '') = 'on' then
    return coalesce(new, old);
  end if;
  if tg_op = 'INSERT' and coalesce(current_setting('app.purchase_rpc', true), '') = 'on' then
    return new;
  end if;
  if tg_op = 'UPDATE' and coalesce(current_setting('app.price_correction', true), '') = 'on'
     and new.quantity = old.quantity and new.product_id is not distinct from old.product_id
     and new.bill_id = old.bill_id then
    return new;
  end if;
  if tg_op = 'INSERT' then
    raise exception 'Purchase invoice lines are saved with the purchase invoice. Use "Edit invoice" to add a line.';
  end if;
  raise exception 'Purchase invoice lines cannot be changed here. Use "Edit invoice" on the purchase invoice.';
end;
$$;

-- ─── Snapshots for the history ────────────────────────────────────────────

create or replace function private.sales_invoice_snapshot(p_invoice_id uuid)
returns jsonb
language sql
stable
set search_path = public
as $$
  select jsonb_build_object(
    'invoice_number', i.invoice_number, 'status', i.status, 'due_date', i.due_date, 'notes', i.notes,
    'subtotal', i.subtotal, 'discount_amount', i.discount_amount, 'tax_amount', i.tax_amount,
    'total_amount', i.total_amount, 'amount_paid', i.amount_paid,
    'overall_discount_type', i.overall_discount_type, 'overall_discount_value', i.overall_discount_value,
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', it.id, 'product_id', it.product_id, 'description', it.description, 'quantity', it.quantity,
        'unit_price', it.unit_price, 'discount_type', it.discount_type, 'discount_percentage', it.discount_percentage,
        'discount_amount', it.discount_amount, 'tax_rate', it.tax_rate, 'tax_amount', it.tax_amount,
        'total_amount', it.total_amount) order by it.created_at, it.id)
      from invoice_items it where it.invoice_id = i.id), '[]'::jsonb))
  from invoices i where i.id = p_invoice_id;
$$;

create or replace function private.purchase_invoice_snapshot(p_bill_id uuid)
returns jsonb
language sql
stable
set search_path = public
as $$
  select jsonb_build_object(
    'bill_number', b.bill_number, 'bill_date', b.bill_date, 'due_date', b.due_date, 'notes', b.notes,
    'supply_type', b.supply_type, 'status', b.status, 'subtotal', b.subtotal,
    'discount_amount', b.discount_amount, 'tax_amount', b.tax_amount, 'amount', b.amount,
    'amount_paid', b.amount_paid, 'overall_discount_type', b.overall_discount_type,
    'overall_discount_value', b.overall_discount_value, 'overall_discount_amount', b.overall_discount_amount,
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', it.id, 'line_no', it.line_no, 'product_id', it.product_id, 'description', it.description,
        'hsn_sac', it.hsn_sac, 'quantity', it.quantity, 'unit_cost', it.unit_cost,
        'discount_type', it.discount_type, 'discount_percentage', it.discount_percentage,
        'discount_amount', it.discount_amount, 'overall_discount_share', it.overall_discount_share,
        'taxable_amount', it.taxable_amount, 'tax_rate', it.tax_rate, 'tax_amount', it.tax_amount,
        'total_amount', it.total_amount) order by it.line_no)
      from purchase_invoice_items it where it.bill_id = b.id), '[]'::jsonb))
  from supplier_bills b where b.id = p_bill_id;
$$;

-- What changed, line by line, for the history summary
create or replace function private.edit_summary(p_before jsonb, p_after jsonb, p_total_key text, p_price_key text)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  with b as (select x from jsonb_array_elements(p_before->'items') x),
       a as (select x from jsonb_array_elements(p_after->'items') x)
  select jsonb_build_object(
    'total_before', (p_before->>p_total_key)::numeric,
    'total_after', (p_after->>p_total_key)::numeric,
    'added', coalesce((select jsonb_agg(jsonb_build_object('description', a.x->>'description', 'quantity', (a.x->>'quantity')::numeric))
                       from a where not exists (select 1 from b where b.x->>'id' = a.x->>'id')), '[]'::jsonb),
    'removed', coalesce((select jsonb_agg(jsonb_build_object('description', b.x->>'description', 'quantity', (b.x->>'quantity')::numeric))
                         from b where not exists (select 1 from a where a.x->>'id' = b.x->>'id')), '[]'::jsonb),
    'changed', coalesce((select jsonb_agg(jsonb_build_object(
                            'description', a.x->>'description',
                            'quantity_before', (b.x->>'quantity')::numeric, 'quantity_after', (a.x->>'quantity')::numeric,
                            'price_before', (b.x->>p_price_key)::numeric, 'price_after', (a.x->>p_price_key)::numeric,
                            'total_before', (b.x->>'total_amount')::numeric, 'total_after', (a.x->>'total_amount')::numeric))
                         from a join b on b.x->>'id' = a.x->>'id'
                         where (a.x - 'line_no') is distinct from (b.x - 'line_no')), '[]'::jsonb));
$$;

revoke all on function private.sales_invoice_snapshot(uuid) from public;
revoke all on function private.purchase_invoice_snapshot(uuid) from public;
revoke all on function private.edit_summary(jsonb, jsonb, text, text) from public;
grant execute on function private.sales_invoice_snapshot(uuid) to authenticated;
grant execute on function private.purchase_invoice_snapshot(uuid) to authenticated;
grant execute on function private.edit_summary(jsonb, jsonb, text, text) to authenticated;

-- ─── Edit a purchase invoice ──────────────────────────────────────────────
-- p_items: the complete new list of lines, in order. Existing lines carry
--   item_id (their product cannot change); new lines have no item_id.
--   {item_id?, product_id?, description, hsn_sac?, quantity, unit_cost,
--    tax_rate, discount_type, discount_percentage | discount_amount}
-- p_refund: {mode, account_id}, needed only when the new total is below the
--   amount already paid (the supplier refunds the difference).

create or replace function public.edit_purchase_invoice(
  p_bill_id uuid,
  p_bill_number text,
  p_bill_date date,
  p_due_date date,
  p_supply_type text,
  p_notes text,
  p_items jsonb,
  p_overall_discount_type text,
  p_overall_discount_value numeric,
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
  v_supply text := coalesce(nullif(p_supply_type, ''), 'intra');
  v_bill_no text := nullif(trim(coalesce(p_bill_number, '')), '');
  v_otype text := coalesce(nullif(p_overall_discount_type, ''), 'percent');
  v_ovalue numeric := round(coalesce(p_overall_discount_value, 0), 2);
  v_item jsonb;
  v_old record;
  v_line int := 0;
  v_qty numeric; v_cost numeric; v_dtype text; v_dvalue numeric; v_rate numeric;
  v_gross numeric; v_disc numeric; v_net numeric; v_share numeric; v_taxable numeric; v_tax numeric; v_total numeric;
  v_subtotal numeric := 0; v_disc_total numeric := 0; v_overall_total numeric := 0; v_tax_total numeric := 0; v_grand numeric := 0;
  v_pid uuid; v_unit text; v_hsn text;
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
  v_mode text := lower(trim(coalesce(p_refund->>'mode', '')));
  v_prod record;
  v_new_cost numeric;
  v_label text;
begin
  if not public.is_app_admin() then
    raise exception 'Not authorised';
  end if;

  select * into v_bill from supplier_bills where id = p_bill_id for update;
  if not found or not v_bill.is_purchase_invoice then
    raise exception 'Purchase invoice not found.';
  end if;
  if v_bill.status = 'cancelled' then
    raise exception 'A cancelled purchase invoice cannot be edited.';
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
    raise exception 'A purchase invoice needs at least one item.';
  end if;
  if v_bill_no is not null and exists (
    select 1 from supplier_bills
     where supplier_id = v_bill.supplier_id and lower(bill_number) = lower(v_bill_no)
       and status <> 'cancelled' and id <> p_bill_id
  ) then
    raise exception 'Invoice % from this supplier is already recorded.', v_bill_no;
  end if;
  -- existing lines must belong to this invoice, each at most once
  if exists (
    select 1 from jsonb_array_elements(p_items) l
     where nullif(l->>'item_id', '') is not null
       and not exists (select 1 from purchase_invoice_items i where i.id = (l->>'item_id')::uuid and i.bill_id = p_bill_id)
  ) then
    raise exception 'A line does not belong to this purchase invoice.';
  end if;
  if (select count(*) - count(distinct l->>'item_id') from jsonb_array_elements(p_items) l where nullif(l->>'item_id', '') is not null) > 0 then
    raise exception 'A line appears twice in the edit.';
  end if;

  v_before := private.purchase_invoice_snapshot(p_bill_id);

  -- Pass 1: validate and work out each line's own discount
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
    if nullif(v_item->>'item_id', '') is not null then
      -- an existing line keeps its product
      select product_id, unit, hsn_sac into v_old from purchase_invoice_items where id = (v_item->>'item_id')::uuid;
      v_pid := v_old.product_id; v_unit := v_old.unit; v_hsn := v_old.hsn_sac;
    elsif nullif(v_item->>'product_id', '') is not null then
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
      'item_id', nullif(v_item->>'item_id', ''),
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
    v_share := case when v_otype = 'amount' then v_shares[v_line] else round(v_net * v_ovalue / 100, 2) end;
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
      'overall_discount_share', v_share, 'taxable_amount', v_taxable,
      'tax_amount', v_tax, 'total_amount', v_total));
  end loop;

  if v_grand <= 0 then
    raise exception 'The purchase invoice total must be greater than 0.';
  end if;

  perform set_config('app.invoice_edit', 'on', true);
  perform set_config('app.price_correction', 'on', true);

  -- Stock: only the difference per product, if this invoice moved stock
  if v_bill.stock_updated then
    for v_stock in
      select product_id, sum(new_qty) - sum(old_qty) as delta from (
        select (l->>'product_id')::uuid as product_id, (l->>'quantity')::numeric as new_qty, 0::numeric as old_qty
          from jsonb_array_elements(v_lines) l where l->>'product_id' is not null
        union all
        select product_id, 0, quantity from purchase_invoice_items where bill_id = p_bill_id and product_id is not null
      ) x group by product_id having sum(new_qty) - sum(old_qty) <> 0 order by product_id
    loop
      select id, name, stock_quantity into v_product from products where id = v_stock.product_id for update;
      if v_stock.delta < 0 and v_product.stock_quantity < -v_stock.delta then
        raise exception 'Cannot remove % of "%" from this invoice: only % is left in stock (the rest has been sold).',
          -v_stock.delta, v_product.name, v_product.stock_quantity;
      end if;
      update products set stock_quantity = v_product.stock_quantity + v_stock.delta where id = v_stock.product_id;
      insert into stock_movements (
        product_id, movement_type, quantity, quantity_before, quantity_after,
        reference_id, reference_type, notes, created_by
      ) values (
        v_stock.product_id,
        case when v_stock.delta > 0 then 'purchase' else 'adjustment' end::stock_movement_type,
        v_stock.delta, v_product.stock_quantity, v_product.stock_quantity + v_stock.delta,
        p_bill_id, 'purchase_invoice_edit',
        'Purchase invoice ' || coalesce(v_bill_no, v_bill.bill_number, '(no number)') || ' edited: ' ||
          case when v_stock.delta > 0 then '+' else '' end || v_stock.delta,
        auth.uid()
      );
    end loop;
  end if;

  -- Lines: remove, update, add
  delete from purchase_invoice_items
   where bill_id = p_bill_id
     and id not in (select (l->>'item_id')::uuid from jsonb_array_elements(v_lines) l where l->>'item_id' is not null);

  update purchase_invoice_items i
     set line_no = (l->>'line_no')::int, description = l->>'description', hsn_sac = l->>'hsn_sac',
         quantity = (l->>'quantity')::numeric, unit_cost = (l->>'unit_cost')::numeric,
         discount_type = l->>'discount_type', discount_percentage = (l->>'discount_percentage')::numeric,
         discount_amount = (l->>'discount_amount')::numeric,
         overall_discount_share = (l->>'overall_discount_share')::numeric,
         taxable_amount = (l->>'taxable_amount')::numeric, tax_rate = (l->>'tax_rate')::numeric,
         tax_amount = (l->>'tax_amount')::numeric, total_amount = (l->>'total_amount')::numeric
    from jsonb_array_elements(v_lines) l
   where l->>'item_id' is not null and i.id = (l->>'item_id')::uuid;

  insert into purchase_invoice_items (
    bill_id, line_no, product_id, description, hsn_sac, unit, quantity, unit_cost,
    discount_type, discount_percentage, discount_amount, overall_discount_share,
    taxable_amount, tax_rate, tax_amount, total_amount
  )
  select p_bill_id, (l->>'line_no')::int, (l->>'product_id')::uuid, l->>'description',
         l->>'hsn_sac', l->>'unit', (l->>'quantity')::numeric, (l->>'unit_cost')::numeric,
         l->>'discount_type', (l->>'discount_percentage')::numeric, (l->>'discount_amount')::numeric,
         (l->>'overall_discount_share')::numeric, (l->>'taxable_amount')::numeric, (l->>'tax_rate')::numeric,
         (l->>'tax_amount')::numeric, (l->>'total_amount')::numeric
    from jsonb_array_elements(v_lines) l
   where l->>'item_id' is null;

  -- Payments stay. Paid more than the new total → the supplier refunds it.
  v_paid := v_bill.amount_paid;
  if v_paid > v_grand then
    v_excess := v_paid - v_grand;
    if v_mode not in ('cash', 'upi', 'bank') then
      raise exception 'You have paid % but the edited invoice is %. Choose where the % refunded by the supplier goes (Cash, UPI or Bank).',
        v_paid, v_grand, v_excess;
    end if;
    insert into supplier_refunds (supplier_id, supplier_bill_id, amount, payment_mode, account_id, note)
    values (v_bill.supplier_id, p_bill_id, v_excess, v_mode, nullif(p_refund->>'account_id', '')::uuid,
            'Excess after invoice edit');
    v_paid := v_grand;
  end if;
  v_status := case when v_paid = 0 then 'unpaid' when v_paid >= v_grand then 'paid' else 'partially_paid' end;

  perform set_config('app.purchase_rpc', 'on', true);
  perform set_config('app.finance_rpc', 'on', true);
  update supplier_bills
     set bill_number = v_bill_no, bill_date = p_bill_date, due_date = p_due_date, supply_type = v_supply,
         notes = nullif(trim(coalesce(p_notes, '')), ''),
         amount = v_grand, subtotal = v_subtotal, discount_amount = v_disc_total, tax_amount = v_tax_total,
         overall_discount_type = v_otype, overall_discount_value = case when v_ovalue > 0 then v_ovalue else null end,
         overall_discount_amount = v_overall_total,
         amount_paid = v_paid, status = v_status
   where id = p_bill_id;
  perform set_config('app.finance_rpc', 'off', true);
  perform set_config('app.purchase_rpc', 'off', true);

  -- Cost price follows the latest purchase (same rule as a price correction)
  if v_bill.stock_updated then
    for v_prod in
      select product_id, round(sum(taxable_amount) / sum(quantity), 2) as unit_cost
        from purchase_invoice_items where bill_id = p_bill_id and product_id is not null
       group by product_id
    loop
      if not exists (
        select 1 from purchase_invoice_items oi join supplier_bills ob on ob.id = oi.bill_id
         where oi.product_id = v_prod.product_id and ob.id <> p_bill_id and ob.status <> 'cancelled'
           and ob.stock_updated and (ob.bill_date, ob.created_at) > (p_bill_date, v_bill.created_at)
      ) then
        select cost_price into v_new_cost from products where id = v_prod.product_id for update;
        if v_new_cost is distinct from v_prod.unit_cost then
          update products set cost_price = v_prod.unit_cost where id = v_prod.product_id;
          perform private.price_log_write('product', v_prod.product_id, 'cost_price',
            (select name from products where id = v_prod.product_id), v_new_cost, v_prod.unit_cost,
            jsonb_build_object('source', 'purchase invoice edit', 'bill_id', p_bill_id), p_note);
        end if;
      end if;
    end loop;
  end if;

  v_after := private.purchase_invoice_snapshot(p_bill_id);
  v_label := coalesce(v_bill_no, '(no number)');
  insert into invoice_edit_history (entity_type, entity_id, document_number, note, before, after, summary)
  values ('purchase_invoice', p_bill_id, v_label, nullif(trim(coalesce(p_note, '')), ''), v_before, v_after,
          private.edit_summary(v_before, v_after, 'amount', 'unit_cost') || jsonb_build_object('refund', v_excess));

  perform private.price_log_write('purchase_invoice', p_bill_id, 'total', v_label || ' · invoice edited',
    v_bill.amount, v_grand,
    jsonb_build_object('source', 'invoice edit', 'tax_before', v_bill.tax_amount, 'tax_after', v_tax_total,
                       'paid_before', v_bill.amount_paid, 'paid_after', v_paid, 'refund', v_excess,
                       'lines_before', jsonb_array_length(v_before->'items'), 'lines_after', jsonb_array_length(v_after->'items')),
    p_note);

  perform set_config('app.price_correction', 'off', true);
  perform set_config('app.invoice_edit', 'off', true);

  return jsonb_build_object('total_amount', v_grand, 'tax_amount', v_tax_total, 'amount_paid', v_paid,
                            'amount_due', v_grand - v_paid, 'refund', v_excess, 'status', v_status);
end;
$$;

revoke all on function public.edit_purchase_invoice(uuid, text, date, date, text, text, jsonb, text, numeric, jsonb, text) from public, anon;
grant execute on function public.edit_purchase_invoice(uuid, text, date, date, text, text, jsonb, text, numeric, jsonb, text) to authenticated;

-- ─── Edit a customer bill ─────────────────────────────────────────────────
-- p_items: the complete new list of lines, in order. Existing lines carry
--   item_id (they keep their product and the GST rate they were billed at;
--   a custom line's rate may be changed); new lines have no item_id and a
--   product line takes the product's current GST setting.
--   {item_id?, product_id?, description, quantity, unit_price, tax_rate?,
--    discount_type, discount_percentage | discount_amount}
-- p_refund_method: 'cash' | 'upi' | 'bank_transfer', needed only when the
--   new total is below the amount already paid.

create or replace function public.edit_invoice(
  p_invoice_id uuid,
  p_due_date date,
  p_notes text,
  p_items jsonb,
  p_overall_discount_type text,
  p_overall_discount_value numeric,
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
    v_taxable := v_net - v_share;
    v_rate := (v_item->>'tax_rate')::numeric;
    v_tax := case when v_supply = 'inter' then round(v_taxable * v_rate / 100, 2)
                  else 2 * round(v_taxable * v_rate / 200, 2) end;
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
$$;

revoke all on function public.edit_invoice(uuid, date, text, jsonb, text, numeric, text, text) from public, anon;
grant execute on function public.edit_invoice(uuid, date, text, jsonb, text, numeric, text, text) to authenticated;

commit;
