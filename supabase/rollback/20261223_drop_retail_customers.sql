-- Rollback for 20261223000000_retail_customers.sql
--
-- Takes the customer kind off again. Customers saved from Retail bills stay as
-- ordinary customers (nothing is deleted); they then show in the one shared
-- customer list again, as before the change. Run the matching app version
-- (before the Retail Customers change) together with this.

drop index if exists public.idx_customers_kind;
drop index if exists public.customers_retail_unique;
alter table public.customers drop constraint if exists customers_customer_kind_check;
alter table public.customers drop column if exists customer_kind;
