-- Audit batch 7: reprints keep the bill's own details (audit report 18 Dec 2026: M24)
--
-- Each new bill saves the customer's name, phone, address, GSTIN and state, and the shop's
-- name, address, phone, email, GSTIN and state, as they are when the bill is made. Reprints
-- use these, so a later change in Customers or Settings doesn't change bills already given out.
--
-- Existing bills are not changed: they keep printing with the current details.
-- Rollback: supabase/rollback/20261230_undo_saved_bill_details.sql (keeps the columns).

alter table public.invoices add column if not exists buyer_details jsonb;
alter table public.invoices add column if not exists seller_details jsonb;
comment on column public.invoices.buyer_details is
  'Customer name, phone, billing_address, gstin and state when the bill was made. Null on bills made before this column was added.';
comment on column public.invoices.seller_details is
  'Shop settings (shop_name, shop_address, shop_phone, shop_email, shop_gstin, shop_state) when the bill was made.';

create or replace function public.invoices_save_details()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  select jsonb_build_object('name', c.name, 'phone', c.phone, 'billing_address', c.billing_address,
                            'gstin', c.gstin, 'state', c.state)
    into new.buyer_details
    from customers c where c.id = new.customer_id;
  select coalesce(jsonb_object_agg(s.key, s.value), '{}'::jsonb)
    into new.seller_details
    from settings s
   where s.key in ('shop_name', 'shop_address', 'shop_phone', 'shop_email', 'shop_gstin', 'shop_state');
  return new;
end;
$$;
revoke all on function public.invoices_save_details() from public, anon, authenticated;

drop trigger if exists trg_invoices_save_details on public.invoices;
create trigger trg_invoices_save_details before insert on public.invoices
  for each row execute function public.invoices_save_details();
