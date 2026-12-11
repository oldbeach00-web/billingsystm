-- ════════════════════════════════════════════════════════════════════════════
-- Supplier purchase invoices
--
-- Run AFTER 20261207010000_equal_cgst_sgst.sql. Back up first.
--
-- A purchase invoice is a supplier bill with item lines. Saving one, in a
-- single transaction:
--   • records the bill (amount = total incl. GST, tax_amount = input GST),
--   • stores every line in purchase_invoice_items,
--   • adds the purchased quantity to stock and logs a 'purchase' movement,
--   • optionally updates each product's cost price,
--   • optionally records payments made now (Cash / UPI / Bank) through the
--     existing pay_supplier(), so balances and ledgers stay in one place.
-- Cancelling a purchase invoice (cancel_supplier_bill) takes the stock back
-- out; it is refused while payments exist or if that stock was already sold.
--
-- Existing supplier bills (amount-only) keep working unchanged.
-- Changes no existing rows. Safe to run more than once.
--
-- Rollback (after exporting any purchase invoices you want to keep):
--   drop function if exists public.create_purchase_invoice(uuid, text, date, date, text, text, boolean, boolean, jsonb, jsonb);
--   drop table if exists public.purchase_invoice_items;
--   alter table public.supplier_bills drop column if exists is_purchase_invoice,
--     drop column if exists subtotal, drop column if exists discount_amount,
--     drop column if exists tax_amount, drop column if exists supply_type,
--     drop column if exists stock_updated;
--   then re-run the cancel_supplier_bill / finance_guard_bill definitions from
--   20261117000000_finance_modules.sql.
-- ════════════════════════════════════════════════════════════════════════════

begin;

-- ─── Bill header: purchase-invoice columns ─────────────────────────────────

alter table public.supplier_bills
  add column if not exists is_purchase_invoice boolean not null default false,
  add column if not exists subtotal numeric(12,2),
  add column if not exists discount_amount numeric(12,2) not null default 0,
  add column if not exists tax_amount numeric(12,2) not null default 0,
  add column if not exists supply_type text,
  add column if not exists stock_updated boolean not null default false;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'supplier_bills_supply_type_check') then
    alter table public.supplier_bills add constraint supplier_bills_supply_type_check
      check (supply_type is null or supply_type in ('intra', 'inter'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'supplier_bills_tax_check') then
    alter table public.supplier_bills add constraint supplier_bills_tax_check
      check (tax_amount >= 0 and tax_amount <= amount and discount_amount >= 0);
  end if;
end $$;

-- ─── Item lines ────────────────────────────────────────────────────────────

create table if not exists public.purchase_invoice_items (
  id uuid primary key default gen_random_uuid(),
  bill_id uuid not null references public.supplier_bills(id),
  line_no int not null,
  product_id uuid references public.products(id),
  description text not null check (length(trim(description)) > 0),
  hsn_sac text,
  unit text,
  quantity numeric(12,2) not null check (quantity > 0),
  unit_cost numeric(12,2) not null check (unit_cost >= 0),
  discount_percentage numeric(5,2) not null default 0 check (discount_percentage between 0 and 100),
  discount_amount numeric(12,2) not null default 0,
  taxable_amount numeric(12,2) not null,
  tax_rate numeric(5,2) not null default 0 check (tax_rate in (0, 5, 12, 18, 28)),
  tax_amount numeric(12,2) not null default 0,
  total_amount numeric(12,2) not null,
  created_at timestamptz not null default now(),
  unique (bill_id, line_no)
);

create index if not exists purchase_invoice_items_bill_idx on public.purchase_invoice_items (bill_id);
create index if not exists purchase_invoice_items_product_idx on public.purchase_invoice_items (product_id);

alter table public.purchase_invoice_items enable row level security;
drop policy if exists admin_all on public.purchase_invoice_items;
create policy admin_all on public.purchase_invoice_items
  for all to authenticated using (public.is_app_admin()) with check (public.is_app_admin());
revoke all on public.purchase_invoice_items from anon;
revoke truncate, references, trigger on public.purchase_invoice_items from authenticated;

-- Lines are written only by create_purchase_invoice() and never edited
create or replace function public.finance_guard_purchase_item()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if coalesce(current_setting('app.purchase_rpc', true), '') <> 'on' then
    raise exception 'Purchase invoice lines are saved with the purchase invoice and cannot be changed. Cancel the invoice and enter it again.';
  end if;
  if tg_op = 'INSERT' then return new; end if;
  raise exception 'Purchase invoice lines cannot be changed or deleted.';
end;
$$;

drop trigger if exists trg_purchase_items_guard on public.purchase_invoice_items;
create trigger trg_purchase_items_guard before insert or update or delete on public.purchase_invoice_items
  for each row execute function public.finance_guard_purchase_item();

-- ─── Bill guard: purchase-invoice amounts come from their lines ────────────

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
       or new.stock_updated <> old.stock_updated) then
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

-- ─── create_purchase_invoice ───────────────────────────────────────────────
-- Line math matches src/lib/billing.ts computeLineAmounts (no overall discount):
--   gross = qty × unit cost; discount = gross × disc%; taxable = gross − discount
--   GST: intra → 2 × round(taxable × rate/200)   (CGST = SGST)
--        inter → round(taxable × rate/100)       (IGST)
-- p_items:    [{product_id?, description, hsn_sac?, quantity, unit_cost,
--               discount_percentage?, tax_rate?}]
-- p_payments: [{mode: 'cash'|'upi'|'bank', account_id, amount, reference?}]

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
    if v_rate not in (0, 5, 12, 18, 28) then
      raise exception 'Line % ("%"): GST must be 0, 5, 12, 18 or 28%%.', v_line, v_item->>'description';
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

-- ─── cancel_supplier_bill: also takes purchased stock back out ─────────────

create or replace function public.cancel_supplier_bill(p_bill_id uuid)
returns void
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_bill record;
  v_stock record;
  v_before numeric;
begin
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
$$;

-- ─── Function permissions ──────────────────────────────────────────────────

revoke all on function public.finance_guard_purchase_item() from public, anon, authenticated;
revoke all on function public.finance_guard_bill() from public, anon, authenticated;

revoke all on function public.create_purchase_invoice(uuid, text, date, date, text, text, boolean, boolean, jsonb, jsonb) from public, anon;
grant execute on function public.create_purchase_invoice(uuid, text, date, date, text, text, boolean, boolean, jsonb, jsonb) to authenticated;
revoke all on function public.cancel_supplier_bill(uuid) from public, anon;
grant execute on function public.cancel_supplier_bill(uuid) to authenticated;

grant select, insert, update, delete on public.purchase_invoice_items to authenticated;

commit;
