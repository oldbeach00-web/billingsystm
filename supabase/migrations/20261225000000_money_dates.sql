-- Audit batch 2: money on the right day (audit report 18 Dec 2026: H4, M7, M17, M21, L13; H3 is in the app)
--
-- 1. Dates the database fills in itself (refunds after an edit or price correction,
--    payments without a date, new bills, expenses, transfers...) use the shop's day in
--    India, not the server's UTC day.
-- 2. Payments entered with a purchase invoice are dated the day they were paid (the screen
--    now sends a "Paid on" date; with no date, today), not the invoice date.
-- 3. Cancelling a paid bill records how the money was given back (cash or UPI) and the day
--    it was given back. The money ledger and Daily Closing use those, so a later change to
--    the payment row can no longer move the refund to another day.
-- 4. Money and bill dates can't be in the future.
--
-- Existing rows keep their values. Rollback: supabase/rollback/20261225_undo_money_dates.sql

select set_config('app.sales_rpc', 'on', true);

-- 1. Shop-day defaults -------------------------------------------------------------------
alter table public.invoices          alter column issue_date      set default ((now() at time zone 'Asia/Kolkata')::date);
alter table public.finance_entries   alter column entry_date      set default ((now() at time zone 'Asia/Kolkata')::date);
alter table public.salary_payments   alter column payment_date    set default ((now() at time zone 'Asia/Kolkata')::date);
alter table public.account_transfers alter column transfer_date   set default ((now() at time zone 'Asia/Kolkata')::date);
alter table public.supplier_bills    alter column bill_date       set default ((now() at time zone 'Asia/Kolkata')::date);
alter table public.supplier_payments alter column payment_date    set default ((now() at time zone 'Asia/Kolkata')::date);
alter table public.customer_refunds  alter column refund_date     set default ((now() at time zone 'Asia/Kolkata')::date);
alter table public.supplier_refunds  alter column refund_date     set default ((now() at time zone 'Asia/Kolkata')::date);
alter table public.investments       alter column investment_date set default ((now() at time zone 'Asia/Kolkata')::date);

-- record_payment / pay_supplier: a payment with no date is dated today in India
-- 2. create_purchase_invoice: each payment is dated its own "Paid on" day (default today)
do $dates$
declare
  f text;
  d text;
  d2 text;
begin
  foreach f in array array['public.record_payment(uuid,numeric,text,date,text)',
                           'public.pay_supplier(uuid,uuid,numeric,text,uuid,date,text,text)'] loop
    d := pg_get_functiondef(f::regprocedure);
    d2 := replace(d, 'coalesce(p_payment_date, current_date)',
                     'coalesce(p_payment_date, (now() at time zone ''Asia/Kolkata'')::date)');
    if d2 = d and position('Asia/Kolkata' in d) = 0 then
      raise exception 'No default payment date found in %', f;
    end if;
    if d2 <> d then
      execute d2;
    end if;
  end loop;

  f := 'public.create_purchase_invoice(uuid,text,date,date,text,text,boolean,boolean,jsonb,jsonb,text,numeric)';
  d := pg_get_functiondef(f::regprocedure);
  if position('v_pay->>''date''' in d) = 0 then
    d2 := regexp_replace(d, '(nullif\(v_pay->>''account_id'', ''''\)::uuid,\s*)p_bill_date,',
      E'\\1coalesce(nullif(v_pay->>''date'', '''')::date, (now() at time zone ''Asia/Kolkata'')::date),');
    if d2 = d then
      raise exception 'Payment date line not found in %', f;
    end if;
    execute d2;
  end if;
end
$dates$;

-- 3. How and when a cancelled bill's payments were given back ------------------------------
alter table public.payments add column if not exists refunded_on date;
alter table public.payments add column if not exists refund_method payment_method;

-- Keep today's dates for refunds already made, so they never move again
update public.payments
   set refunded_on = (updated_at at time zone 'Asia/Kolkata')::date
 where status = 'refunded'::payment_status and refunded_on is null;

drop function if exists public.cancel_invoice(uuid, text, boolean);
CREATE OR REPLACE FUNCTION public.cancel_invoice(p_invoice_id uuid, p_reason text, p_refund_payments boolean, p_refund_method text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_inv record;
  v_stock record;
  v_before numeric;
  v_refunded numeric := 0;
begin
  perform set_config('app.sales_rpc', 'on', true);
  if not public.is_app_admin() then
    raise exception 'Not authorised';
  end if;
  if coalesce(trim(p_reason), '') = '' then
    raise exception 'Enter a reason for cancelling the invoice.';
  end if;

  select id, invoice_number, status::text as status, amount_paid, notes
    into v_inv
    from invoices where id = p_invoice_id for update;

  if not found then
    raise exception 'Invoice not found.';
  end if;
  if v_inv.status = 'cancelled' then
    raise exception 'Invoice #% is already cancelled.', v_inv.invoice_number;
  end if;
  if p_refund_method is not null and lower(trim(p_refund_method)) not in ('cash', 'upi') then
    raise exception 'Refund method must be cash or upi.';
  end if;
  if v_inv.amount_paid > 0 and not coalesce(p_refund_payments, false) then
    raise exception 'Invoice #% has payments of %. Confirm that they have been refunded to cancel it.',
      v_inv.invoice_number, v_inv.amount_paid;
  end if;

  -- Drafts never deducted stock, so only issued invoices restore it
  if v_inv.status <> 'draft' then
    for v_stock in
      select product_id, sum(quantity) as qty
      from invoice_items
      where invoice_id = p_invoice_id and product_id is not null
      group by product_id
      order by product_id
    loop
      select stock_quantity into v_before
        from products where id = v_stock.product_id for update;

      if found then
        update products set stock_quantity = v_before + v_stock.qty
         where id = v_stock.product_id;

        insert into stock_movements (
          product_id, movement_type, quantity, quantity_before, quantity_after,
          reference_id, reference_type, notes, created_by
        ) values (
          v_stock.product_id, 'return'::stock_movement_type, v_stock.qty,
          v_before, v_before + v_stock.qty, p_invoice_id, 'invoice_cancel',
          'Cancelled Invoice #' || v_inv.invoice_number, auth.uid()
        );
      end if;
    end loop;
  end if;

  if v_inv.amount_paid > 0 then
    v_refunded := v_inv.amount_paid;
    update payments
       set status = 'refunded'::payment_status,
           refunded_on = (now() at time zone 'Asia/Kolkata')::date,
           refund_method = coalesce(lower(trim(p_refund_method))::payment_method, payment_method)
     where invoice_id = p_invoice_id and status = 'completed'::payment_status;
  end if;

  update invoices
     set status = 'cancelled'::invoice_status,
         amount_paid = 0,
         notes = concat_ws(E'\n', nullif(v_inv.notes, ''), 'CANCELLED: ' || trim(p_reason))
   where id = p_invoice_id;

  return jsonb_build_object(
    'invoice_number', v_inv.invoice_number,
    'refunded', v_refunded
  );
end;
$function$;

revoke all on function public.cancel_invoice(uuid, text, boolean, text) from public, anon;
grant execute on function public.cancel_invoice(uuid, text, boolean, text) to authenticated;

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
           ) as account_id,
           -- how and when a cancelled bill's money was given back (set by cancel_invoice)
           coalesce(p.refund_method, p.payment_method)::text as refund_method_text,
           coalesce(p.refunded_on, (p.updated_at at time zone 'Asia/Kolkata')::date) as refund_day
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
  -- Refund for a cancelled invoice: the money the customer still had on the
  -- bill when it was cancelled. Any excess already refunded earlier (after an
  -- edit or a price correction, in customer_refunds) is not refunded again:
  -- it is taken off the bill's earliest payments first.
  select x.entry_date, 'customer_refund', -1, x.amount, x.mode, x.account_id,
         x.description, x.party, x.source_id
  from (
    select cp.refund_day as entry_date,
           (cp.amount - least(cp.amount, greatest(0::numeric,
              coalesce((select sum(r.amount) from customer_refunds r where r.invoice_id = cp.invoice_id), 0)
              - coalesce(sum(cp.amount) over (partition by cp.invoice_id order by cp.created_at, cp.id
                                              rows between unbounded preceding and 1 preceding), 0)
           )))::numeric(12,2) as amount,
           case cp.refund_method_text when 'cash' then 'cash' when 'upi' then 'upi' else 'bank' end as mode,
           (
             select d.account_id from finance_default_accounts d
             where d.kind = case cp.refund_method_text when 'cash' then 'cash' when 'upi' then 'upi' else 'bank' end
               and d.effective_from <= cp.updated_at
             order by d.effective_from desc
             limit 1
           ) as account_id,
           'Refund for cancelled invoice ' || coalesce(i.invoice_number, '') as description,
           coalesce(c.name, '') as party, cp.id as source_id
    from customer_payments cp
    left join invoices i on i.id = cp.invoice_id
    left join customers c on c.id = i.customer_id
    where cp.status::text = 'refunded'
  ) x
  where x.amount > 0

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
         coalesce(nullif(r.note, ''), 'Refund after price correction') || ' – invoice ' || coalesce(i.invoice_number, ''),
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
         coalesce(nullif(sr.note, ''), 'Refund from supplier after price correction') || coalesce(' – bill ' || nullif(b.bill_number, ''), ''),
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

-- 4. No future dates ---------------------------------------------------------------------
create or replace function public.no_future_date()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_col text := tg_argv[0];
  v_new text := to_jsonb(new) ->> v_col;
  v_old text;
  v_day date;
begin
  if v_new is null then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    v_old := to_jsonb(old) ->> v_col;
    if v_old is not distinct from v_new then
      return new;
    end if;
  end if;
  v_day := case when length(v_new) > 10
                then (v_new::timestamptz at time zone 'Asia/Kolkata')::date
                else v_new::date end;
  if v_day > (now() at time zone 'Asia/Kolkata')::date then
    raise exception 'The date % is in the future. Enter today''s date or an earlier one.', to_char(v_day, 'DD Mon YYYY');
  end if;
  return new;
end;
$$;
revoke all on function public.no_future_date() from public, anon, authenticated;

create trigger trg_invoices_no_future before insert or update on public.invoices
  for each row execute function public.no_future_date('issue_date');
create trigger trg_payments_no_future before insert or update on public.payments
  for each row execute function public.no_future_date('payment_date');
create trigger trg_sales_returns_no_future before insert or update on public.sales_returns
  for each row execute function public.no_future_date('return_date');
create trigger trg_purchase_returns_no_future before insert or update on public.purchase_returns
  for each row execute function public.no_future_date('return_date');
create trigger trg_supplier_bills_no_future before insert or update on public.supplier_bills
  for each row execute function public.no_future_date('bill_date');
create trigger trg_supplier_payments_no_future before insert or update on public.supplier_payments
  for each row execute function public.no_future_date('payment_date');
create trigger trg_customer_refunds_no_future before insert or update on public.customer_refunds
  for each row execute function public.no_future_date('refund_date');
create trigger trg_supplier_refunds_no_future before insert or update on public.supplier_refunds
  for each row execute function public.no_future_date('refund_date');
create trigger trg_finance_entries_no_future before insert or update on public.finance_entries
  for each row execute function public.no_future_date('entry_date');
create trigger trg_salary_payments_no_future before insert or update on public.salary_payments
  for each row execute function public.no_future_date('payment_date');
create trigger trg_account_transfers_no_future before insert or update on public.account_transfers
  for each row execute function public.no_future_date('transfer_date');
create trigger trg_investments_no_future before insert or update on public.investments
  for each row execute function public.no_future_date('investment_date');
