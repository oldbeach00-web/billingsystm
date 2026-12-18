-- ════════════════════════════════════════════════════════════════════════════
-- Retail customers
--
-- Customers are now of two kinds, kept apart in the Customers area:
--
-- * 'wholesale': added on the Customers page (Add Customer) and the only ones a
--   Wholesale bill can be made for. Every customer saved before this change
--   is classed 'wholesale', so they stay exactly where they are today.
-- * 'retail': saved automatically from a Retail bill (Retailer Name, optional
--   Phone Number) and offered again on later Retail bills.
--
-- No customer, invoice, payment or return row is changed or removed: each
-- existing customer only gets customer_kind = 'wholesale'.
--
-- The index stops the same retailer (same name ignoring case and extra spaces,
-- and same phone, or both with no phone) being saved twice while active.
--
-- Rollback: supabase/rollback/20261223_drop_retail_customers.sql
-- ════════════════════════════════════════════════════════════════════════════

alter table public.customers
  add column if not exists customer_kind text not null default 'wholesale';

alter table public.customers
  drop constraint if exists customers_customer_kind_check;
alter table public.customers
  add constraint customers_customer_kind_check
  check (customer_kind in ('retail', 'wholesale'));

create unique index if not exists customers_retail_unique
  on public.customers (
    lower(regexp_replace(btrim(name), '\s+', ' ', 'g')),
    coalesce(phone, '')
  )
  where customer_kind = 'retail' and is_active;

create index if not exists idx_customers_kind
  on public.customers (customer_kind);

comment on column public.customers.customer_kind is
  'retail = saved from a Retail bill; wholesale = added on the Customers page (Wholesale bills).';
