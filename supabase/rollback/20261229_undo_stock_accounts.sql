-- Undo audit batch 6 (products and accounts). No rows are changed.
drop trigger if exists trg_finance_accounts_close on public.finance_accounts;
drop function if exists public.finance_accounts_check_close();
drop index if exists public.products_sku_norm_key;
drop trigger if exists trg_products_codes on public.products;
drop function if exists public.products_check_codes();
