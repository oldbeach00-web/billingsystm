-- Rollback for 20261225000000_money_dates.sql. The two new payments columns (refunded_on, refund_method)
-- are kept with their values (the restored ledger simply stops reading them).
drop trigger if exists trg_invoices_no_future on public.invoices;
drop trigger if exists trg_payments_no_future on public.payments;
drop trigger if exists trg_sales_returns_no_future on public.sales_returns;
drop trigger if exists trg_purchase_returns_no_future on public.purchase_returns;
drop trigger if exists trg_supplier_bills_no_future on public.supplier_bills;
drop trigger if exists trg_supplier_payments_no_future on public.supplier_payments;
drop trigger if exists trg_customer_refunds_no_future on public.customer_refunds;
drop trigger if exists trg_supplier_refunds_no_future on public.supplier_refunds;
drop trigger if exists trg_finance_entries_no_future on public.finance_entries;
drop trigger if exists trg_salary_payments_no_future on public.salary_payments;
drop trigger if exists trg_account_transfers_no_future on public.account_transfers;
drop trigger if exists trg_investments_no_future on public.investments;
drop function if exists public.no_future_date();

alter table public.invoices alter column issue_date set default current_date;
alter table public.finance_entries alter column entry_date set default current_date;
alter table public.salary_payments alter column payment_date set default current_date;
alter table public.account_transfers alter column transfer_date set default current_date;
alter table public.supplier_bills alter column bill_date set default current_date;
alter table public.supplier_payments alter column payment_date set default current_date;
alter table public.customer_refunds alter column refund_date set default current_date;
alter table public.supplier_refunds alter column refund_date set default current_date;
alter table public.investments alter column investment_date set default current_date;

do $undo$
declare
  f text;
  d text;
begin
  foreach f in array array['public.record_payment(uuid,numeric,text,date,text)',
                           'public.pay_supplier(uuid,uuid,numeric,text,uuid,date,text,text)'] loop
    d := pg_get_functiondef(f::regprocedure);
    execute replace(d, 'coalesce(p_payment_date, (now() at time zone ''Asia/Kolkata'')::date)', 'coalesce(p_payment_date, current_date)');
  end loop;
  d := pg_get_functiondef('public.create_purchase_invoice(uuid,text,date,date,text,text,boolean,boolean,jsonb,jsonb,text,numeric)'::regprocedure);
  execute replace(d, 'coalesce(nullif(v_pay->>''date'', '''')::date, (now() at time zone ''Asia/Kolkata'')::date),', 'p_bill_date,');
end
$undo$;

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
  -- Refund for a cancelled invoice: the money the customer still had on the
  -- bill when it was cancelled. Any excess already refunded earlier (after an
  -- edit or a price correction, in customer_refunds) is not refunded again:
  -- it is taken off the bill's earliest payments first.
  select x.entry_date, 'customer_refund', -1, x.amount, x.mode, x.account_id,
         x.description, x.party, x.source_id
  from (
    select (cp.updated_at at time zone 'Asia/Kolkata')::date as entry_date,
           (cp.amount - least(cp.amount, greatest(0::numeric,
              coalesce((select sum(r.amount) from customer_refunds r where r.invoice_id = cp.invoice_id), 0)
              - coalesce(sum(cp.amount) over (partition by cp.invoice_id order by cp.created_at, cp.id
                                              rows between unbounded preceding and 1 preceding), 0)
           )))::numeric(12,2) as amount,
           cp.mode, cp.account_id,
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

drop function if exists public.cancel_invoice(uuid, text, boolean, text);
CREATE OR REPLACE FUNCTION public.cancel_invoice(p_invoice_id uuid, p_reason text, p_refund_payments boolean)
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
    update payments set status = 'refunded'::payment_status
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
revoke all on function public.cancel_invoice(uuid, text, boolean) from public, anon;
grant execute on function public.cancel_invoice(uuid, text, boolean) to authenticated;

