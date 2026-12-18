-- Audit batch 1: database guards (audit report 18 Dec 2026: H2, M3, M5, M6, M8, M11, M20, L29)
--
-- 1. Sales money and stock rows (invoices, invoice_items, payments, stock_movements,
--    products.stock_quantity) can only be written by the billing functions. Direct API
--    writes are refused, products can't be hard-deleted, and stock history is add-only.
-- 2. Bills must use an active customer of the right kind (Retail bill -> Retail customer,
--    Wholesale bill -> Wholesale customer) and a due date on or after the issue date.
-- 3. Old create_invoice / create_purchase_invoice versions (GST added on top, 'card'
--    payments, no ₹ discounts) are removed. The app calls only the current versions.
-- 4. NaN is refused in money, quantity and stock columns.
-- 5. A bill's paid amount must stay between 0 and its total (checked at commit).
-- 6. Supplier payments can't be inserted directly (only through Pay Supplier).
-- 7. A supplier can't have two live bills with the same bill number.
--
-- Existing rows are not changed. Rollback: supabase/rollback/20261224_drop_database_guards.sql

-- 1. Billing functions switch the guard off for their own transaction --------------------
--    Each function below is recreated from its current definition with one line added
--    straight after its first BEGIN:  perform set_config('app.sales_rpc', 'on', true);
--    (the same pattern the finance functions already use with app.finance_rpc).
do $guard$
declare
  f text;
  d text;
  d2 text;
begin
  foreach f in array array[
    'public.adjust_stock(uuid,numeric,text,text)',
    'public.cancel_invoice(uuid,text,boolean)',
    'public.cancel_supplier_bill(uuid)',
    'public.correct_customer_payment(uuid,numeric,text,text)',
    'public.correct_invoice_prices(uuid,jsonb,text,text)',
    'public.correct_purchase_invoice_prices(uuid,jsonb,jsonb,text)',
    'public.correct_supplier_bill_amount(uuid,numeric,jsonb,text)',
    'public.create_invoice(uuid,boolean,date,date,text,numeric,text,jsonb,jsonb,text)',
    'public.create_purchase_invoice(uuid,text,date,date,text,text,boolean,boolean,jsonb,jsonb,text,numeric)',
    'public.create_purchase_return(uuid,date,jsonb,jsonb,text)',
    'public.create_sales_return(uuid,date,jsonb,text,text)',
    'public.edit_invoice(uuid,date,text,jsonb,text,numeric,text,text)',
    'public.edit_purchase_invoice(uuid,text,date,date,text,text,jsonb,text,numeric,jsonb,text)',
    'public.record_payment(uuid,numeric,text,date,text)'
  ] loop
    d := pg_get_functiondef(f::regprocedure);
    if position('app.sales_rpc' in d) > 0 then
      continue;  -- already done
    end if;
    d2 := regexp_replace(d, '^([ \t]*begin[ \t\r]*)$',
      E'\\1\n  perform set_config(''app.sales_rpc'', ''on'', true);', 'ni');
    if d2 = d then
      raise exception 'No BEGIN line found in %', f;
    end if;
    execute d2;
  end loop;
end
$guard$;

create or replace function public.sales_guard()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_rpc boolean := coalesce(current_setting('app.sales_rpc', true), '') = 'on';
begin
  if tg_table_name = 'products' then
    if tg_op = 'DELETE' then
      raise exception 'Products can''t be deleted because bills and stock history use them. Archive the product instead.';
    end if;
    if not v_rpc then
      if tg_op = 'INSERT' and coalesce(new.stock_quantity, 0) <> 0 then
        raise exception 'A new product starts with 0 stock; opening stock is added with a stock adjustment.';
      end if;
      if tg_op = 'UPDATE' and new.stock_quantity is distinct from old.stock_quantity then
        raise exception 'Stock changes only through bills, purchases, returns or a stock adjustment.';
      end if;
    end if;
    return coalesce(new, old);
  end if;

  if tg_table_name = 'stock_movements' and tg_op <> 'INSERT' then
    raise exception 'Stock history can''t be changed or deleted.';
  end if;

  if not v_rpc then
    raise exception 'This % record can only be changed through the billing screens.',
      replace(tg_table_name, '_', ' ');
  end if;
  return coalesce(new, old);
end;
$$;
revoke all on function public.sales_guard() from public, anon, authenticated;

create trigger trg_invoices_guard before insert or update or delete on public.invoices
  for each row execute function public.sales_guard();
create trigger trg_invoice_items_guard before insert or update or delete on public.invoice_items
  for each row execute function public.sales_guard();
create trigger trg_payments_guard before insert or update or delete on public.payments
  for each row execute function public.sales_guard();
create trigger trg_stock_movements_guard before insert or update or delete on public.stock_movements
  for each row execute function public.sales_guard();
create trigger trg_products_guard before insert or update or delete on public.products
  for each row execute function public.sales_guard();

-- Stock history is never removed together with a product
alter table public.stock_movements drop constraint stock_movements_product_id_fkey;
alter table public.stock_movements add constraint stock_movements_product_id_fkey
  foreign key (product_id) references public.products(id) on delete restrict;

-- 2. Customer rules on new bills ------------------------------------------------------------
create or replace function public.invoice_customer_rules()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_cust record;
begin
  if new.due_date < new.issue_date then
    raise exception 'The due date can''t be before the bill date.';
  end if;
  if tg_op = 'INSERT'
     or new.customer_id is distinct from old.customer_id
     or new.price_type is distinct from old.price_type then
    if new.customer_id is null then
      raise exception 'A bill needs a customer.';
    end if;
    select is_active, customer_kind into v_cust from customers where id = new.customer_id;
    if not found then
      raise exception 'Customer not found.';
    end if;
    if not v_cust.is_active then
      raise exception 'This customer is archived. Restore the customer or choose another.';
    end if;
    if new.price_type = 'wholesale' and v_cust.customer_kind <> 'wholesale' then
      raise exception 'A Wholesale bill needs a customer from the Wholesale customers list.';
    end if;
    if new.price_type = 'retail' and v_cust.customer_kind <> 'retail' then
      raise exception 'A Retail bill needs a Retail customer.';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.invoice_customer_rules() from public, anon, authenticated;

create trigger trg_invoices_customer_rules before insert or update of customer_id, price_type, issue_date, due_date
  on public.invoices for each row execute function public.invoice_customer_rules();

-- 3. Old function versions ------------------------------------------------------------------
drop function if exists public.create_invoice(uuid, boolean, date, date, numeric, numeric, text, text, jsonb);
drop function if exists public.create_invoice(uuid, boolean, date, date, numeric, text, jsonb, jsonb);
drop function if exists public.create_purchase_invoice(uuid, text, date, date, text, text, boolean, boolean, jsonb, jsonb);

-- 4. No NaN ---------------------------------------------------------------------------------
alter table public.invoices add constraint invoices_amounts_not_nan check (
  subtotal < 'NaN'::numeric and tax_amount < 'NaN'::numeric and discount_amount < 'NaN'::numeric
  and total_amount < 'NaN'::numeric and amount_paid < 'NaN'::numeric);
alter table public.invoice_items add constraint invoice_items_amounts_not_nan check (
  quantity < 'NaN'::numeric and unit_price < 'NaN'::numeric and discount_amount < 'NaN'::numeric
  and tax_amount < 'NaN'::numeric and total_amount < 'NaN'::numeric);
alter table public.payments add constraint payments_amount_not_nan check (amount < 'NaN'::numeric);
alter table public.products add constraint products_numbers_not_nan check (
  stock_quantity < 'NaN'::numeric and unit_price < 'NaN'::numeric and cost_price < 'NaN'::numeric);
alter table public.products add constraint products_stock_not_negative check (stock_quantity >= 0);
alter table public.stock_movements add constraint stock_movements_quantity_not_nan check (quantity < 'NaN'::numeric);
alter table public.supplier_bills add constraint supplier_bills_amounts_not_nan check (
  amount < 'NaN'::numeric and amount_paid < 'NaN'::numeric);
alter table public.purchase_invoice_items add constraint purchase_invoice_items_not_nan check (
  quantity < 'NaN'::numeric and unit_cost < 'NaN'::numeric and total_amount < 'NaN'::numeric);
alter table public.supplier_payments add constraint supplier_payments_amount_not_nan check (amount < 'NaN'::numeric);

-- 5. Paid amount stays between 0 and the total (checked when the transaction commits, so a
--    function may pass through an in-between state)
create or replace function public.invoice_paid_in_range()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v record;
begin
  select invoice_number, amount_paid, total_amount into v from invoices where id = new.id;
  if not found then
    return null;
  end if;
  if v.amount_paid < 0 then
    raise exception 'Paid amount on bill % can''t go below zero.', v.invoice_number;
  end if;
  if v.amount_paid > v.total_amount then
    raise exception 'Paid amount on bill % can''t be more than its total.', v.invoice_number;
  end if;
  return null;
end;
$$;
revoke all on function public.invoice_paid_in_range() from public, anon, authenticated;

create constraint trigger trg_invoices_paid_in_range
  after insert or update of amount_paid, total_amount on public.invoices
  deferrable initially deferred
  for each row execute function public.invoice_paid_in_range();

-- 6. Supplier payments only through Pay Supplier ---------------------------------------------
drop trigger trg_supplier_payments_guard on public.supplier_payments;
create trigger trg_supplier_payments_guard before insert or update or delete on public.supplier_payments
  for each row execute function public.finance_guard_supplier_payment();

-- 7. One live bill per supplier bill number -----------------------------------------------
create unique index supplier_bills_number_unique
  on public.supplier_bills (supplier_id, lower(btrim(bill_number)))
  where bill_number is not null and btrim(bill_number) <> '' and status <> 'cancelled';
