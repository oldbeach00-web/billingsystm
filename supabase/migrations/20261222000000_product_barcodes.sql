-- ════════════════════════════════════════════════════════════════════════════
-- Product barcodes
--
-- Adds an optional Barcode Number to each product (typed, or scanned with a
-- USB barcode scanner). Every existing product starts with no barcode, so no
-- product, stock, price, GST or customer row changes.
--
-- * barcode: text, empty (null) unless one is saved
-- * a barcode is 1 to 64 printable characters with no spaces
-- * no two products can share a barcode (letter case ignored, so "ab12" and
--   "AB12" count as the same code, as the bill scan search does)
--
-- Rollback: supabase/rollback/20261222_drop_product_barcodes.sql
-- ════════════════════════════════════════════════════════════════════════════

alter table public.products
  add column if not exists barcode text;

alter table public.products
  drop constraint if exists products_barcode_format;
alter table public.products
  add constraint products_barcode_format
  check (barcode is null or barcode ~ '^[!-~]{1,64}$');

create unique index if not exists products_barcode_key
  on public.products (lower(barcode))
  where barcode is not null;

comment on column public.products.barcode is
  'Barcode Number (optional). Unique across products, ignoring letter case.';
