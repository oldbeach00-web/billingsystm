-- ════════════════════════════════════════════════════════════════════════════
-- Price corrections with change history
--
-- Run AFTER 20261212000000_payment_corrections.sql. Back up first.
--
--   • price_change_log (append-only): previous value, new value, who, when,
--     optional note, for every price / amount change.
--   • Simple records keep their normal Edit forms; a trigger records each
--     change automatically: product selling / cost price, income & expense
--     amounts, staff monthly salary, account and supplier opening balances,
--     amount-only supplier bills.
--   • Confirmed sales invoices: correct_invoice_prices() recalculates the
--     changed lines (discounts, GST) and the invoice totals and balance.
--     Payments are never changed. If the new total is below what the customer
--     already paid, the excess is recorded as a refund (customer_refunds).
--   • Purchase invoices: correct_purchase_invoice_prices() does the same for
--     cost, discount and GST, never touches stock quantities, and updates a
--     product's cost price only when this is its latest purchase. Excess paid
--     to the supplier is recorded as money back (supplier_refunds).
--   • Amount-only supplier bills: correct_supplier_bill_amount().
--   • money_ledger, account_balances and supplier_balances include refunds,
--     so Cash / UPI / Bank balances, supplier balances and P&L stay correct.
--
-- Changes no existing rows. Safe to run more than once.
-- Rollback: drop the three correct_* functions and the triggers
-- trg_*_price_log, re-run the money_ledger / supplier_balances views from
-- 20261117000000_finance_modules.sql and finance_guard_purchase_item from
-- 20261211000000_purchase_invoices.sql, then drop customer_refunds,
-- supplier_refunds and price_change_log (export them first).
-- ════════════════════════════════════════════════════════════════════════════

begin;

-- Internal helpers live in a schema the API does not expose
create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated;

-- ─── Change history ────────────────────────────────────────────────────────

create table if not exists public.price_change_log (
  id uuid primary key default gen_random_uuid(),
  entity_type text not null check (entity_type in (
    'product', 'sales_invoice', 'purchase_invoice', 'supplier_bill',
    'finance_entry', 'staff', 'account', 'supplier')),
  entity_id uuid not null,
  field text not null,
  label text,
  old_value numeric(14,2),
  new_value numeric(14,2),
  details jsonb,
  note text,
  changed_by uuid default auth.uid(),
  changed_at timestamptz not null default now()
);

create index if not exists price_change_log_entity_idx on public.price_change_log (entity_type, entity_id, changed_at);
create index if not exists price_change_log_time_idx on public.price_change_log (changed_at desc);

alter table public.price_change_log enable row level security;
drop policy if exists admin_read on public.price_change_log;
create policy admin_read on public.price_change_log for select to authenticated using (public.is_app_admin());
drop policy if exists admin_insert on public.price_change_log;
create policy admin_insert on public.price_change_log for insert to authenticated with check (public.is_app_admin());
revoke all on public.price_change_log from anon;
revoke update, delete, truncate, references, trigger on public.price_change_log from authenticated;
grant select, insert on public.price_change_log to authenticated;

create or replace function public.finance_guard_price_log()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    if coalesce(current_setting('app.price_log', true), '') <> 'on' then
      raise exception 'Price history is recorded automatically when a price is changed.';
    end if;
    new.changed_by := auth.uid();
    new.changed_at := now();
    return new;
  end if;
  raise exception 'Price history cannot be changed or deleted.';
end;
$$;

drop trigger if exists trg_price_change_log_guard on public.price_change_log;
create trigger trg_price_change_log_guard before insert or update or delete on public.price_change_log
  for each row execute function public.finance_guard_price_log();

-- Internal helper: write one history row
create or replace function private.price_log_write(
  p_entity_type text, p_entity_id uuid, p_field text, p_label text,
  p_old numeric, p_new numeric, p_details jsonb, p_note text
)
returns void
language plpgsql
set search_path = public
as $$
begin
  perform set_config('app.price_log', 'on', true);
  insert into price_change_log (entity_type, entity_id, field, label, old_value, new_value, details, note)
  values (p_entity_type, p_entity_id, p_field, p_label, p_old, p_new, p_details, nullif(trim(coalesce(p_note, '')), ''));
  perform set_config('app.price_log', 'off', true);
end;
$$;

-- ─── Automatic history for simple records ──────────────────────────────────
-- Trigger args: entity_type, label column, then the price/amount columns.
-- Inside a correct_* function (app.price_correction = on) the function writes
-- its own, more detailed history, so the trigger stays quiet.

create or replace function public.log_price_change()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_old jsonb := to_jsonb(old);
  v_new jsonb := to_jsonb(new);
  v_col text;
  v_details jsonb := null;
begin
  if coalesce(current_setting('app.price_correction', true), '') = 'on' then
    return new;
  end if;
  if coalesce(current_setting('app.purchase_rpc', true), '') = 'on' then
    v_details := jsonb_build_object('source', 'purchase invoice');
  end if;
  for i in 2 .. tg_nargs - 1 loop
    v_col := tg_argv[i];
    if (v_old->>v_col)::numeric is distinct from (v_new->>v_col)::numeric then
      perform private.price_log_write(
        tg_argv[0], (v_new->>'id')::uuid, v_col, v_new->>tg_argv[1],
        (v_old->>v_col)::numeric, (v_new->>v_col)::numeric, v_details, null);
    end if;
  end loop;
  return new;
end;
$$;

drop trigger if exists trg_products_price_log on public.products;
create trigger trg_products_price_log after update of unit_price, cost_price on public.products
  for each row execute function public.log_price_change('product', 'name', 'unit_price', 'cost_price');
drop trigger if exists trg_finance_entries_price_log on public.finance_entries;
create trigger trg_finance_entries_price_log after update of amount on public.finance_entries
  for each row execute function public.log_price_change('finance_entry', 'category', 'amount');
drop trigger if exists trg_staff_price_log on public.staff;
create trigger trg_staff_price_log after update of monthly_salary on public.staff
  for each row execute function public.log_price_change('staff', 'name', 'monthly_salary');
drop trigger if exists trg_finance_accounts_price_log on public.finance_accounts;
create trigger trg_finance_accounts_price_log after update of opening_balance on public.finance_accounts
  for each row execute function public.log_price_change('account', 'name', 'opening_balance');
drop trigger if exists trg_suppliers_price_log on public.suppliers;
create trigger trg_suppliers_price_log after update of opening_balance on public.suppliers
  for each row execute function public.log_price_change('supplier', 'name', 'opening_balance');
drop trigger if exists trg_supplier_bills_price_log on public.supplier_bills;
create trigger trg_supplier_bills_price_log after update of amount on public.supplier_bills
  for each row execute function public.log_price_change('supplier_bill', 'bill_number', 'amount');

-- ─── "Corrected" marker ────────────────────────────────────────────────────

alter table public.invoices add column if not exists price_corrected_at timestamptz;
alter table public.supplier_bills add column if not exists price_corrected_at timestamptz;

-- ─── Refunds created by a price correction ─────────────────────────────────

create table if not exists public.customer_refunds (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices(id),
  amount numeric(12,2) not null check (amount > 0),
  payment_method text not null check (payment_method in ('cash', 'upi', 'bank_transfer')),
  refund_date date not null default current_date,
  note text,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);
create index if not exists customer_refunds_invoice_idx on public.customer_refunds (invoice_id);

create table if not exists public.supplier_refunds (
  id uuid primary key default gen_random_uuid(),
  supplier_id uuid not null references public.suppliers(id),
  supplier_bill_id uuid references public.supplier_bills(id),
  amount numeric(12,2) not null check (amount > 0),
  payment_mode text not null check (payment_mode in ('cash', 'upi', 'bank')),
  account_id uuid references public.finance_accounts(id),
  refund_date date not null default current_date,
  note text,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);
create index if not exists supplier_refunds_supplier_idx on public.supplier_refunds (supplier_id);

-- Refunds are written only by the correction functions and never edited
create or replace function public.finance_guard_refund()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' and coalesce(current_setting('app.price_correction', true), '') = 'on' then
    new.created_by := auth.uid();
    return new;
  end if;
  raise exception 'Refunds are recorded by a price correction and cannot be changed or deleted.';
end;
$$;

do $$
declare t text;
begin
  foreach t in array array['customer_refunds', 'supplier_refunds'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists admin_all on public.%I', t);
    execute format('create policy admin_all on public.%I for all to authenticated using (public.is_app_admin()) with check (public.is_app_admin())', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('revoke truncate, references, trigger on public.%I from authenticated', t);
    execute format('grant select, insert on public.%I to authenticated', t);
    execute format('drop trigger if exists trg_%s_guard on public.%I', t, t);
    execute format('create trigger trg_%s_guard before insert or update or delete on public.%I for each row execute function public.finance_guard_refund()', t, t);
  end loop;
end $$;

-- The account must be active and match the mode (same check as payments)
drop trigger if exists trg_supplier_refunds_account on public.supplier_refunds;
create trigger trg_supplier_refunds_account before insert on public.supplier_refunds
  for each row execute function public.finance_check_account();

-- ─── Purchase lines may change only through a price correction ─────────────

create or replace function public.finance_guard_purchase_item()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' and coalesce(current_setting('app.purchase_rpc', true), '') = 'on' then
    return new;
  end if;
  if tg_op = 'UPDATE' and coalesce(current_setting('app.price_correction', true), '') = 'on'
     and new.quantity = old.quantity and new.product_id is not distinct from old.product_id
     and new.bill_id = old.bill_id then
    return new;
  end if;
  if tg_op = 'INSERT' then
    raise exception 'Purchase invoice lines are saved with the purchase invoice and cannot be changed. Cancel the invoice and enter it again.';
  end if;
  raise exception 'Purchase invoice lines cannot be changed here. Use "Correct prices" on the purchase invoice.';
end;
$$;

-- ─── Ledger and balances include refunds ───────────────────────────────────

create or replace view public.money_ledger
with (security_invoker = true) as
  with customer_payments as (
    select p.*,
           case p.payment_method::text when 'cash' then 'cash' when 'upi' then 'upi' else 'bank' end as mode,
           (
             select d.account_id from finance_default_accounts d
             where d.kind = case p.payment_method::text when 'cash' then 'cash' when 'upi' then 'upi' else 'bank' end
               and d.effective_from <= p.created_at
             order by d.effective_from desc
             limit 1
           ) as account_id
    from payments p
    where p.status::text in ('completed', 'refunded')
  )
  select
    (cp.payment_date at time zone 'Asia/Kolkata')::date as entry_date,
    'customer_payment'::text as source,
    1 as direction,
    cp.amount,
    cp.mode,
    cp.account_id,
    'Payment for invoice ' || coalesce(i.invoice_number, '') as description,
    coalesce(c.name, '') as party,
    cp.id as source_id
  from customer_payments cp
  left join invoices i on i.id = cp.invoice_id
  left join customers c on c.id = i.customer_id

  union all
  select (cp.updated_at at time zone 'Asia/Kolkata')::date, 'customer_refund', -1,
         cp.amount, cp.mode, cp.account_id,
         'Refund for cancelled invoice ' || coalesce(i.invoice_number, ''),
         coalesce(c.name, ''), cp.id
  from customer_payments cp
  left join invoices i on i.id = cp.invoice_id
  left join customers c on c.id = i.customer_id
  where cp.status::text = 'refunded'

  union all
  -- Excess refunded after a price correction, from the default account of
  -- that mode at the time of the refund
  select r.refund_date, 'customer_refund', -1, r.amount,
         case r.payment_method when 'cash' then 'cash' when 'upi' then 'upi' else 'bank' end,
         (
           select d.account_id from finance_default_accounts d
           where d.kind = case r.payment_method when 'cash' then 'cash' when 'upi' then 'upi' else 'bank' end
             and d.effective_from <= r.created_at
           order by d.effective_from desc
           limit 1
         ),
         'Refund after price correction – invoice ' || coalesce(i.invoice_number, ''),
         coalesce(c.name, ''), r.id
  from customer_refunds r
  left join invoices i on i.id = r.invoice_id
  left join customers c on c.id = i.customer_id

  union all
  select e.entry_date, e.entry_type,
         case e.entry_type when 'income' then 1 else -1 end,
         e.amount, e.payment_mode, e.account_id,
         e.category || coalesce(' – ' || nullif(e.description, ''), ''),
         '', e.id
  from finance_entries e

  union all
  select s.payment_date, 'salary', -1, s.amount, s.payment_mode, s.account_id,
         'Salary for ' || to_char(s.salary_month, 'Mon YYYY'),
         st.name, s.id
  from salary_payments s
  join staff st on st.id = s.staff_id

  union all
  select sp.payment_date, 'supplier_payment', -1, sp.amount, sp.payment_mode, sp.account_id,
         'Supplier payment' || coalesce(' – bill ' || nullif(b.bill_number, ''), ''),
         su.name, sp.id
  from supplier_payments sp
  join suppliers su on su.id = sp.supplier_id
  left join supplier_bills b on b.id = sp.supplier_bill_id

  union all
  -- Money the supplier paid back after a price correction
  select sr.refund_date, 'supplier_refund', 1, sr.amount, sr.payment_mode, sr.account_id,
         'Refund from supplier after price correction' || coalesce(' – bill ' || nullif(b.bill_number, ''), ''),
         su.name, sr.id
  from supplier_refunds sr
  join suppliers su on su.id = sr.supplier_id
  left join supplier_bills b on b.id = sr.supplier_bill_id

  union all
  select t.transfer_date, 'transfer_out', -1, t.amount, fa.kind, t.from_account_id,
         'Transfer to ' || ta.name || coalesce(' – ' || nullif(t.notes, ''), ''), '', t.id
  from account_transfers t
  join finance_accounts fa on fa.id = t.from_account_id
  join finance_accounts ta on ta.id = t.to_account_id

  union all
  select t.transfer_date, 'transfer_in', 1, t.amount, ta.kind, t.to_account_id,
         'Transfer from ' || fa.name || coalesce(' – ' || nullif(t.notes, ''), ''), '', t.id
  from account_transfers t
  join finance_accounts fa on fa.id = t.from_account_id
  join finance_accounts ta on ta.id = t.to_account_id;

create or replace view public.supplier_balances
with (security_invoker = true) as
  select s.id, s.name, s.opening_balance,
         coalesce(b.billed, 0) as total_billed,
         coalesce(p.paid, 0) - coalesce(r.refunded, 0) as total_paid,
         s.opening_balance + coalesce(b.billed, 0) - coalesce(p.paid, 0) + coalesce(r.refunded, 0) as outstanding
  from suppliers s
  left join (
    select supplier_id, sum(amount) as billed
    from supplier_bills where status <> 'cancelled' group by supplier_id
  ) b on b.supplier_id = s.id
  left join (
    select supplier_id, sum(amount) as paid
    from supplier_payments group by supplier_id
  ) p on p.supplier_id = s.id
  left join (
    select supplier_id, sum(amount) as refunded
    from supplier_refunds group by supplier_id
  ) r on r.supplier_id = s.id;

revoke all on public.money_ledger, public.supplier_balances from anon;
grant select on public.money_ledger, public.supplier_balances to authenticated;

-- ─── correct_invoice_prices: confirmed sales invoice ────────────────────────
-- p_lines: [{item_id, unit_price, discount_percentage}] (only lines to change)
-- p_refund_method: 'cash' | 'upi' | 'bank_transfer', needed only when the new
-- total is below the amount already paid.
-- Line math matches create_invoice(); the overall discount keeps the same %.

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
  v_price numeric; v_dp numeric;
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
         total_amount, amount_paid, supply_type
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
  v_pct := case when coalesce(v_inv.subtotal, 0) > 0 then coalesce(v_inv.discount_amount, 0) / v_inv.subtotal * 100 else 0 end;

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

    if v_line is null then
      -- unchanged line: keep its stored amounts
      v_share := v_net - (v_item.total_amount - coalesce(v_item.tax_amount, 0));
      v_subtotal := v_subtotal + v_net;
      v_disc_total := v_disc_total + v_share;
      v_tax_total := v_tax_total + coalesce(v_item.tax_amount, 0);
      v_grand := v_grand + v_item.total_amount;
      continue;
    end if;

    v_price := round(coalesce((v_line->>'unit_price')::numeric, v_item.unit_price), 2);
    v_dp := coalesce((v_line->>'discount_percentage')::numeric, v_item.discount_percentage, 0);
    if v_price < 0 then
      raise exception 'Price for "%" cannot be negative.', v_item.description;
    end if;
    if v_dp < 0 or v_dp > 100 then
      raise exception 'Discount for "%" must be between 0 and 100%%.', v_item.description;
    end if;

    v_gross := round(v_item.quantity * v_price, 2);
    v_ldisc := round(v_gross * v_dp / 100, 2);
    v_net := v_gross - v_ldisc;
    v_share := round(v_net * v_pct / 100, 2);
    v_taxable := v_net - v_share;
    v_tax := case when v_supply = 'inter' then round(v_taxable * coalesce(v_item.tax_rate, 0) / 100, 2)
                  else 2 * round(v_taxable * coalesce(v_item.tax_rate, 0) / 200, 2) end;
    v_total := v_taxable + v_tax;

    v_subtotal := v_subtotal + v_net;
    v_disc_total := v_disc_total + v_share;
    v_tax_total := v_tax_total + v_tax;
    v_grand := v_grand + v_total;

    if v_price <> v_item.unit_price or v_dp <> coalesce(v_item.discount_percentage, 0) then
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
      if v_dp <> coalesce(v_item.discount_percentage, 0) then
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

-- ─── Shared: settle a supplier bill whose amount went down ─────────────────
-- Records money back from the supplier when the bill is now over-paid.

create or replace function private.price_correction_settle_bill(
  p_bill_id uuid, p_new_amount numeric, p_refund jsonb
)
returns numeric
language plpgsql
set search_path = public
as $$
declare
  v_bill record;
  v_excess numeric := 0;
  v_mode text := lower(trim(coalesce(p_refund->>'mode', '')));
begin
  select id, supplier_id, bill_number, amount_paid into v_bill from supplier_bills where id = p_bill_id;
  if v_bill.amount_paid > p_new_amount then
    v_excess := v_bill.amount_paid - p_new_amount;
    if v_mode not in ('cash', 'upi', 'bank') then
      raise exception 'You have paid % but the corrected bill is %. Choose where the % refunded by the supplier goes (Cash, UPI or Bank).',
        v_bill.amount_paid, p_new_amount, v_excess;
    end if;
    insert into supplier_refunds (supplier_id, supplier_bill_id, amount, payment_mode, account_id, note)
    values (v_bill.supplier_id, p_bill_id, v_excess, v_mode, nullif(p_refund->>'account_id', '')::uuid,
            'Excess after price correction');
  end if;
  return v_excess;
end;
$$;

-- ─── correct_purchase_invoice_prices ───────────────────────────────────────
-- p_lines: [{item_id, unit_cost, discount_percentage, tax_rate}]
-- p_refund: {mode, account_id} when the new total is below what was paid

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
    if v_rate not in (0, 5, 12, 18, 28) then
      raise exception 'Line % ("%"): GST must be 0, 5, 12, 18 or 28%%.', v_item.line_no, v_item.description;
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

-- ─── correct_supplier_bill_amount: amount-only bills ───────────────────────

create or replace function public.correct_supplier_bill_amount(
  p_bill_id uuid,
  p_amount numeric,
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
  v_amount numeric := round(coalesce(p_amount, 0), 2);
  v_excess numeric;
  v_paid numeric;
  v_status text;
begin
  if not public.is_app_admin() then
    raise exception 'Not authorised';
  end if;
  if v_amount <= 0 then
    raise exception 'The corrected amount must be greater than 0.';
  end if;

  select * into v_bill from supplier_bills where id = p_bill_id for update;
  if not found then
    raise exception 'Bill not found.';
  end if;
  if v_bill.is_purchase_invoice then
    raise exception 'This is a purchase invoice: use "Correct prices" on it to change item prices.';
  end if;
  if v_bill.status = 'cancelled' then
    raise exception 'A cancelled bill cannot be corrected.';
  end if;
  if v_bill.amount = v_amount then
    raise exception 'Nothing to change: the amount is the same.';
  end if;

  perform set_config('app.price_correction', 'on', true);

  v_excess := private.price_correction_settle_bill(p_bill_id, v_amount, p_refund);
  v_paid := v_bill.amount_paid - v_excess;
  v_status := case when v_paid = 0 then 'unpaid' when v_paid >= v_amount then 'paid' else 'partially_paid' end;

  perform set_config('app.finance_rpc', 'on', true);
  update supplier_bills
     set amount = v_amount, amount_paid = v_paid, status = v_status, price_corrected_at = now()
   where id = p_bill_id;
  perform set_config('app.finance_rpc', 'off', true);

  perform private.price_log_write('supplier_bill', p_bill_id, 'amount', coalesce(v_bill.bill_number, '(no number)'),
    v_bill.amount, v_amount,
    jsonb_build_object('paid_before', v_bill.amount_paid, 'paid_after', v_paid, 'refund', v_excess,
                       'status_before', v_bill.status, 'status_after', v_status), p_note);

  perform set_config('app.price_correction', 'off', true);

  return jsonb_build_object('amount', v_amount, 'amount_paid', v_paid, 'refund', v_excess, 'status', v_status);
end;
$$;

-- ─── Permissions ───────────────────────────────────────────────────────────

do $$
declare f text;
begin
  foreach f in array array[
    'public.finance_guard_price_log()', 'public.log_price_change()', 'public.finance_guard_refund()',
    'public.finance_guard_purchase_item()'
  ]
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;

  -- Helpers: callable by the correction functions (run as the admin), not via the API
  foreach f in array array[
    'private.price_log_write(text, uuid, text, text, numeric, numeric, jsonb, text)',
    'private.price_correction_settle_bill(uuid, numeric, jsonb)'
  ]
  loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;

  foreach f in array array[
    'public.correct_invoice_prices(uuid, jsonb, text, text)',
    'public.correct_purchase_invoice_prices(uuid, jsonb, jsonb, text)',
    'public.correct_supplier_bill_amount(uuid, numeric, jsonb, text)'
  ]
  loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;

commit;
