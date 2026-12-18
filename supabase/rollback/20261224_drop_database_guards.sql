-- Rollback for 20261224000000_database_guards.sql (removes the guards; changes no rows).
-- The three old function versions it dropped are not recreated: the app never calls them.
drop trigger if exists trg_invoices_guard on public.invoices;
drop trigger if exists trg_invoice_items_guard on public.invoice_items;
drop trigger if exists trg_payments_guard on public.payments;
drop trigger if exists trg_stock_movements_guard on public.stock_movements;
drop trigger if exists trg_products_guard on public.products;
drop function if exists public.sales_guard();
drop trigger if exists trg_invoices_customer_rules on public.invoices;
drop function if exists public.invoice_customer_rules();
drop trigger if exists trg_invoices_paid_in_range on public.invoices;
drop function if exists public.invoice_paid_in_range();
alter table public.invoices drop constraint if exists invoices_amounts_not_nan;
alter table public.invoice_items drop constraint if exists invoice_items_amounts_not_nan;
alter table public.payments drop constraint if exists payments_amount_not_nan;
alter table public.products drop constraint if exists products_numbers_not_nan;
alter table public.products drop constraint if exists products_stock_not_negative;
alter table public.stock_movements drop constraint if exists stock_movements_quantity_not_nan;
alter table public.supplier_bills drop constraint if exists supplier_bills_amounts_not_nan;
alter table public.purchase_invoice_items drop constraint if exists purchase_invoice_items_not_nan;
alter table public.supplier_payments drop constraint if exists supplier_payments_amount_not_nan;
drop index if exists public.supplier_bills_number_unique;
drop trigger if exists trg_supplier_payments_guard on public.supplier_payments;
create trigger trg_supplier_payments_guard before delete or update on public.supplier_payments
  for each row execute function public.finance_guard_supplier_payment();
alter table public.stock_movements drop constraint stock_movements_product_id_fkey;
alter table public.stock_movements add constraint stock_movements_product_id_fkey
  foreign key (product_id) references public.products(id) on delete cascade;
-- Remove the guard line from the billing functions
do $undo$
declare
  r record;
  d text;
begin
  for r in select p.oid from pg_proc p where p.pronamespace = 'public'::regnamespace
             and pg_get_functiondef(p.oid) like '%perform set_config(''app.sales_rpc'', ''on'', true);%' loop
    d := replace(pg_get_functiondef(r.oid), E'\n  perform set_config(''app.sales_rpc'', ''on'', true);', '');
    execute d;
  end loop;
end
$undo$;
