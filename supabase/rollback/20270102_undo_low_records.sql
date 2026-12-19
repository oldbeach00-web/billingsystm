-- Rollback for 20270102000000_low_records.sql (audit batch 10: L8, L10, L17, L20, L26, L28)
-- Kept on purpose: the stock movement kinds opening_stock and purchase_return (Postgres can't remove
-- enum values, and rows may use them) and the invoice_items.line_no column with its numbers.

do $rb$
declare
  v_src text;
  v_old text;
begin
  v_src := replace(pg_get_functiondef('public.create_purchase_return(uuid,date,jsonb,jsonb,text)'::regprocedure), chr(13), '');
  v_old := E'\'purchase_return\'::stock_movement_type, -v_stock.qty';
  if position(v_old in v_src) = 0 then raise exception 'create_purchase_return: text not found'; end if;
  execute replace(v_src, v_old, E'\'adjustment\'::stock_movement_type, -v_stock.qty');

  v_src := replace(pg_get_functiondef('public.adjust_stock(uuid,numeric,text,text)'::regprocedure), chr(13), '');
  v_old := E'not in (\'adjustment\', \'damage\', \'purchase\', \'opening_stock\') then';
  if position(v_old in v_src) = 0 then raise exception 'adjust_stock: text not found'; end if;
  execute replace(v_src, v_old, E'not in (\'adjustment\', \'damage\', \'purchase\') then');
end
$rb$;

alter table public.purchase_invoice_items drop constraint purchase_invoice_items_bill_id_line_no_key;
alter table public.purchase_invoice_items add constraint purchase_invoice_items_bill_id_line_no_key unique (bill_id, line_no);

drop trigger if exists trg_invoice_items_line_no on public.invoice_items;
drop function if exists private.invoice_items_line_no();
drop trigger if exists trg_products_tax_log on public.products;
drop function if exists private.log_product_tax_change();
drop index if exists public.categories_name_norm_key;
