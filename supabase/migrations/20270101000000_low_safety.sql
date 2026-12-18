-- Audit batch 9: low-priority safety checks (audit report 18 Dec 2026: L3, L5, L11, L29)
--
-- L3:  record_payment takes only cash, UPI or bank transfer (what the screens send), and not a
--      payment dated before the bill.
-- L5:  invoice numbers are given out only while a bill is being saved, so they can't be used up
--      by calling next_invoice_number directly; the bill date must be from 2000 on.
-- L11: stock adjustments take at most 2 decimals and only the adjustment, damage or opening-stock
--      (purchase) types.
-- L29: the database itself refuses a bill with less than nothing paid, more paid than its total,
--      a total below zero, or a due date before its issue date (the live data has none of these).
--
-- Existing rows are not changed. Rollback: supabase/rollback/20270101_undo_low_safety.sql
-- Live function text can have Windows line ends: they are removed before the text edits.

do $mig$
declare
  v_src text;
  v_old text;
  r record;
begin
  -- L3
  v_src := replace(pg_get_functiondef('public.record_payment(uuid,numeric,text,date,text)'::regprocedure), chr(13), '');
  for r in
    select * from (values
      (E'\nbegin\n',
       E'\nbegin\n  if coalesce(nullif(p_payment_method, \'\'), \'cash\') not in (\'cash\', \'upi\', \'bank_transfer\') then\n'
       || E'    raise exception \'A payment must be cash, UPI or bank transfer (not %).\', p_payment_method;\n  end if;\n'),
      (E'\n  v_balance := round(v_inv.total_amount - v_inv.amount_paid, 2);',
       E'\n  if p_payment_date is not null and p_payment_date < (select issue_date from invoices where id = p_invoice_id) then\n'
       || E'    raise exception \'The payment date (%) is before the bill date of invoice %.\', p_payment_date, v_inv.invoice_number;\n  end if;\n'
       || E'\n  v_balance := round(v_inv.total_amount - v_inv.amount_paid, 2);')
    ) as t(o, n)
  loop
    if (length(v_src) - length(replace(v_src, r.o, ''))) / length(r.o) <> 1 then
      raise exception 'record_payment: expected text not found once (%)', r.o;
    end if;
    v_src := replace(v_src, r.o, r.n);
  end loop;
  execute v_src;

  -- L5
  v_src := replace(pg_get_functiondef('public.next_invoice_number(date,boolean)'::regprocedure), chr(13), '');
  v_old := E'\nbegin\n';
  if (length(v_src) - length(replace(v_src, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'next_invoice_number: expected text not found once (begin)';
  end if;
  execute replace(v_src, v_old, E'\nbegin\n'
    || E'  if coalesce(current_setting(\'app.sales_rpc\', true), \'\') <> \'on\' then\n'
    || E'    raise exception \'Invoice numbers are given only when a bill is saved.\';\n  end if;\n'
    || E'  if p_issue_date is null or p_issue_date < date \'2000-01-01\' then\n'
    || E'    raise exception \'Enter a bill date from 2000 on (got %).\', p_issue_date;\n  end if;\n');

  -- L11
  v_src := replace(pg_get_functiondef('public.adjust_stock(uuid,numeric,text,text)'::regprocedure), chr(13), '');
  v_old := E'\nbegin\n';
  if (length(v_src) - length(replace(v_src, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'adjust_stock: expected text not found once (begin)';
  end if;
  execute replace(v_src, v_old, E'\nbegin\n'
    || E'  perform private.check_2dp(p_change, \'The quantity change\');\n'
    || E'  if coalesce(p_movement_type, \'\') not in (\'adjustment\', \'damage\', \'purchase\') then\n'
    || E'    raise exception \'A stock adjustment must be an adjustment, damage or opening stock (not %).\', p_movement_type;\n  end if;\n');
end
$mig$;

-- L29
alter table public.invoices drop constraint if exists invoices_paid_within_total;
alter table public.invoices add constraint invoices_paid_within_total
  check (amount_paid >= 0 and total_amount >= 0 and amount_paid <= total_amount);
alter table public.invoices drop constraint if exists invoices_due_after_issue;
alter table public.invoices add constraint invoices_due_after_issue
  check (due_date is null or issue_date is null or due_date >= issue_date);
