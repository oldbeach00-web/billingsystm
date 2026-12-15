-- ════════════════════════════════════════════════════════════════════════════
-- Investments: money put into the business by investors / partners.
--
-- Run AFTER 20261215000000_fixed_discounts.sql. Back up first.
--
--   • New table public.investments: investor name, amount, date, how it was
--     received (Cash / UPI / Bank and the account), reference, notes.
--     Admin-only like every other table; the account must be active and match
--     the mode; created_by is set by the database; an amount change is
--     recorded on the Change History page; records cannot be deleted (edit a
--     mistake instead).
--   • money_ledger gets one more kind of row, 'investment' (money in), so
--     investments raise the Cash / UPI / Bank balances and appear in account
--     statements. The rest of the view is exactly as before.
--   • Investments are NOT income: the app leaves them out of Profit & Loss
--     and sales figures.
--   • New read-only view public.investment_summary: Total Investment, Total
--     Amount Spent (supplier payments + expenses + salaries actually paid),
--     refunds received from suppliers and the Available Investment Balance.
--     Calculated on every read; nothing is stored or deducted.
--
-- Changes no existing data.
-- Rollback (only once no investment rows are needed):
--   re-run the money_ledger view from 20261213000000_price_corrections.sql,
--   then: drop view public.investment_summary; drop table public.investments;
--   and restore price_change_log_entity_type_check without 'investment'.
-- ════════════════════════════════════════════════════════════════════════════

begin;

create table if not exists public.investments (
  id uuid primary key default gen_random_uuid(),
  investor_name text not null check (length(trim(investor_name)) > 0),
  investment_date date not null default current_date,
  amount numeric(12,2) not null check (amount > 0),
  payment_mode text not null check (payment_mode in ('cash', 'upi', 'bank')),
  account_id uuid not null references public.finance_accounts(id),
  reference text,
  notes text,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists investments_date_idx on public.investments (investment_date);
create index if not exists investments_account_idx on public.investments (account_id);
create index if not exists investments_investor_idx on public.investments (lower(investor_name));

-- Same safeguards as income & expense entries
drop trigger if exists trg_investments_updated_at on public.investments;
create trigger trg_investments_updated_at before update on public.investments
  for each row execute function public.set_updated_at();

drop trigger if exists trg_investments_created_by on public.investments;
create trigger trg_investments_created_by before insert on public.investments
  for each row execute function public.finance_set_created_by();

drop trigger if exists trg_investments_account on public.investments;
create trigger trg_investments_account before insert or update on public.investments
  for each row execute function public.finance_check_account();

-- Records are corrected, never deleted
create or replace function public.finance_guard_investment()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'Investment records cannot be deleted. Edit the record to correct it.';
  end if;
  new.created_by := old.created_by;
  new.created_at := old.created_at;
  return new;
end;
$$;

drop trigger if exists trg_investments_guard on public.investments;
create trigger trg_investments_guard before update or delete on public.investments
  for each row execute function public.finance_guard_investment();

-- Amount changes go to Change History (like income & expense amounts)
alter table public.price_change_log drop constraint if exists price_change_log_entity_type_check;
alter table public.price_change_log add constraint price_change_log_entity_type_check
  check (entity_type in ('product', 'sales_invoice', 'purchase_invoice', 'supplier_bill',
                         'finance_entry', 'staff', 'account', 'supplier', 'investment'));

drop trigger if exists trg_investments_price_log on public.investments;
create trigger trg_investments_price_log after update of amount on public.investments
  for each row execute function public.log_price_change('investment', 'investor_name', 'amount');

alter table public.investments enable row level security;
revoke all on public.investments from anon;
revoke truncate, references, trigger on public.investments from authenticated;
drop policy if exists admin_all on public.investments;
create policy admin_all on public.investments for all to authenticated
  using (public.is_app_admin()) with check (public.is_app_admin());

-- ─── Ledger: as before, plus investments (money in) ───────────────────────

create or replace view public.money_ledger
with (security_invoker = true) as
  with customer_payments as (
    select p.*,
           case p.payment_method::text when 'cash' then 'cash' when 'upi' then 'upi' else 'bank' end as mode,
           (
             select d.account_id from finance_default_accounts d
             where d.kind = case p.payment_method::text when 'cash' then 'cash' when 'upi' then 'upi' else 'bank' end
               and d.effective_from <= p.created_at
             order by d.effective_from desc
             limit 1
           ) as account_id
    from payments p
    where p.status::text in ('completed', 'refunded')
  )
  select
    (cp.payment_date at time zone 'Asia/Kolkata')::date as entry_date,
    'customer_payment'::text as source,
    1 as direction,
    cp.amount,
    cp.mode,
    cp.account_id,
    'Payment for invoice ' || coalesce(i.invoice_number, '') as description,
    coalesce(c.name, '') as party,
    cp.id as source_id
  from customer_payments cp
  left join invoices i on i.id = cp.invoice_id
  left join customers c on c.id = i.customer_id

  union all
  select (cp.updated_at at time zone 'Asia/Kolkata')::date, 'customer_refund', -1,
         cp.amount, cp.mode, cp.account_id,
         'Refund for cancelled invoice ' || coalesce(i.invoice_number, ''),
         coalesce(c.name, ''), cp.id
  from customer_payments cp
  left join invoices i on i.id = cp.invoice_id
  left join customers c on c.id = i.customer_id
  where cp.status::text = 'refunded'

  union all
  -- Excess refunded after a price correction, from the default account of
  -- that mode at the time of the refund
  select r.refund_date, 'customer_refund', -1, r.amount,
         case r.payment_method when 'cash' then 'cash' when 'upi' then 'upi' else 'bank' end,
         (
           select d.account_id from finance_default_accounts d
           where d.kind = case r.payment_method when 'cash' then 'cash' when 'upi' then 'upi' else 'bank' end
             and d.effective_from <= r.created_at
           order by d.effective_from desc
           limit 1
         ),
         'Refund after price correction – invoice ' || coalesce(i.invoice_number, ''),
         coalesce(c.name, ''), r.id
  from customer_refunds r
  left join invoices i on i.id = r.invoice_id
  left join customers c on c.id = i.customer_id

  union all
  select e.entry_date, e.entry_type,
         case e.entry_type when 'income' then 1 else -1 end,
         e.amount, e.payment_mode, e.account_id,
         e.category || coalesce(' – ' || nullif(e.description, ''), ''),
         '', e.id
  from finance_entries e

  union all
  select s.payment_date, 'salary', -1, s.amount, s.payment_mode, s.account_id,
         'Salary for ' || to_char(s.salary_month, 'Mon YYYY'),
         st.name, s.id
  from salary_payments s
  join staff st on st.id = s.staff_id

  union all
  select sp.payment_date, 'supplier_payment', -1, sp.amount, sp.payment_mode, sp.account_id,
         'Supplier payment' || coalesce(' – bill ' || nullif(b.bill_number, ''), ''),
         su.name, sp.id
  from supplier_payments sp
  join suppliers su on su.id = sp.supplier_id
  left join supplier_bills b on b.id = sp.supplier_bill_id

  union all
  -- Money the supplier paid back after a price correction
  select sr.refund_date, 'supplier_refund', 1, sr.amount, sr.payment_mode, sr.account_id,
         'Refund from supplier after price correction' || coalesce(' – bill ' || nullif(b.bill_number, ''), ''),
         su.name, sr.id
  from supplier_refunds sr
  join suppliers su on su.id = sr.supplier_id
  left join supplier_bills b on b.id = sr.supplier_bill_id

  union all
  select t.transfer_date, 'transfer_out', -1, t.amount, fa.kind, t.from_account_id,
         'Transfer to ' || ta.name || coalesce(' – ' || nullif(t.notes, ''), ''), '', t.id
  from account_transfers t
  join finance_accounts fa on fa.id = t.from_account_id
  join finance_accounts ta on ta.id = t.to_account_id

  union all
  select t.transfer_date, 'transfer_in', 1, t.amount, ta.kind, t.to_account_id,
         'Transfer from ' || fa.name || coalesce(' – ' || nullif(t.notes, ''), ''), '', t.id
  from account_transfers t
  join finance_accounts fa on fa.id = t.from_account_id
  join finance_accounts ta on ta.id = t.to_account_id

  union all
  -- Money put into the business by an investor: in, but not income
  select iv.investment_date, 'investment', 1, iv.amount, iv.payment_mode, iv.account_id,
         'Investment' || coalesce(' – ' || nullif(iv.notes, ''), ''),
         iv.investor_name, iv.id
  from investments iv;

revoke all on public.money_ledger from anon;
grant select on public.money_ledger to authenticated;

-- ─── Available Investment Balance ─────────────────────────────────────────
-- One row, worked out from the money ledger every time it is read (nothing
-- is stored, so a payment can never be deducted twice):
--   spent     = supplier payments (purchase invoices, bills, advances,
--               partial payments) + expenses + salaries actually paid
--   refunds   = money suppliers paid back
--   available = total investment − spent + refunds
-- Not counted: unpaid bills, customer payments and refunds, other income,
-- transfers between your own accounts. Investor records never change.

create or replace view public.investment_summary
with (security_invoker = true) as
  select
    i.total_investment,
    l.supplier_payments,
    l.expenses,
    l.salaries,
    l.supplier_payments + l.expenses + l.salaries as total_spent,
    l.refunds_received,
    i.total_investment - (l.supplier_payments + l.expenses + l.salaries) + l.refunds_received as available_balance
  from (
    select coalesce(sum(amount), 0)::numeric(14,2) as total_investment from public.investments
  ) i
  cross join (
    select
      coalesce(sum(amount) filter (where source = 'supplier_payment'), 0)::numeric(14,2) as supplier_payments,
      coalesce(sum(amount) filter (where source = 'expense'), 0)::numeric(14,2) as expenses,
      coalesce(sum(amount) filter (where source = 'salary'), 0)::numeric(14,2) as salaries,
      coalesce(sum(amount) filter (where source = 'supplier_refund'), 0)::numeric(14,2) as refunds_received
    from public.money_ledger
  ) l;

revoke all on public.investment_summary from anon;
grant select on public.investment_summary to authenticated;

commit;
