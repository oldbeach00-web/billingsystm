-- Audit batch 4b: cost of goods sold (audit report 18 Dec 2026: M15)
--
-- Each bill line keeps the product's cost price from the moment it was billed, so profit
-- is sales minus the cost of what was sold, and a later change to a product's cost price
-- no longer changes past days. Bills made before this change have no saved cost; the
-- reports use the product's current cost price for those.
--
-- Existing rows are not changed. Rollback: supabase/rollback/20261227_undo_cost_of_goods.sql

alter table public.invoice_items add column if not exists unit_cost numeric(12,2);
comment on column public.invoice_items.unit_cost is
  'The product''s cost price (before GST) when this line was billed. Null on lines billed before this column was added (the app then uses the current cost price).';

create or replace function public.invoice_item_cost()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.product_id is null then
    new.unit_cost := null;                      -- a custom line has no stock cost
  elsif tg_op = 'INSERT' then
    select cost_price into new.unit_cost from products where id = new.product_id;
  elsif new.product_id is distinct from old.product_id then
    select cost_price into new.unit_cost from products where id = new.product_id;
  else
    new.unit_cost := old.unit_cost;              -- a line's cost stays as it was when billed
  end if;
  return new;
end;
$$;
revoke all on function public.invoice_item_cost() from public, anon, authenticated;

drop trigger if exists trg_invoice_items_cost on public.invoice_items;
create trigger trg_invoice_items_cost before insert or update on public.invoice_items
  for each row execute function public.invoice_item_cost();
