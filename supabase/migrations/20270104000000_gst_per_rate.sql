-- Audit batch 12 (audit report 18 Dec 2026: L4): GST per rate, not per line
--
-- Rounding GST on every line pushed the GST total up (or down) on bills with many cheap
-- lines (50 lines of ₹10 at 5% came out ₹0.20 high). A sales bill's GST for each rate is
-- now worked out once on that rate's total and spread back over its lines a paisa at a time
-- (2 paise for CGST + SGST, so the halves stay equal): larger lines first, earlier line on a tie.
-- With GST-inclusive prices only the GST/taxable split moves; the bill total stays the same.
-- Same maths as spreadGstByRate() in src/lib/billing.ts. Purchase invoices are unchanged.
--
-- Changes create_invoice (10-argument form), edit_invoice and correct_invoice_prices.
-- Existing bills are not changed. Rollback: supabase/rollback/20270104_undo_gst_per_rate.sql

create or replace function private.spread_gst_by_rate(p_lines jsonb, p_supply text, p_inclusive boolean)
returns jsonb
language plpgsql
immutable
set search_path to ''
as $function$
declare
  v_out jsonb := p_lines;
  v_unit numeric := case when p_supply = 'inter' then 0.01 else 0.02 end;
  v_rate numeric;
  v_base numeric;
  v_cur numeric;
  v_target numeric;
  v_order int[];
  v_steps int;
  v_dir int;
  v_i int;
  v_tax numeric;
  v_tot numeric;
  v_moved boolean;
begin
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) < 2 then
    return p_lines;
  end if;
  for v_rate in
    select distinct (l->>'tax_rate')::numeric
      from jsonb_array_elements(p_lines) l
     where coalesce((l->>'tax_rate')::numeric, 0) > 0
  loop
    select coalesce(sum(b.base), 0), coalesce(sum(b.tax), 0), array_agg(b.idx order by b.base desc, b.idx)
      into v_base, v_cur, v_order
      from (select (x.n - 1)::int as idx,
                   coalesce((x.l->>'tax_amount')::numeric, 0) as tax,
                   case when p_inclusive then (x.l->>'total_amount')::numeric
                        else (x.l->>'total_amount')::numeric - coalesce((x.l->>'tax_amount')::numeric, 0) end as base
              from jsonb_array_elements(p_lines) with ordinality as x(l, n)
             where (x.l->>'tax_rate')::numeric = v_rate) b;
    select g.tax into v_target from private.line_gst(v_base, v_rate, p_supply, p_inclusive) g;
    v_steps := round((v_target - v_cur) / v_unit)::int;
    v_dir := sign(v_steps)::int;
    v_steps := abs(v_steps);
    while v_steps > 0 loop
      v_moved := false;
      foreach v_i in array v_order loop
        exit when v_steps = 0;
        v_tot := (v_out->v_i->>'total_amount')::numeric;
        v_tax := coalesce((v_out->v_i->>'tax_amount')::numeric, 0);
        -- a line with nothing to tax, or GST that would go below 0 or above the amount, is skipped
        continue when (case when p_inclusive then v_tot else v_tot - v_tax end) <= 0
                   or v_tax + v_dir * v_unit < 0
                   or (p_inclusive and v_tax + v_dir * v_unit > v_tot);
        v_out := jsonb_set(v_out, array[v_i::text],
          (v_out->v_i) || jsonb_build_object(
            'tax_amount', v_tax + v_dir * v_unit,
            'total_amount', case when p_inclusive then v_tot else v_tot + v_dir * v_unit end));
        v_steps := v_steps - 1;
        v_moved := true;
      end loop;
      exit when not v_moved;
    end loop;
  end loop;
  return v_out;
end;
$function$;

revoke all on function private.spread_gst_by_rate(jsonb, text, boolean) from public, anon;
grant execute on function private.spread_gst_by_rate(jsonb, text, boolean) to authenticated;

do $migration$
declare
  v_oid oid;
  v_def text;
  v_old text;
  v_new text;
begin
  -- create_invoice: spread after pass 2, before the status and payments use the total
  select p.oid into strict v_oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'create_invoice' and pg_get_functiondef(p.oid) like '%private.line_gst%';
  v_def := replace(pg_get_functiondef(v_oid), chr(13), '');
  v_old := $o$    v_lines := v_lines || ((v_item - 'net') || jsonb_build_object('tax_amount', v_tax, 'total_amount', v_line_total));
  end loop;
$o$;
  v_new := v_old || $n$
  -- GST per rate: worked out on each rate's total and spread over its lines
  v_lines := private.spread_gst_by_rate(v_lines, v_supply_type, v_inclusive);
  select coalesce(sum((l->>'tax_amount')::numeric), 0), coalesce(sum((l->>'total_amount')::numeric), 0)
    into v_tax_total, v_total
    from jsonb_array_elements(v_lines) l;
$n$;
  if (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'create_invoice: expected text not found exactly once';
  end if;
  execute replace(v_def, v_old, v_new);

  -- edit_invoice: same, before the total is checked
  select p.oid into strict v_oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'edit_invoice';
  v_def := replace(pg_get_functiondef(v_oid), chr(13), '');
  v_old := $o$    v_lines := v_lines || ((v_item - 'net') || jsonb_build_object('tax_amount', v_tax, 'total_amount', v_total));
  end loop;
$o$;
  v_new := v_old || $n$
  -- GST per rate: worked out on each rate's total and spread over its lines
  v_lines := private.spread_gst_by_rate(v_lines, v_supply, coalesce(v_inv.prices_include_gst, false));
  select coalesce(sum((l->>'tax_amount')::numeric), 0), coalesce(sum((l->>'total_amount')::numeric), 0)
    into v_tax_total, v_grand
    from jsonb_array_elements(v_lines) l;
$n$;
  if (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'edit_invoice: expected text not found exactly once';
  end if;
  execute replace(v_def, v_old, v_new);

  -- correct_invoice_prices: after the lines are updated, spread over all the bill's lines
  select p.oid into strict v_oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'correct_invoice_prices';
  v_def := replace(pg_get_functiondef(v_oid), chr(13), '');
  v_old := $o$  v_subtotal numeric := 0; v_disc_total numeric := 0; v_tax_total numeric := 0; v_grand numeric := 0;
$o$;
  if (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'correct_invoice_prices: declare text not found exactly once';
  end if;
  v_def := replace(v_def, v_old, v_old || $n$  v_spread jsonb;
$n$);
  v_old := $o$  if v_changed = 0 then
    raise exception 'Nothing to change: the prices are the same.';
  end if;
$o$;
  v_new := v_old || $n$
  -- GST per rate: worked out on each rate's total and spread over the bill's lines
  select jsonb_agg(jsonb_build_object('id', i.id, 'tax_rate', coalesce(i.tax_rate, 0),
                                      'tax_amount', coalesce(i.tax_amount, 0), 'total_amount', i.total_amount)
                   order by i.line_no nulls first, i.created_at, i.id)
    into v_spread
    from invoice_items i where i.invoice_id = p_invoice_id;
  v_spread := private.spread_gst_by_rate(v_spread, v_supply, v_inv.prices_include_gst);
  update invoice_items i
     set tax_amount = (l->>'tax_amount')::numeric, total_amount = (l->>'total_amount')::numeric
    from jsonb_array_elements(v_spread) l
   where i.id = (l->>'id')::uuid
     and (coalesce(i.tax_amount, 0) <> (l->>'tax_amount')::numeric or i.total_amount <> (l->>'total_amount')::numeric);
  select coalesce(sum(i.tax_amount), 0), coalesce(sum(i.total_amount), 0)
    into v_tax_total, v_grand
    from invoice_items i where i.invoice_id = p_invoice_id;
$n$;
  if (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'correct_invoice_prices: expected text not found exactly once';
  end if;
  execute replace(v_def, v_old, v_new);
end;
$migration$;
