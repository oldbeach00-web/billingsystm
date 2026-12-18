-- Rollback for 20270101000000_low_safety.sql (audit batch 9: L3, L5, L11, L29)
-- Takes out the added checks; no data changes.

do $rb$
declare
  v_src text;
  v_cut text;
begin
  v_src := replace(pg_get_functiondef('public.record_payment(uuid,numeric,text,date,text)'::regprocedure), chr(13), '');
  v_cut := E'  if coalesce(nullif(p_payment_method, \'\'), \'cash\') not in (\'cash\', \'upi\', \'bank_transfer\') then\n'
    || E'    raise exception \'A payment must be cash, UPI or bank transfer (not %).\', p_payment_method;\n  end if;\n';
  if position(v_cut in v_src) = 0 then raise exception 'record_payment: method check not found'; end if;
  v_src := replace(v_src, v_cut, '');
  v_cut := E'\n  if p_payment_date is not null and p_payment_date < (select issue_date from invoices where id = p_invoice_id) then\n'
    || E'    raise exception \'The payment date (%) is before the bill date of invoice %.\', p_payment_date, v_inv.invoice_number;\n  end if;\n';
  if position(v_cut in v_src) = 0 then raise exception 'record_payment: date check not found'; end if;
  execute replace(v_src, v_cut, '');

  v_src := replace(pg_get_functiondef('public.next_invoice_number(date,boolean)'::regprocedure), chr(13), '');
  v_cut := E'  if coalesce(current_setting(\'app.sales_rpc\', true), \'\') <> \'on\' then\n'
    || E'    raise exception \'Invoice numbers are given only when a bill is saved.\';\n  end if;\n'
    || E'  if p_issue_date is null or p_issue_date < date \'2000-01-01\' then\n'
    || E'    raise exception \'Enter a bill date from 2000 on (got %).\', p_issue_date;\n  end if;\n';
  if position(v_cut in v_src) = 0 then raise exception 'next_invoice_number: check not found'; end if;
  execute replace(v_src, v_cut, '');

  v_src := replace(pg_get_functiondef('public.adjust_stock(uuid,numeric,text,text)'::regprocedure), chr(13), '');
  v_cut := E'  perform private.check_2dp(p_change, \'The quantity change\');\n'
    || E'  if coalesce(p_movement_type, \'\') not in (\'adjustment\', \'damage\', \'purchase\') then\n'
    || E'    raise exception \'A stock adjustment must be an adjustment, damage or opening stock (not %).\', p_movement_type;\n  end if;\n';
  if position(v_cut in v_src) = 0 then raise exception 'adjust_stock: check not found'; end if;
  execute replace(v_src, v_cut, '');
end
$rb$;

alter table public.invoices drop constraint if exists invoices_paid_within_total;
alter table public.invoices drop constraint if exists invoices_due_after_issue;
