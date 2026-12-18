-- Audit batch 8: purchases and records (audit report 18 Dec 2026: M12, M16)
--
-- M16: a purchase invoice can carry a round-off of up to ±₹0.99, so a supplier's total rounded to
--      the rupee is what is owed and no paisa stays due forever. It is added to the invoice total,
--      kept on the bill (supplier_bills.round_off), kept when the invoice is edited without a new
--      value, and kept when prices are corrected.
-- M12: deleting or changing an expense, income, salary payment, account transfer or investment,
--      and changing or deleting a setting, is recorded in record_change_log with the old and new
--      values, who did it and when. Amount-only changes of entries and investments were already
--      recorded in price_change_log and are not recorded twice. Nobody can change or delete the log.
--
-- Existing rows are not changed (old bills get round_off 0). Rollback: supabase/rollback/20261231_undo_purchases_records.sql
-- Live function text can have Windows line ends: they are removed before the text edits.

-- ---------------------------------------------------------------- M16: purchase round-off
alter table public.supplier_bills add column if not exists round_off numeric not null default 0;
alter table public.supplier_bills drop constraint if exists supplier_bills_round_off_check;
alter table public.supplier_bills add constraint supplier_bills_round_off_check
  check (round_off > -1 and round_off < 1 and round_off = round(round_off, 2));

create or replace function private.check_round_off(p_value numeric)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_value is null then
    return;
  end if;
  if p_value <> round(p_value, 2) then
    raise exception 'The round off can have at most 2 decimals (you entered %).', p_value;
  end if;
  if abs(p_value) >= 1 then
    raise exception 'The round off must be between -0.99 and 0.99 (you entered %).', p_value;
  end if;
end;
$$;
grant execute on function private.check_round_off(numeric) to authenticated;

do $mig$
declare
  v_src text;
  v_new text;
  v_old text;
  v_rep text;
  r record;
begin
  -- create_purchase_invoice: new last parameter p_round_off (default 0)
  v_src := replace(pg_get_functiondef('public.create_purchase_invoice(uuid,text,date,date,text,text,boolean,boolean,jsonb,jsonb,text,numeric)'::regprocedure), chr(13), '');
  for r in
    select * from (values
      ('p_overall_discount_value numeric)', 'p_overall_discount_value numeric, p_round_off numeric DEFAULT 0)'),
      (E'\nbegin\n', E'\nbegin\n  perform private.check_round_off(p_round_off);\n'),
      (E'\n  if v_grand <= 0 then', E'\n  v_grand := v_grand + coalesce(round(p_round_off, 2), 0);\n  if v_grand <= 0 then'),
      ('overall_discount_type, overall_discount_value, overall_discount_amount, update_cost_price',
       'overall_discount_type, overall_discount_value, overall_discount_amount, update_cost_price, round_off'),
      (E'coalesce(p_update_stock, true) and coalesce(p_update_cost_price, true)\n',
       E'coalesce(p_update_stock, true) and coalesce(p_update_cost_price, true), coalesce(round(p_round_off, 2), 0)\n')
    ) as t(o, n)
  loop
    if (length(v_src) - length(replace(v_src, r.o, ''))) / length(r.o) <> 1 then
      raise exception 'create_purchase_invoice: expected text not found once (%)', r.o;
    end if;
    v_src := replace(v_src, r.o, r.n);
  end loop;
  execute v_src;

  -- edit_purchase_invoice: new last parameter p_round_off (null keeps the bill's round off)
  v_src := replace(pg_get_functiondef('public.edit_purchase_invoice(uuid,text,date,date,text,text,jsonb,text,numeric,jsonb,text)'::regprocedure), chr(13), '');
  for r in
    select * from (values
      ('p_refund jsonb, p_note text)', 'p_refund jsonb, p_note text, p_round_off numeric DEFAULT NULL)'),
      (E'\nbegin\n', E'\nbegin\n  perform private.check_round_off(p_round_off);\n'),
      (E'\n  if v_grand <= 0 then', E'\n  v_grand := v_grand + coalesce(round(p_round_off, 2), v_bill.round_off, 0);\n  if v_grand <= 0 then'),
      (E'         overall_discount_amount = v_overall_total,\n         amount_paid = v_paid, status = v_status\n',
       E'         overall_discount_amount = v_overall_total,\n         round_off = coalesce(round(p_round_off, 2), v_bill.round_off, 0),\n         amount_paid = v_paid, status = v_status\n')
    ) as t(o, n)
  loop
    if (length(v_src) - length(replace(v_src, r.o, ''))) / length(r.o) <> 1 then
      raise exception 'edit_purchase_invoice: expected text not found once (%)', r.o;
    end if;
    v_src := replace(v_src, r.o, r.n);
  end loop;
  execute v_src;

  -- correct_purchase_invoice_prices: keeps the bill's round off in the new total
  v_src := replace(pg_get_functiondef('public.correct_purchase_invoice_prices(uuid,jsonb,jsonb,text)'::regprocedure), chr(13), '');
  v_old := E'\n  if v_grand <= 0 then';
  v_rep := E'\n  v_grand := v_grand + coalesce(v_bill.round_off, 0);\n  if v_grand <= 0 then';
  if (length(v_src) - length(replace(v_src, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'correct_purchase_invoice_prices: expected text not found once (total check)';
  end if;
  execute replace(v_src, v_old, v_rep);

  -- the edit history snapshot shows the round off too
  v_src := replace(pg_get_functiondef('private.purchase_invoice_snapshot(uuid)'::regprocedure), chr(13), '');
  v_old := E'''overall_discount_amount'', b.overall_discount_amount,';
  if position(v_old in v_src) = 0 then
    raise exception 'purchase_invoice_snapshot: expected text not found';
  end if;
  execute replace(v_src, v_old, v_old || E' ''round_off'', b.round_off,');
end
$mig$;

-- the new versions replace the old ones (same grants: signed-in users only)
drop function public.create_purchase_invoice(uuid,text,date,date,text,text,boolean,boolean,jsonb,jsonb,text,numeric);
drop function public.edit_purchase_invoice(uuid,text,date,date,text,text,jsonb,text,numeric,jsonb,text);
revoke all on function public.create_purchase_invoice(uuid,text,date,date,text,text,boolean,boolean,jsonb,jsonb,text,numeric,numeric) from public, anon;
revoke all on function public.edit_purchase_invoice(uuid,text,date,date,text,text,jsonb,text,numeric,jsonb,text,numeric) from public, anon;
grant execute on function public.create_purchase_invoice(uuid,text,date,date,text,text,boolean,boolean,jsonb,jsonb,text,numeric,numeric) to authenticated, service_role;
grant execute on function public.edit_purchase_invoice(uuid,text,date,date,text,text,jsonb,text,numeric,jsonb,text,numeric) to authenticated, service_role;

-- ---------------------------------------------------------------- M12: record of deletes and changes
create table if not exists public.record_change_log (
  id uuid primary key default gen_random_uuid(),
  entity_type text not null,
  entity_id text not null,
  action text not null check (action in ('changed', 'deleted')),
  label text,
  old_values jsonb not null,
  new_values jsonb,
  changed_by uuid default auth.uid(),
  changed_at timestamptz not null default now()
);
create index if not exists record_change_log_changed_at_idx on public.record_change_log (changed_at desc);

alter table public.record_change_log enable row level security;
drop policy if exists record_change_log_read on public.record_change_log;
create policy record_change_log_read on public.record_change_log
  for select to authenticated using (public.is_app_admin());
revoke all on public.record_change_log from public, anon, authenticated;
grant select on public.record_change_log to authenticated;

-- nobody edits or deletes the record
create or replace function private.record_change_log_locked()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'The change record cannot be edited or deleted.';
end;
$$;
drop trigger if exists trg_record_change_log_locked on public.record_change_log;
create trigger trg_record_change_log_locked
  before update or delete on public.record_change_log
  for each row execute function private.record_change_log_locked();

create or replace function private.log_record_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old jsonb := to_jsonb(old) - 'updated_at';
  v_new jsonb;
  v_type text;
  v_label text;
  v_key text;
  v_changed boolean := false;
begin
  if tg_op = 'UPDATE' then
    v_new := to_jsonb(new) - 'updated_at';
    if v_old = v_new then
      return null;
    end if;
    -- an amount-only change is already in price_change_log
    for v_key in select jsonb_object_keys(v_new)
    loop
      if v_key <> 'amount' and v_old->v_key is distinct from v_new->v_key then
        v_changed := true;
      end if;
    end loop;
    if not v_changed then
      return null;
    end if;
  end if;

  v_type := case tg_table_name
    when 'finance_entries' then coalesce(v_old->>'entry_type', 'entry')
    when 'salary_payments' then 'salary_payment'
    when 'account_transfers' then 'transfer'
    when 'investments' then 'investment'
    when 'settings' then 'setting'
  end;
  v_label := case tg_table_name
    when 'finance_entries' then concat_ws(' · ', nullif(v_old->>'category', ''), nullif(v_old->>'description', ''))
    when 'salary_payments' then (select s.name from public.staff s where s.id = (v_old->>'staff_id')::uuid)
    when 'account_transfers' then concat_ws(' → ',
      (select a.name from public.finance_accounts a where a.id = (v_old->>'from_account_id')::uuid),
      (select a.name from public.finance_accounts a where a.id = (v_old->>'to_account_id')::uuid))
    when 'investments' then v_old->>'investor_name'
    when 'settings' then v_old->>'key'
  end;

  insert into public.record_change_log (entity_type, entity_id, action, label, old_values, new_values)
  values (v_type, v_old->>'id', case when tg_op = 'DELETE' then 'deleted' else 'changed' end,
          nullif(v_label, ''), v_old, v_new);
  return null;
end;
$$;
revoke all on function private.log_record_change() from public, anon, authenticated;

do $mig$
declare
  t text;
begin
  foreach t in array array['finance_entries', 'salary_payments', 'account_transfers', 'investments', 'settings']
  loop
    execute format('drop trigger if exists trg_%s_record_log on public.%I', t, t);
    execute format('create trigger trg_%s_record_log after update or delete on public.%I
                    for each row execute function private.log_record_change()', t, t);
  end loop;
end
$mig$;
