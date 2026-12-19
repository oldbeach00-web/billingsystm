-- Audit batch 11: low-priority return and customer fixes (audit report 18 Dec 2026: L1, L2)
--
-- L2: returning part of a line, a unit at a time, can no longer give back more GST (or value) than
--     is left on that line; the last return gets exactly what is left, never below zero.
--     Applies to customer returns (GST-inclusive and GST-on-top bills) and supplier returns.
-- L1: two active wholesale customers can't have the same name and phone, and two active customers
--     can't have the same GSTIN (the live data has no such duplicates).
--
-- Existing rows are not changed. Rollback: supabase/rollback/20270103_undo_low_print_reports.sql

create or replace function private.return_line_value(p_line_qty numeric, p_line_taxable numeric, p_line_tax numeric, p_rate numeric, p_supply text, p_returned_qty numeric, p_returned_taxable numeric, p_returned_tax numeric, p_qty numeric)
returns table(taxable numeric, tax numeric)
language sql
immutable
set search_path to ''
as $function$
  select
    case when p_qty = p_line_qty - p_returned_qty then p_line_taxable - p_returned_taxable
         else least(round(p_line_taxable * p_qty / p_line_qty, 2), greatest(p_line_taxable - p_returned_taxable, 0)) end,
    case when p_qty = p_line_qty - p_returned_qty then p_line_tax - p_returned_tax
         else least(
           case when p_supply = 'inter' then round(round(p_line_taxable * p_qty / p_line_qty, 2) * p_rate / 100, 2)
                else 2 * round(round(p_line_taxable * p_qty / p_line_qty, 2) * p_rate / 200, 2) end,
           greatest(p_line_tax - p_returned_tax, 0)) end;
$function$;

create or replace function private.sales_return_line_value(p_line_qty numeric, p_line_taxable numeric, p_line_tax numeric, p_rate numeric, p_supply text, p_returned_qty numeric, p_returned_taxable numeric, p_returned_tax numeric, p_qty numeric, p_inclusive boolean)
returns table(taxable numeric, tax numeric)
language sql
immutable
set search_path to ''
as $function$
  select v.taxable, v.tax
    from private.return_line_value(p_line_qty, p_line_taxable, p_line_tax, p_rate, p_supply,
                                   p_returned_qty, p_returned_taxable, p_returned_tax, p_qty) v
   where not coalesce(p_inclusive, false)
  union all
  select p_line_taxable - p_returned_taxable, p_line_tax - p_returned_tax
   where coalesce(p_inclusive, false) and p_qty = p_line_qty - p_returned_qty
  union all
  -- a part return: its share of the line, never more value or GST than is left on the line
  select s.amount - least(g.tax, greatest(p_line_tax - p_returned_tax, 0)),
         least(g.tax, greatest(p_line_tax - p_returned_tax, 0))
    from (select least(round((p_line_taxable + p_line_tax) * p_qty / p_line_qty, 2),
                       greatest(p_line_taxable + p_line_tax - p_returned_taxable - p_returned_tax, 0)) as amount) s,
         private.line_gst(s.amount, p_rate, p_supply, true) g
   where coalesce(p_inclusive, false) and p_qty <> p_line_qty - p_returned_qty;
$function$;

create unique index if not exists customers_wholesale_unique on public.customers
  (lower(regexp_replace(btrim(name), '\s+', ' ', 'g')), coalesce(phone, ''))
  where customer_kind = 'wholesale' and is_active;
create unique index if not exists customers_gstin_unique on public.customers (upper(btrim(gstin)))
  where gstin is not null and btrim(gstin) <> '' and is_active;
