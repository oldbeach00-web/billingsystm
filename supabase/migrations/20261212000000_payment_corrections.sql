-- ════════════════════════════════════════════════════════════════════════════
-- Payment corrections (edit a wrongly entered payment amount or mode)
--
-- Run AFTER 20261211000000_purchase_invoices.sql. Back up first.
--
-- Corrects the SAME payment row in place: no second payment is created and
-- nothing is deleted. The previous values, the new values, who changed it and
-- when are written to payment_change_log (append-only), so the original entry
-- is never lost.
--
--   correct_supplier_payment(id, amount, mode, account, note)
--   correct_customer_payment(id, amount, method, note)
--   correct_salary_payment (id, amount, mode, account, note)
--
-- Balances follow automatically because they are computed from the payment
-- rows: account balances / statements (money_ledger), supplier balance and
-- advance (supplier_balances), the bill's or invoice's paid / due / status
-- (updated here in the same transaction), and Profit & Loss.
--
-- Changes no existing rows. Safe to run more than once.
-- Rollback:
--   drop function if exists public.correct_supplier_payment(uuid, numeric, text, uuid, text);
--   drop function if exists public.correct_customer_payment(uuid, numeric, text, text);
--   drop function if exists public.correct_salary_payment(uuid, numeric, text, uuid, text);
--   drop table if exists public.payment_change_log;
--   drop function if exists public.finance_guard_change_log();
-- ════════════════════════════════════════════════════════════════════════════

begin;

-- ─── Audit log ─────────────────────────────────────────────────────────────

create table if not exists public.payment_change_log (
  id uuid primary key default gen_random_uuid(),
  entity_type text not null check (entity_type in ('supplier_payment', 'customer_payment', 'salary_payment')),
  entity_id uuid not null,
  old_values jsonb not null,
  new_values jsonb not null,
  -- e.g. the bill / invoice paid amount before and after
  effects jsonb,
  note text,
  changed_by uuid default auth.uid(),
  changed_at timestamptz not null default now()
);

create index if not exists payment_change_log_entity_idx on public.payment_change_log (entity_type, entity_id, changed_at);

alter table public.payment_change_log enable row level security;
drop policy if exists admin_read on public.payment_change_log;
create policy admin_read on public.payment_change_log
  for select to authenticated using (public.is_app_admin());
drop policy if exists admin_insert on public.payment_change_log;
create policy admin_insert on public.payment_change_log
  for insert to authenticated with check (public.is_app_admin());
revoke all on public.payment_change_log from anon;
revoke update, delete, truncate, references, trigger on public.payment_change_log from authenticated;
grant select, insert on public.payment_change_log to authenticated;

-- Written only by the correct_* functions; never edited or deleted
create or replace function public.finance_guard_change_log()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    if coalesce(current_setting('app.payment_correction', true), '') <> 'on' then
      raise exception 'Payment history is recorded automatically when a payment is corrected.';
    end if;
    new.changed_by := auth.uid();
    new.changed_at := now();
    return new;
  end if;
  raise exception 'Payment history cannot be changed or deleted.';
end;
$$;

drop trigger if exists trg_payment_change_log_guard on public.payment_change_log;
create trigger trg_payment_change_log_guard before insert or update or delete on public.payment_change_log
  for each row execute function public.finance_guard_change_log();

-- ─── Supplier payment ──────────────────────────────────────────────────────

create or replace function public.correct_supplier_payment(
  p_payment_id uuid,
  p_amount numeric,
  p_payment_mode text,
  p_account_id uuid,
  p_note text
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_amount numeric := round(coalesce(p_amount, 0), 2);
  v_mode text := lower(trim(coalesce(p_payment_mode, '')));
  v_pay record;
  v_bill record;
  v_new_paid numeric;
  v_effects jsonb := null;
begin
  if not public.is_app_admin() then
    raise exception 'Not authorised';
  end if;
  if v_amount <= 0 then
    raise exception 'The corrected amount must be greater than 0.';
  end if;
  if v_mode not in ('cash', 'upi', 'bank') then
    raise exception 'Choose Cash, UPI or Bank as the payment mode.';
  end if;

  select id, supplier_id, supplier_bill_id, amount, payment_mode, account_id into v_pay
    from supplier_payments where id = p_payment_id for update;
  if not found then
    raise exception 'Payment not found.';
  end if;
  if v_pay.amount = v_amount and v_pay.payment_mode = v_mode and v_pay.account_id is not distinct from p_account_id then
    raise exception 'Nothing to change: the amount and mode are the same.';
  end if;

  perform set_config('app.finance_rpc', 'on', true);

  -- A payment against a bill moves that bill's paid amount by the difference
  if v_pay.supplier_bill_id is not null then
    select id, bill_number, amount, amount_paid, status into v_bill
      from supplier_bills where id = v_pay.supplier_bill_id for update;
    if v_bill.status = 'cancelled' then
      raise exception 'Bill % is cancelled; its payments cannot be corrected.', coalesce(v_bill.bill_number, '');
    end if;
    v_new_paid := v_bill.amount_paid - v_pay.amount + v_amount;
    if v_new_paid > v_bill.amount then
      raise exception 'The corrected amount makes bill % over-paid: the bill is %, other payments are %. The most this payment can be is %.',
        coalesce(v_bill.bill_number, ''), v_bill.amount, v_bill.amount_paid - v_pay.amount,
        v_bill.amount - (v_bill.amount_paid - v_pay.amount);
    end if;
    update supplier_bills
       set amount_paid = v_new_paid,
           status = case when v_new_paid = 0 then 'unpaid'
                         when v_new_paid >= amount then 'paid'
                         else 'partially_paid' end
     where id = v_bill.id;
    v_effects := jsonb_build_object('bill_id', v_bill.id, 'bill_number', v_bill.bill_number,
                                    'bill_paid_before', v_bill.amount_paid, 'bill_paid_after', v_new_paid);
  end if;

  -- finance_check_account (trigger) checks the account is active and matches the mode
  update supplier_payments
     set amount = v_amount, payment_mode = v_mode, account_id = p_account_id
   where id = p_payment_id;

  perform set_config('app.finance_rpc', 'off', true);

  perform set_config('app.payment_correction', 'on', true);
  insert into payment_change_log (entity_type, entity_id, old_values, new_values, effects, note)
  values (
    'supplier_payment', p_payment_id,
    jsonb_build_object('amount', v_pay.amount, 'mode', v_pay.payment_mode, 'account_id', v_pay.account_id,
                       'account', (select name from finance_accounts where id = v_pay.account_id)),
    jsonb_build_object('amount', v_amount, 'mode', v_mode, 'account_id', p_account_id,
                       'account', (select name from finance_accounts where id = p_account_id)),
    v_effects, nullif(trim(coalesce(p_note, '')), '')
  );
  perform set_config('app.payment_correction', 'off', true);

  return jsonb_build_object('id', p_payment_id, 'old_amount', v_pay.amount, 'new_amount', v_amount);
end;
$$;

-- ─── Customer payment (sales invoice) ──────────────────────────────────────
-- Method: 'cash', 'upi' or 'bank_transfer'. The account it lands in is the
-- default account of that mode at the time the payment was first recorded
-- (the same rule money_ledger uses), so later default changes never move it.

create or replace function public.correct_customer_payment(
  p_payment_id uuid,
  p_amount numeric,
  p_payment_method text,
  p_note text
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_amount numeric := round(coalesce(p_amount, 0), 2);
  v_method text := lower(trim(coalesce(p_payment_method, '')));
  v_kind text;
  v_pay record;
  v_inv record;
  v_new_paid numeric;
  v_status text;
begin
  if not public.is_app_admin() then
    raise exception 'Not authorised';
  end if;
  if v_amount <= 0 then
    raise exception 'The corrected amount must be greater than 0.';
  end if;
  if v_method not in ('cash', 'upi', 'bank_transfer') then
    raise exception 'Choose Cash, UPI or Bank as the payment method.';
  end if;

  select id, invoice_id, amount, payment_method::text as method, status::text as status, created_at into v_pay
    from payments where id = p_payment_id for update;
  if not found then
    raise exception 'Payment not found.';
  end if;
  if v_pay.status <> 'completed' then
    raise exception 'Only completed payments can be corrected (this one is %).', v_pay.status;
  end if;
  if v_pay.amount = v_amount and v_pay.method = v_method then
    raise exception 'Nothing to change: the amount and method are the same.';
  end if;

  -- A bank payment needs a bank account that was the default when it was recorded
  v_kind := case v_method when 'cash' then 'cash' when 'upi' then 'upi' else 'bank' end;
  if not exists (
    select 1 from finance_default_accounts
     where kind = v_kind and effective_from <= v_pay.created_at
  ) then
    raise exception 'There was no default % account when this payment was recorded, so it cannot be moved to %.',
      initcap(v_kind), initcap(v_kind);
  end if;

  select id, invoice_number, status::text as status, total_amount, amount_paid into v_inv
    from invoices where id = v_pay.invoice_id for update;
  if v_inv.status in ('draft', 'cancelled') then
    raise exception 'Payments on a % invoice cannot be corrected.', v_inv.status;
  end if;

  v_new_paid := v_inv.amount_paid - v_pay.amount + v_amount;
  if v_new_paid > v_inv.total_amount then
    raise exception 'The corrected amount makes invoice % over-paid: the total is %, other payments are %. The most this payment can be is %.',
      v_inv.invoice_number, v_inv.total_amount, v_inv.amount_paid - v_pay.amount,
      v_inv.total_amount - (v_inv.amount_paid - v_pay.amount);
  end if;
  v_status := case when v_new_paid >= v_inv.total_amount then 'paid'
                   when v_new_paid > 0 then 'partially_paid'
                   else 'due' end;

  update payments set amount = v_amount, payment_method = v_method::payment_method where id = p_payment_id;
  update invoices set amount_paid = v_new_paid, status = v_status::invoice_status where id = v_inv.id;

  perform set_config('app.payment_correction', 'on', true);
  insert into payment_change_log (entity_type, entity_id, old_values, new_values, effects, note)
  values (
    'customer_payment', p_payment_id,
    jsonb_build_object('amount', v_pay.amount, 'method', v_pay.method),
    jsonb_build_object('amount', v_amount, 'method', v_method),
    jsonb_build_object('invoice_id', v_inv.id, 'invoice_number', v_inv.invoice_number,
                       'invoice_paid_before', v_inv.amount_paid, 'invoice_paid_after', v_new_paid,
                       'status_before', v_inv.status, 'status_after', v_status),
    nullif(trim(coalesce(p_note, '')), '')
  );
  perform set_config('app.payment_correction', 'off', true);

  return jsonb_build_object('id', p_payment_id, 'invoice_status', v_status, 'amount_paid', v_new_paid);
end;
$$;

-- ─── Salary payment ────────────────────────────────────────────────────────

create or replace function public.correct_salary_payment(
  p_payment_id uuid,
  p_amount numeric,
  p_payment_mode text,
  p_account_id uuid,
  p_note text
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_amount numeric := round(coalesce(p_amount, 0), 2);
  v_mode text := lower(trim(coalesce(p_payment_mode, '')));
  v_pay record;
begin
  if not public.is_app_admin() then
    raise exception 'Not authorised';
  end if;
  if v_amount <= 0 then
    raise exception 'The corrected amount must be greater than 0.';
  end if;
  if v_mode not in ('cash', 'upi', 'bank') then
    raise exception 'Choose Cash, UPI or Bank as the payment mode.';
  end if;

  select id, amount, payment_mode, account_id into v_pay
    from salary_payments where id = p_payment_id for update;
  if not found then
    raise exception 'Payment not found.';
  end if;
  if v_pay.amount = v_amount and v_pay.payment_mode = v_mode and v_pay.account_id is not distinct from p_account_id then
    raise exception 'Nothing to change: the amount and mode are the same.';
  end if;

  update salary_payments
     set amount = v_amount, payment_mode = v_mode, account_id = p_account_id
   where id = p_payment_id;

  perform set_config('app.payment_correction', 'on', true);
  insert into payment_change_log (entity_type, entity_id, old_values, new_values, note)
  values (
    'salary_payment', p_payment_id,
    jsonb_build_object('amount', v_pay.amount, 'mode', v_pay.payment_mode, 'account_id', v_pay.account_id,
                       'account', (select name from finance_accounts where id = v_pay.account_id)),
    jsonb_build_object('amount', v_amount, 'mode', v_mode, 'account_id', p_account_id,
                       'account', (select name from finance_accounts where id = p_account_id)),
    nullif(trim(coalesce(p_note, '')), '')
  );
  perform set_config('app.payment_correction', 'off', true);

  return jsonb_build_object('id', p_payment_id, 'old_amount', v_pay.amount, 'new_amount', v_amount);
end;
$$;

-- ─── Permissions ───────────────────────────────────────────────────────────

revoke all on function public.finance_guard_change_log() from public, anon, authenticated;

revoke all on function public.correct_supplier_payment(uuid, numeric, text, uuid, text) from public, anon;
grant execute on function public.correct_supplier_payment(uuid, numeric, text, uuid, text) to authenticated;
revoke all on function public.correct_customer_payment(uuid, numeric, text, text) from public, anon;
grant execute on function public.correct_customer_payment(uuid, numeric, text, text) to authenticated;
revoke all on function public.correct_salary_payment(uuid, numeric, text, uuid, text) from public, anon;
grant execute on function public.correct_salary_payment(uuid, numeric, text, uuid, text) to authenticated;

commit;
