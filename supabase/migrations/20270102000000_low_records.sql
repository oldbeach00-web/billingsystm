-- Audit batch 10: low-priority stock and record fixes (audit report 18 Dec 2026: L8, L10, L17, L20, L26, L28)
--
-- L10: goods returned to a supplier are recorded as "purchase_return" in the stock history, not "adjustment".
-- L17: a new product's opening stock is recorded as "opening_stock", not "purchase".
-- L8:  editing a purchase invoice can renumber its lines in any order (the line number check runs at the end).
-- L20: each new bill line gets a line number, so reprints keep the order the lines were entered in.
-- L26: a product's GST rate, GST on/off and HSN changes are recorded in Change History (record_change_log).
-- L28: two categories can't have the same name (any case, spaces ignored); the live data has no duplicates.
--
-- Existing rows are not changed. Rollback: supabase/rollback/20270102_undo_low_records.sql
-- Live function text can have Windows line ends: they are removed before the text edits.

alter type public.stock_movement_type add value if not exists 'opening_stock';
alter type public.stock_movement_type add value if not exists 'purchase_return';

do $mig$
declare
  v_src text;
  v_old text;
begin
  -- L10
  v_src := replace(pg_get_functiondef('public.create_purchase_return(uuid,date,jsonb,jsonb,text)'::regprocedure), chr(13), '');
  v_old := E'\'adjustment\'::stock_movement_type, -v_stock.qty';
  if (length(v_src) - length(replace(v_src, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'create_purchase_return: expected text not found once';
  end if;
  execute replace(v_src, v_old, E'\'purchase_return\'::stock_movement_type, -v_stock.qty');

  -- L17: adjust_stock also takes opening_stock ('purchase' stays allowed for screens not yet updated)
  v_src := replace(pg_get_functiondef('public.adjust_stock(uuid,numeric,text,text)'::regprocedure), chr(13), '');
  v_old := E'not in (\'adjustment\', \'damage\', \'purchase\') then';
  if (length(v_src) - length(replace(v_src, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'adjust_stock: expected text not found once';
  end if;
  execute replace(v_src, v_old, E'not in (\'adjustment\', \'damage\', \'purchase\', \'opening_stock\') then');
end
$mig$;

-- L8
alter table public.purchase_invoice_items drop constraint purchase_invoice_items_bill_id_line_no_key;
alter table public.purchase_invoice_items add constraint purchase_invoice_items_bill_id_line_no_key
  unique (bill_id, line_no) deferrable initially deferred;

-- L20
alter table public.invoice_items add column if not exists line_no integer;

create or replace function private.invoice_items_line_no()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.line_no is null then
    -- after the bill's existing lines (older bills have lines without a number)
    select coalesce(max(i.line_no), count(*)) + 1 into new.line_no
      from public.invoice_items i where i.invoice_id = new.invoice_id;
  end if;
  return new;
end;
$$;
drop trigger if exists trg_invoice_items_line_no on public.invoice_items;
create trigger trg_invoice_items_line_no
  before insert on public.invoice_items
  for each row execute function private.invoice_items_line_no();

-- L26
create or replace function private.log_product_tax_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.tax_rate is distinct from new.tax_rate
     or old.gst_applicable is distinct from new.gst_applicable
     or old.hsn_sac is distinct from new.hsn_sac then
    insert into public.record_change_log (entity_type, entity_id, action, label, old_values, new_values)
    values ('product', old.id::text, 'changed', old.name,
            jsonb_build_object('tax_rate', old.tax_rate, 'gst_applicable', old.gst_applicable, 'hsn_sac', old.hsn_sac),
            jsonb_build_object('tax_rate', new.tax_rate, 'gst_applicable', new.gst_applicable, 'hsn_sac', new.hsn_sac));
  end if;
  return null;
end;
$$;
revoke all on function private.log_product_tax_change() from public, anon, authenticated;
drop trigger if exists trg_products_tax_log on public.products;
create trigger trg_products_tax_log
  after update of tax_rate, gst_applicable, hsn_sac on public.products
  for each row execute function private.log_product_tax_change();

-- L28
create unique index if not exists categories_name_norm_key on public.categories (lower(btrim(name)));
