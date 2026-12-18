-- ════════════════════════════════════════════════════════════════════════════
-- ROLLBACK for 20261222000000_product_barcodes.sql
--
-- Removes the Barcode Number column, its format rule and its unique index.
-- Any barcodes saved on products are lost; nothing else is touched.
-- Revert the app change (product barcode PR) first, because its Add/Edit
-- Product form saves the barcode column.
-- ════════════════════════════════════════════════════════════════════════════

begin;

drop index if exists public.products_barcode_key;
alter table public.products drop constraint if exists products_barcode_format;
alter table public.products drop column if exists barcode;

commit;
