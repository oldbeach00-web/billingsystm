-- ════════════════════════════════════════════════════════════════════════════
-- Sales Returns (credit notes) and Purchase Returns (debit notes).
--
-- Run AFTER 20261217000000_invoice_editing.sql. Back up first.
--
-- A return is a separate, numbered document against the original invoice,
-- which itself never changes:
--   • Sales Return SR-0001… against a customer bill: the returned items go
--     back into stock. Its value first reduces what the customer still owes
--     on that bill; anything above that is refunded (Cash / UPI / Bank).
--   • Purchase Return PR-0001… against a purchase invoice: the returned
--     items leave stock (if the invoice added them). Its value first reduces
--     what you owe the supplier on that invoice; anything above that is a
--     refund from the supplier into the account you choose.
--   • Each returned item is valued at what was actually charged for it on
--     the invoice (after all discounts) with GST at the invoiced rate.
--     Returning everything left on a line gives exactly the rest of that
--     line's value, so returns always add up to the invoice to the paisa.
--   • No item can be returned more than was sold / bought (minus earlier
--     returns). Purchase returns cannot remove stock that has been sold.
--   • After a return, the original invoice can no longer be edited, price-
--     corrected or cancelled (that would make the return wrong).
--   • Supplier balances subtract purchase returns. Customer dues, account
--     balances (refunds), the Available Investment Balance (refunds from
--     suppliers) and reports follow automatically.
--   • money_ledger: refund descriptions now use the refund's own note (e.g.
--     "Sales return SR-0001"); everything else is exactly as before.
--
-- Changes no existing data.
-- Rollback (only while no returns exist): drop the functions
--   create_sales_return / create_purchase_return, the five tables
--   (incl. return_sequences) and the four *_returns_lock triggers; re-run supplier_balances
--   from 20261213000000_price_corrections.sql and money_ledger from
--   20261216000000_investments.sql.
-- ════════════════════════════════════════════════════════════════════════════

begin;

-- Gap-free numbering: the counter row is updated inside the return's own
-- transaction, so a refused return does not use up a number.
create table if not exists public.return_sequences (
  kind text primary key check (kind in ('sales', 'purchase')),
  last_number integer not null default 0
);
insert into public.return_sequences (kind) values ('sales'), ('purchase') on conflict (kind) do nothing;
alter table public.return_sequences enable row level security;
revoke all on public.return_sequences from anon;
revoke insert, delete, truncate, references, trigger on public.return_sequences from authenticated;
grant select, update on public.return_sequences to authenticated;
drop policy if exists admin_all on public.return_sequences;
create policy admin_all on public.return_sequences for all to authenticated
  using (public.is_app_admin()) with check (public.is_app_admin());

-- ─── Tables ───────────────────────────────────────────────────────────────

create table if not exists public.sales_returns (
  id uuid primary key default gen_random_uuid(),
  return_number text not null unique,
  invoice_id uuid not null references public.invoices(id),
  customer_id uuid references public.customers(id),
  return_date date not null,
  reason text,
  taxable_amount numeric(12,2) not null,
  tax_amount numeric(12,2) not null,
  total_amount numeric(12,2) not null check (total_amount > 0),
  applied_to_due numeric(12,2) not null default 0 check (applied_to_due >= 0),
  refund_amount numeric(12,2) not null default 0 check (refund_amount >= 0),
  refund_method text,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  check (applied_to_due + refund_amount = total_amount)
);

create table if not exists public.sales_return_items (
  id uuid primary key default gen_random_uuid(),
  return_id uuid not null references public.sales_returns(id),
  invoice_item_id uuid not null references public.invoice_items(id),
  product_id uuid references public.products(id),
  description text not null,
  quantity numeric(12,2) not null check (quantity > 0),
  unit_value numeric(12,4) not null,
  taxable_amount numeric(12,2) not null,
  tax_rate numeric(5,2) not null,
  tax_amount numeric(12,2) not null,
  total_amount numeric(12,2) not null
);

create table if not exists public.purchase_returns (
  id uuid primary key default gen_random_uuid(),
  return_number text not null unique,
  bill_id uuid not null references public.supplier_bills(id),
  supplier_id uuid not null references public.suppliers(id),
  return_date date not null,
  reason text,
  taxable_amount numeric(12,2) not null,
  tax_amount numeric(12,2) not null,
  total_amount numeric(12,2) not null check (total_amount > 0),
  applied_to_due numeric(12,2) not null default 0 check (applied_to_due >= 0),
  refund_amount numeric(12,2) not null default 0 check (refund_amount >= 0),
  refund_mode text,
  refund_account_id uuid references public.finance_accounts(id),
  stock_updated boolean not null,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  check (applied_to_due + refund_amount = total_amount)
);

create table if not exists public.purchase_return_items (
  id uuid primary key default gen_random_uuid(),
  return_id uuid not null references public.purchase_returns(id),
  purchase_item_id uuid not null references public.purchase_invoice_items(id),
  product_id uuid references public.products(id),
  description text not null,
  quantity numeric(12,2) not null check (quantity > 0),
  unit_value numeric(12,4) not null,
  taxable_amount numeric(12,2) not null,
  tax_rate numeric(5,2) not null,
  tax_amount numeric(12,2) not null,
  total_amount numeric(12,2) not null
);

create index if not exists sales_returns_invoice_idx on public.sales_returns (invoice_id);
create index if not exists sales_returns_date_idx on public.sales_returns (return_date);
create index if not exists sales_return_items_line_idx on public.sales_return_items (invoice_item_id);
create index if not exists sales_return_items_return_idx on public.sales_return_items (return_id);
create index if not exists purchase_returns_bill_idx on public.purchase_returns (bill_id);
create index if not exists purchase_returns_date_idx on public.purchase_returns (return_date);
create index if not exists purchase_return_items_line_idx on public.purchase_return_items (purchase_item_id);
create index if not exists purchase_return_items_return_idx on public.purchase_return_items (return_id);

-- Return records are written only by the return functions, never changed
create or replace function public.finance_guard_return()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' and coalesce(current_setting('app.returns_rpc', true), '') = 'on' then
    return new;
  end if;
  raise exception 'Returns are recorded with "Sales return" / "Purchase return" and cannot be changed or deleted.';
end;
$$;

do $$
declare t text;
begin
  foreach t in array array['sales_returns', 'sales_return_items', 'purchase_returns', 'purchase_return_items']
  loop
    execute format('drop trigger if exists trg_%1$s_guard on public.%1$I', t);
    execute format('create trigger trg_%1$s_guard before insert or update or delete on public.%1$I
                      for each row execute function public.finance_guard_return()', t);
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('revoke truncate, references, trigger on public.%I from authenticated', t);
    execute format('drop policy if exists admin_all on public.%I', t);
    execute format('create policy admin_all on public.%I for all to authenticated
                      using (public.is_app_admin()) with check (public.is_app_admin())', t);
  end loop;
end $$;

-- ─── After a return, the original invoice is locked ───────────────────────

create or replace function public.returns_lock_invoice_items()
returns trigger
language plpgsql
set search_path = public
as $$
declare v_id uuid := coalesce(new.invoice_id, old.invoice_id);
begin
  if exists (select 1 from sales_returns where invoice_id = v_id) then
    raise exception 'Invoice % has a sales return, so its items can no longer be changed.',
      (select invoice_number from invoices where id = v_id);
  end if;
  return coalesce(new, old);
end;
$$;

create or replace function public.returns_lock_invoice()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.status::text = 'cancelled' and old.status::text <> 'cancelled'
     and exists (select 1 from sales_returns where invoice_id = new.id) then
    raise exception 'Invoice % has a sales return and cannot be cancelled.', new.invoice_number;
  end if;
  return new;
end;
$$;

create or replace function public.returns_lock_purchase_items()
returns trigger
language plpgsql
set search_path = public
as $$
declare v_id uuid := coalesce(new.bill_id, old.bill_id);
begin
  if exists (select 1 from purchase_returns where bill_id = v_id) then
    raise exception 'Purchase invoice % has a purchase return, so its items can no longer be changed.',
      coalesce((select bill_number from supplier_bills where id = v_id), '(no number)');
  end if;
  return coalesce(new, old);
end;
$$;

create or replace function public.returns_lock_bill()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.status = 'cancelled' and old.status <> 'cancelled'
     and exists (select 1 from purchase_returns where bill_id = new.id) then
    raise exception 'Purchase invoice % has a purchase return and cannot be cancelled.', coalesce(new.bill_number, '(no number)');
  end if;
  return new;
end;
$$;

drop trigger if exists trg_invoice_items_returns_lock on public.invoice_items;
create trigger trg_invoice_items_returns_lock before insert or update or delete on public.invoice_items
  for each row execute function public.returns_lock_invoice_items();
drop trigger if exists trg_invoices_returns_lock on public.invoices;
create trigger trg_invoices_returns_lock before update of status on public.invoices
  for each row execute function public.returns_lock_invoice();
drop trigger if exists trg_purchase_items_returns_lock on public.purchase_invoice_items;
create trigger trg_purchase_items_returns_lock before insert or update or delete on public.purchase_invoice_items
  for each row execute function public.returns_lock_purchase_items();
drop trigger if exists trg_supplier_bills_returns_lock on public.supplier_bills;
create trigger trg_supplier_bills_returns_lock before update of status on public.supplier_bills
  for each row execute function public.returns_lock_bill();

-- ─── Value of returned quantity of one invoice line ───────────────────────
-- Proportional share of the line's taxable value; GST at the line's rate.
-- The last units take exactly what is left, so the line adds up exactly.

create or replace function private.return_line_value(
  p_line_qty numeric, p_line_taxable numeric, p_line_tax numeric, p_rate numeric, p_supply text,
  p_returned_qty numeric, p_returned_taxable numeric, p_returned_tax numeric, p_qty numeric
)
returns table(taxable numeric, tax numeric)
language sql
immutable
set search_path = ''
as $$
  select
    case when p_qty = p_line_qty - p_returned_qty then p_line_taxable - p_returned_taxable
         else round(p_line_taxable * p_qty / p_line_qty, 2) end,
    case when p_qty = p_line_qty - p_returned_qty then p_line_tax - p_returned_tax
         when p_supply = 'inter' then round(round(p_line_taxable * p_qty / p_line_qty, 2) * p_rate / 100, 2)
         else 2 * round(round(p_line_taxable * p_qty / p_line_qty, 2) * p_rate / 200, 2) end;
$$;

revoke all on function private.return_line_value(numeric, numeric, numeric, numeric, text, numeric, numeric, numeric, numeric) from public;
grant execute on function private.return_line_value(numeric, numeric, numeric, numeric, text, numeric, numeric, numeric, numeric) to authenticated;

-- ─── Sales return ─────────────────────────────────────────────────────────
-- p_items: [{invoice_item_id, quantity}]
-- p_refund_method: 'cash' | 'upi' | 'bank_transfer', needed only when the
--   return is worth more than the customer still owes on the bill.

create or replace function public.create_sales_return(
  p_invoice_id uuid,
  p_return_date date,
  p_items jsonb,
  p_refund_method text,
  p_reason text
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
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
    select * into v_val from private.return_line_value(
      v_line.quantity, v_line.total_amount - coalesce(v_line.tax_amount, 0), coalesce(v_line.tax_amount, 0),
      coalesce(v_line.tax_rate, 0), case when v_inv.supply_type = 'inter' then 'inter' else 'intra' end,
      v_ret.qty, v_ret.taxable, v_ret.tax, v_qty);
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
$$;

revoke all on function public.create_sales_return(uuid, date, jsonb, text, text) from public, anon;
grant execute on function public.create_sales_return(uuid, date, jsonb, text, text) to authenticated;

-- ─── Purchase return ──────────────────────────────────────────────────────
-- p_items: [{item_id, quantity}] (purchase invoice lines)
-- p_refund: {mode, account_id}, needed only when the return is worth more
--   than you still owe on the invoice (the supplier pays the rest back).

create or replace function public.create_purchase_return(
  p_bill_id uuid,
  p_return_date date,
  p_items jsonb,
  p_refund jsonb,
  p_reason text
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_bill record;
  v_item jsonb;
  v_line record;
  v_ret record;
  v_val record;
  v_qty numeric;
  v_taxable numeric := 0; v_tax numeric := 0; v_total numeric;
  v_lines jsonb := '[]'::jsonb;
  v_applied numeric; v_refund numeric;
  v_mode text := lower(trim(coalesce(p_refund->>'mode', '')));
  v_return_id uuid;
  v_number text;
  v_seq integer;
  v_stock record;
  v_product record;
begin
  if not public.is_app_admin() then
    raise exception 'Not authorised';
  end if;

  select * into v_bill from supplier_bills where id = p_bill_id for update;
  if not found or not v_bill.is_purchase_invoice then
    raise exception 'Purchase invoice not found.';
  end if;
  if v_bill.status = 'cancelled' then
    raise exception 'A cancelled purchase invoice cannot have a return.';
  end if;
  if p_return_date is null or p_return_date < v_bill.bill_date then
    raise exception 'The return date cannot be before the invoice date (%).', to_char(v_bill.bill_date, 'DD Mon YYYY');
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Choose at least one item to return.';
  end if;
  if (select count(*) - count(distinct l->>'item_id') from jsonb_array_elements(p_items) l) > 0 then
    raise exception 'An item appears twice in the return.';
  end if;

  for v_item in select * from jsonb_array_elements(p_items)
  loop
    v_qty := (v_item->>'quantity')::numeric;
    select * into v_line from purchase_invoice_items
     where id = nullif(v_item->>'item_id', '')::uuid and bill_id = p_bill_id for update;
    if not found then
      raise exception 'An item does not belong to this purchase invoice.';
    end if;
    if v_qty is null or v_qty <= 0 then
      raise exception 'Return quantity for "%" must be greater than 0.', v_line.description;
    end if;
    if v_qty <> round(v_qty, 2) then
      raise exception 'Return quantity for "%" can have at most 2 decimals.', v_line.description;
    end if;
    select coalesce(sum(quantity), 0) as qty, coalesce(sum(taxable_amount), 0) as taxable, coalesce(sum(tax_amount), 0) as tax
      into v_ret from purchase_return_items where purchase_item_id = v_line.id;
    if v_qty > v_line.quantity - v_ret.qty then
      raise exception 'Only % of "%" can still be returned (bought %, already returned %).',
        trim_scale(v_line.quantity - v_ret.qty), v_line.description, trim_scale(v_line.quantity), trim_scale(v_ret.qty);
    end if;
    select * into v_val from private.return_line_value(
      v_line.quantity, v_line.taxable_amount, v_line.tax_amount, v_line.tax_rate,
      case when v_bill.supply_type = 'inter' then 'inter' else 'intra' end,
      v_ret.qty, v_ret.taxable, v_ret.tax, v_qty);
    v_taxable := v_taxable + v_val.taxable;
    v_tax := v_tax + v_val.tax;
    v_lines := v_lines || jsonb_build_object(
      'purchase_item_id', v_line.id, 'product_id', v_line.product_id, 'description', v_line.description,
      'quantity', v_qty, 'unit_value', round(v_val.taxable / v_qty, 4),
      'taxable_amount', v_val.taxable, 'tax_rate', v_line.tax_rate,
      'tax_amount', v_val.tax, 'total_amount', v_val.taxable + v_val.tax);
  end loop;

  v_total := v_taxable + v_tax;
  if v_total <= 0 then
    raise exception 'The returned items have no value.';
  end if;

  -- First reduce what you still owe on the invoice; the supplier refunds the rest
  v_applied := least(v_total, greatest(v_bill.amount - v_bill.amount_paid, 0));
  v_refund := v_total - v_applied;
  if v_refund > 0 and v_mode not in ('cash', 'upi', 'bank') then
    raise exception 'This return is worth % but you only owe % on this invoice. Choose where the % refunded by the supplier goes (Cash, UPI or Bank).',
      v_total, v_applied, v_refund;
  end if;

  update return_sequences set last_number = last_number + 1 where kind = 'purchase' returning last_number into v_seq;
  v_number := 'PR-' || lpad(v_seq::text, 4, '0');

  perform set_config('app.returns_rpc', 'on', true);
  insert into purchase_returns (return_number, bill_id, supplier_id, return_date, reason, taxable_amount, tax_amount,
                                total_amount, applied_to_due, refund_amount, refund_mode, refund_account_id, stock_updated)
  values (v_number, p_bill_id, v_bill.supplier_id, p_return_date, nullif(trim(coalesce(p_reason, '')), ''),
          v_taxable, v_tax, v_total, v_applied, v_refund,
          case when v_refund > 0 then v_mode end,
          case when v_refund > 0 then nullif(p_refund->>'account_id', '')::uuid end,
          v_bill.stock_updated)
  returning id into v_return_id;

  insert into purchase_return_items (return_id, purchase_item_id, product_id, description, quantity, unit_value,
                                     taxable_amount, tax_rate, tax_amount, total_amount)
  select v_return_id, (l->>'purchase_item_id')::uuid, (l->>'product_id')::uuid, l->>'description',
         (l->>'quantity')::numeric, (l->>'unit_value')::numeric, (l->>'taxable_amount')::numeric,
         (l->>'tax_rate')::numeric, (l->>'tax_amount')::numeric, (l->>'total_amount')::numeric
    from jsonb_array_elements(v_lines) l;
  perform set_config('app.returns_rpc', 'off', true);

  -- Returned goods leave stock, if this invoice put them in
  if v_bill.stock_updated then
    for v_stock in
      select (l->>'product_id')::uuid as product_id, sum((l->>'quantity')::numeric) as qty
        from jsonb_array_elements(v_lines) l where l->>'product_id' is not null
       group by 1 order by 1
    loop
      select id, name, stock_quantity into v_product from products where id = v_stock.product_id for update;
      if found then
        if v_product.stock_quantity < v_stock.qty then
          raise exception 'Cannot return % of "%": only % is in stock (the rest has been sold).',
            trim_scale(v_stock.qty), v_product.name, trim_scale(v_product.stock_quantity);
        end if;
        update products set stock_quantity = v_product.stock_quantity - v_stock.qty where id = v_stock.product_id;
        insert into stock_movements (product_id, movement_type, quantity, quantity_before, quantity_after,
                                     reference_id, reference_type, notes, created_by)
        values (v_stock.product_id, 'adjustment'::stock_movement_type, -v_stock.qty,
                v_product.stock_quantity, v_product.stock_quantity - v_stock.qty,
                v_return_id, 'purchase_return',
                'Purchase return ' || v_number || ' (invoice ' || coalesce(v_bill.bill_number, '(no number)') || ')', auth.uid());
      end if;
    end loop;
  end if;

  -- The invoice: the part applied to the due counts as settled; payments stay
  if v_applied > 0 then
    perform set_config('app.finance_rpc', 'on', true);
    update supplier_bills set amount_paid = amount_paid + v_applied where id = p_bill_id;
    perform set_config('app.finance_rpc', 'off', true);
  end if;

  if v_refund > 0 then
    perform set_config('app.price_correction', 'on', true);
    insert into supplier_refunds (supplier_id, supplier_bill_id, amount, payment_mode, account_id, refund_date, note)
    values (v_bill.supplier_id, p_bill_id, v_refund, v_mode, nullif(p_refund->>'account_id', '')::uuid,
            p_return_date, 'Purchase return ' || v_number);
    perform set_config('app.price_correction', 'off', true);
  end if;

  return jsonb_build_object('id', v_return_id, 'return_number', v_number, 'total_amount', v_total,
                            'tax_amount', v_tax, 'applied_to_due', v_applied, 'refund_amount', v_refund);
end;
$$;

revoke all on function public.create_purchase_return(uuid, date, jsonb, jsonb, text) from public, anon;
grant execute on function public.create_purchase_return(uuid, date, jsonb, jsonb, text) to authenticated;

-- ─── Supplier balances: as before, less purchase returns ──────────────────

create or replace view public.supplier_balances
with (security_invoker = true) as
  select s.id, s.name, s.opening_balance,
         coalesce(b.billed, 0) as total_billed,
         coalesce(p.paid, 0) - coalesce(r.refunded, 0) as total_paid,
         s.opening_balance + coalesce(b.billed, 0) - coalesce(p.paid, 0) + coalesce(r.refunded, 0)
           - coalesce(pr.returned, 0) as outstanding,
         coalesce(pr.returned, 0) as total_returned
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
  ) r on r.supplier_id = s.id
  left join (
    select supplier_id, sum(total_amount) as returned
    from purchase_returns group by supplier_id
  ) pr on pr.supplier_id = s.id;

-- ─── Ledger: refund descriptions use the refund's note ────────────────────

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
         coalesce(nullif(r.note, ''), 'Refund after price correction') || ' – invoice ' || coalesce(i.invoice_number, ''),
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
         coalesce(nullif(sr.note, ''), 'Refund from supplier after price correction') || coalesce(' – bill ' || nullif(b.bill_number, ''), ''),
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
  join finance_accounts ta on ta.id = t.to_account_id

  union all
  -- Money put into the business by an investor: in, but not income
  select iv.investment_date, 'investment', 1, iv.amount, iv.payment_mode, iv.account_id,
         'Investment' || coalesce(' – ' || nullif(iv.notes, ''), ''),
         iv.investor_name, iv.id
  from investments iv;

revoke all on public.money_ledger, public.supplier_balances from anon;
grant select on public.money_ledger, public.supplier_balances to authenticated;

commit;
