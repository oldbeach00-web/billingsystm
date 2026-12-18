-- Rollback for 20261231000000_purchases_records.sql (audit batch 8: M12, M16)
-- Put the previous app version back first: the new screens send p_round_off, which the old functions don't take.
-- Puts back the purchase invoice functions as they were and stops recording deletes and changes.
-- Kept on purpose: supplier_bills.round_off (bills already saved with a round off keep their total)
-- and the record_change_log table with what it has recorded so far.

do $rb$
declare
  v_src text;
  r record;
begin
  -- create_purchase_invoice back to 12 parameters
  v_src := replace(pg_get_functiondef('public.create_purchase_invoice(uuid,text,date,date,text,text,boolean,boolean,jsonb,jsonb,text,numeric,numeric)'::regprocedure), chr(13), '');
  for r in
    select * from (values
      ('p_overall_discount_value numeric, p_round_off numeric DEFAULT 0)', 'p_overall_discount_value numeric)'),
      (E'\nbegin\n  perform private.check_round_off(p_round_off);\n', E'\nbegin\n'),
      (E'\n  v_grand := v_grand + coalesce(round(p_round_off, 2), 0);\n  if v_grand <= 0 then', E'\n  if v_grand <= 0 then'),
      ('overall_discount_type, overall_discount_value, overall_discount_amount, update_cost_price, round_off',
       'overall_discount_type, overall_discount_value, overall_discount_amount, update_cost_price'),
      (E'coalesce(p_update_stock, true) and coalesce(p_update_cost_price, true), coalesce(round(p_round_off, 2), 0)\n',
       E'coalesce(p_update_stock, true) and coalesce(p_update_cost_price, true)\n')
    ) as t(n, o)
  loop
    if position(r.n in v_src) = 0 then
      raise exception 'create_purchase_invoice: expected text not found (%)', r.n;
    end if;
    v_src := replace(v_src, r.n, r.o);
  end loop;
  execute v_src;

  -- edit_purchase_invoice back to 11 parameters
  v_src := replace(pg_get_functiondef('public.edit_purchase_invoice(uuid,text,date,date,text,text,jsonb,text,numeric,jsonb,text,numeric)'::regprocedure), chr(13), '');
  for r in
    select * from (values
      ('p_refund jsonb, p_note text, p_round_off numeric DEFAULT NULL::numeric)', 'p_refund jsonb, p_note text)'),
      (E'\nbegin\n  perform private.check_round_off(p_round_off);\n', E'\nbegin\n'),
      (E'\n  v_grand := v_grand + coalesce(round(p_round_off, 2), v_bill.round_off, 0);\n  if v_grand <= 0 then', E'\n  if v_grand <= 0 then'),
      (E'         round_off = coalesce(round(p_round_off, 2), v_bill.round_off, 0),\n', '')
    ) as t(n, o)
  loop
    if position(r.n in v_src) = 0 then
      raise exception 'edit_purchase_invoice: expected text not found (%)', r.n;
    end if;
    v_src := replace(v_src, r.n, r.o);
  end loop;
  execute v_src;

  v_src := replace(pg_get_functiondef('public.correct_purchase_invoice_prices(uuid,jsonb,jsonb,text)'::regprocedure), chr(13), '');
  if position(E'\n  v_grand := v_grand + coalesce(v_bill.round_off, 0);' in v_src) = 0 then
    raise exception 'correct_purchase_invoice_prices: expected text not found';
  end if;
  execute replace(v_src, E'\n  v_grand := v_grand + coalesce(v_bill.round_off, 0);', '');

  v_src := replace(pg_get_functiondef('private.purchase_invoice_snapshot(uuid)'::regprocedure), chr(13), '');
  if position(E' ''round_off'', b.round_off,' in v_src) = 0 then
    raise exception 'purchase_invoice_snapshot: expected text not found';
  end if;
  execute replace(v_src, E' ''round_off'', b.round_off,', '');
end
$rb$;

drop function public.create_purchase_invoice(uuid,text,date,date,text,text,boolean,boolean,jsonb,jsonb,text,numeric,numeric);
drop function public.edit_purchase_invoice(uuid,text,date,date,text,text,jsonb,text,numeric,jsonb,text,numeric);
revoke all on function public.create_purchase_invoice(uuid,text,date,date,text,text,boolean,boolean,jsonb,jsonb,text,numeric) from public, anon;
revoke all on function public.edit_purchase_invoice(uuid,text,date,date,text,text,jsonb,text,numeric,jsonb,text) from public, anon;
grant execute on function public.create_purchase_invoice(uuid,text,date,date,text,text,boolean,boolean,jsonb,jsonb,text,numeric) to authenticated, service_role;
grant execute on function public.edit_purchase_invoice(uuid,text,date,date,text,text,jsonb,text,numeric,jsonb,text) to authenticated, service_role;
drop function private.check_round_off(numeric);

-- stop recording deletes and changes (the record itself is kept)
drop trigger if exists trg_finance_entries_record_log on public.finance_entries;
drop trigger if exists trg_salary_payments_record_log on public.salary_payments;
drop trigger if exists trg_account_transfers_record_log on public.account_transfers;
drop trigger if exists trg_investments_record_log on public.investments;
drop trigger if exists trg_settings_record_log on public.settings;
drop function private.log_record_change();
