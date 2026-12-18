-- Audit batch 6: products and accounts (audit report 18 Dec 2026: M19, M23)
--
-- M23: a SKU is saved without surrounding spaces, two products can't share a SKU that differs
--      only by letter case, and a SKU can't equal another product's barcode (or the other way
--      round), so a scan always finds one product.
-- M19: an account that still holds money can't be closed; its money would drop out of the totals.
--
-- Existing rows are not changed (live had no clashes on 18 Dec 2026).
-- Rollback: supabase/rollback/20261229_undo_stock_accounts.sql

create or replace function public.products_check_codes()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_other text;
begin
  new.sku := btrim(new.sku);
  new.barcode := nullif(btrim(new.barcode), '');
  if new.sku = '' then
    raise exception 'Enter a SKU for this product.';
  end if;

  select name into v_other from products
   where id <> new.id and lower(btrim(sku)) = lower(new.sku) limit 1;
  if found then
    raise exception 'SKU "%" is already used by "%" (SKUs are matched without regard to capital letters).', new.sku, v_other;
  end if;

  select name into v_other from products
   where id <> new.id and barcode is not null and lower(btrim(barcode)) = lower(new.sku) limit 1;
  if found then
    raise exception 'SKU "%" is the barcode of "%", so a scan could pick the wrong product. Use another SKU.', new.sku, v_other;
  end if;

  if new.barcode is not null then
    select name into v_other from products
     where id <> new.id and lower(btrim(sku)) = lower(new.barcode) limit 1;
    if found then
      raise exception 'Barcode "%" is the SKU of "%", so a scan could pick the wrong product. Use another barcode.', new.barcode, v_other;
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.products_check_codes() from public, anon, authenticated;

drop trigger if exists trg_products_codes on public.products;
create trigger trg_products_codes before insert or update of sku, barcode on public.products
  for each row execute function public.products_check_codes();

-- Backstop for two saves at the same moment
create unique index if not exists products_sku_norm_key on public.products (lower(btrim(sku)));

create or replace function public.finance_accounts_check_close()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_balance numeric;
begin
  if old.is_active and not new.is_active then
    select balance into v_balance from account_balances where id = new.id;
    if abs(coalesce(v_balance, 0)) >= 0.005 then
      raise exception 'Account "%" still holds ₹%. Move the money to another account with a transfer before closing it.',
        new.name, to_char(v_balance, 'FM99,99,99,990.00');
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.finance_accounts_check_close() from public, anon, authenticated;

drop trigger if exists trg_finance_accounts_close on public.finance_accounts;
create trigger trg_finance_accounts_close before update of is_active on public.finance_accounts
  for each row execute function public.finance_accounts_check_close();
