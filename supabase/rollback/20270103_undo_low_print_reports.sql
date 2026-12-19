-- Rollback for 20270103000000_low_print_reports.sql (audit batch 11: L1, L2)
-- Puts back the return value functions as they were and drops the two customer indexes.

CREATE OR REPLACE FUNCTION private.return_line_value(p_line_qty numeric, p_line_taxable numeric, p_line_tax numeric, p_rate numeric, p_supply text, p_returned_qty numeric, p_returned_taxable numeric, p_returned_tax numeric, p_qty numeric)
 RETURNS TABLE(taxable numeric, tax numeric)
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select
    case when p_qty = p_line_qty - p_returned_qty then p_line_taxable - p_returned_taxable
         else round(p_line_taxable * p_qty / p_line_qty, 2) end,
    case when p_qty = p_line_qty - p_returned_qty then p_line_tax - p_returned_tax
         when p_supply = 'inter' then round(round(p_line_taxable * p_qty / p_line_qty, 2) * p_rate / 100, 2)
         else 2 * round(round(p_line_taxable * p_qty / p_line_qty, 2) * p_rate / 200, 2) end;
$function$

;

CREATE OR REPLACE FUNCTION private.sales_return_line_value(p_line_qty numeric, p_line_taxable numeric, p_line_tax numeric, p_rate numeric, p_supply text, p_returned_qty numeric, p_returned_taxable numeric, p_returned_tax numeric, p_qty numeric, p_inclusive boolean)
 RETURNS TABLE(taxable numeric, tax numeric)
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select v.taxable, v.tax
    from private.return_line_value(p_line_qty, p_line_taxable, p_line_tax, p_rate, p_supply,
                                   p_returned_qty, p_returned_taxable, p_returned_tax, p_qty) v
   where not coalesce(p_inclusive, false)
  union all
  select p_line_taxable - p_returned_taxable, p_line_tax - p_returned_tax
   where coalesce(p_inclusive, false) and p_qty = p_line_qty - p_returned_qty
  union all
  select g.taxable, g.tax
    from private.line_gst(round((p_line_taxable + p_line_tax) * p_qty / p_line_qty, 2), p_rate, p_supply, true) g
   where coalesce(p_inclusive, false) and p_qty <> p_line_qty - p_returned_qty;
$function$

;

drop index if exists public.customers_wholesale_unique;
drop index if exists public.customers_gstin_unique;
