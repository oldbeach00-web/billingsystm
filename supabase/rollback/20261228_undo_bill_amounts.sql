-- Undo audit batch 5 (bill amounts): puts the functions back as they were before
-- 20261228000000_bill_amounts.sql. No rows are changed.
do $rb$
declare
  v_src text;
  v_new text;
  r record;
begin
  for r in
    select unnest(array[
      'public.create_invoice(uuid,boolean,date,date,text,numeric,text,jsonb,jsonb,text)',
      'public.edit_invoice(uuid,date,text,jsonb,text,numeric,text,text)',
      'public.correct_invoice_prices(uuid,jsonb,text,text)',
      'public.create_purchase_invoice(uuid,text,date,date,text,text,boolean,boolean,jsonb,jsonb,text,numeric)',
      'public.edit_purchase_invoice(uuid,text,date,date,text,text,jsonb,text,numeric,jsonb,text)',
      'public.correct_purchase_invoice_prices(uuid,jsonb,jsonb,text)',
      'public.record_payment(uuid,numeric,text,date,text)',
      'public.correct_customer_payment(uuid,numeric,text,text)',
      'public.pay_supplier(uuid,uuid,numeric,text,uuid,date,text,text)',
      'public.correct_supplier_payment(uuid,numeric,text,uuid,text)']) as sig
  loop
    v_src := replace(pg_get_functiondef(r.sig::regprocedure), chr(13), '');
    v_new := regexp_replace(v_src, E'\nbegin\n  perform private\\.check_(2dp|bill_decimals)\\([^\n]*\\);\n', E'\nbegin\n');
    if v_new = v_src then
      raise exception '%: decimals check not found', r.sig;
    end if;
    if r.sig like 'public.create_invoice(%' then
      v_new := replace(v_new,
        E'select coalesce(nullif(trim(state), \'\'), private.gstin_state(gstin)) into v_customer_state',
        E'select nullif(trim(state), \'\') into v_customer_state');
    end if;
    if r.sig like 'public.correct_customer_payment(%' then
      v_new := regexp_replace(v_new, E'  if v_new_paid < 0 then\n.*?\n  end if;\n(  if v_new_paid > v_inv.total_amount then)', E'\\1');
    end if;
    execute v_new;
  end loop;
end
$rb$;

drop function if exists public.create_invoice_from_draft(uuid, uuid, boolean, date, date, text, numeric, text, jsonb, jsonb, text);
drop function if exists private.check_bill_decimals(jsonb, numeric, jsonb);
drop function if exists private.check_2dp(numeric, text);
drop function if exists private.gstin_state(text);
