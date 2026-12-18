-- Audit batch 5: bill amounts (audit report 18 Dec 2026: M1, M2, M4, M8, M9)
--
-- M1, M2: quantities, prices, costs, discounts and payments with more than 2 decimals are refused
--         with a clear message, instead of being rounded one way on screen and another way in the
--         database (stock, totals and cancels then drifted by a paisa or a hundredth of a unit).
-- M4:     a saved draft becomes a bill through create_invoice_from_draft, which locks the draft,
--         makes the bill and cancels the draft in one step, so the same draft can't become two bills.
-- M8:     correcting a customer payment can't leave the bill with less than nothing paid.
-- M9:     a customer with a GSTIN and no State is billed by the state in the GSTIN (first two digits).
--
-- Existing rows are not changed. Rollback: supabase/rollback/20261228_undo_bill_amounts.sql
-- Live function text can have Windows line ends: they are removed before the text edits.

create or replace function private.check_2dp(p_value numeric, p_label text)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_value is not null and p_value <> round(p_value, 2) then
    raise exception '% can have at most 2 decimals (you entered %).', p_label, p_value;
  end if;
end;
$$;

create or replace function private.check_bill_decimals(p_items jsonb, p_overall numeric, p_payments jsonb)
returns void
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_item jsonb;
  v_key text;
  v_label text;
  v_name text;
begin
  perform private.check_2dp(p_overall, 'The overall discount');
  if jsonb_typeof(p_items) = 'array' then
    for v_item in select * from jsonb_array_elements(p_items)
    loop
      v_name := coalesce(nullif(trim(v_item->>'description'), ''), 'an item');
      foreach v_key in array array['quantity', 'unit_price', 'unit_cost', 'discount_percentage', 'discount_amount']
      loop
        if jsonb_typeof(v_item->v_key) in ('number', 'string') and (v_item->>v_key) ~ '^\s*-?[0-9]*\.?[0-9]+\s*$' then
          v_label := case v_key when 'quantity' then 'Quantity' when 'unit_price' then 'Price'
                                when 'unit_cost' then 'Cost' when 'discount_percentage' then 'Discount %'
                                else 'Discount ₹' end;
          perform private.check_2dp((v_item->>v_key)::numeric, v_label || ' for "' || v_name || '"');
        end if;
      end loop;
    end loop;
  end if;
  if jsonb_typeof(p_payments) = 'array' then
    for v_item in select * from jsonb_array_elements(p_payments)
    loop
      if jsonb_typeof(v_item->'amount') in ('number', 'string') and (v_item->>'amount') ~ '^\s*-?[0-9]*\.?[0-9]+\s*$' then
        perform private.check_2dp((v_item->>'amount')::numeric, 'A payment amount');
      end if;
    end loop;
  end if;
end;
$$;

-- State from the first two digits of a GSTIN (names as the app's state picker spells them)
create or replace function private.gstin_state(p_gstin text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case substr(upper(trim(coalesce(p_gstin, ''))), 1, 2)
    when '01' then 'Jammu and Kashmir' when '02' then 'Himachal Pradesh' when '03' then 'Punjab'
    when '04' then 'Chandigarh' when '05' then 'Uttarakhand' when '06' then 'Haryana'
    when '07' then 'Delhi' when '08' then 'Rajasthan' when '09' then 'Uttar Pradesh'
    when '10' then 'Bihar' when '11' then 'Sikkim' when '12' then 'Arunachal Pradesh'
    when '13' then 'Nagaland' when '14' then 'Manipur' when '15' then 'Mizoram'
    when '16' then 'Tripura' when '17' then 'Meghalaya' when '18' then 'Assam'
    when '19' then 'West Bengal' when '20' then 'Jharkhand' when '21' then 'Odisha'
    when '22' then 'Chhattisgarh' when '23' then 'Madhya Pradesh' when '24' then 'Gujarat'
    when '25' then 'Dadra and Nagar Haveli and Daman and Diu'
    when '26' then 'Dadra and Nagar Haveli and Daman and Diu'
    when '27' then 'Maharashtra' when '28' then 'Andhra Pradesh' when '29' then 'Karnataka'
    when '30' then 'Goa' when '31' then 'Lakshadweep' when '32' then 'Kerala'
    when '33' then 'Tamil Nadu' when '34' then 'Puducherry' when '35' then 'Andaman and Nicobar Islands'
    when '36' then 'Telangana' when '37' then 'Andhra Pradesh' when '38' then 'Ladakh'
    else null end
$$;

grant execute on function private.check_2dp(numeric, text) to authenticated;
grant execute on function private.check_bill_decimals(jsonb, numeric, jsonb) to authenticated;
grant execute on function private.gstin_state(text) to authenticated;

do $mig$
declare
  v_fn regprocedure;
  v_src text;
  v_new text;
  v_check text;
  r record;
begin
  for r in
    select * from (values
      ('public.create_invoice(uuid,boolean,date,date,text,numeric,text,jsonb,jsonb,text)', 'perform private.check_bill_decimals(p_items, p_overall_discount_value, p_payments);'),
      ('public.edit_invoice(uuid,date,text,jsonb,text,numeric,text,text)', 'perform private.check_bill_decimals(p_items, p_overall_discount_value, null);'),
      ('public.correct_invoice_prices(uuid,jsonb,text,text)', 'perform private.check_bill_decimals(p_lines, null, null);'),
      ('public.create_purchase_invoice(uuid,text,date,date,text,text,boolean,boolean,jsonb,jsonb,text,numeric)', 'perform private.check_bill_decimals(p_items, p_overall_discount_value, p_payments);'),
      ('public.edit_purchase_invoice(uuid,text,date,date,text,text,jsonb,text,numeric,jsonb,text)', 'perform private.check_bill_decimals(p_items, p_overall_discount_value, null);'),
      ('public.correct_purchase_invoice_prices(uuid,jsonb,jsonb,text)', 'perform private.check_bill_decimals(p_lines, null, null);'),
      ('public.record_payment(uuid,numeric,text,date,text)', 'perform private.check_2dp(p_amount, ''The amount'');'),
      ('public.correct_customer_payment(uuid,numeric,text,text)', 'perform private.check_2dp(p_amount, ''The amount'');'),
      ('public.pay_supplier(uuid,uuid,numeric,text,uuid,date,text,text)', 'perform private.check_2dp(p_amount, ''The amount'');'),
      ('public.correct_supplier_payment(uuid,numeric,text,uuid,text)', 'perform private.check_2dp(p_amount, ''The amount'');')
    ) as t(sig, chk)
  loop
    v_fn := r.sig::regprocedure;
    v_src := replace(pg_get_functiondef(v_fn), chr(13), '');
    if position(E'\nbegin\n' in v_src) = 0 then
      raise exception '%: expected text not found (begin)', r.sig;
    end if;
    if position('check_2dp' in v_src) > 0 or position('check_bill_decimals' in v_src) > 0 then
      raise exception '%: already has the decimals check', r.sig;
    end if;
    v_new := regexp_replace(v_src, E'\nbegin\n', E'\nbegin\n  ' || r.chk || E'\n');
    execute v_new;
  end loop;

  -- M9: GSTIN state when the customer has no State
  v_src := replace(pg_get_functiondef('public.create_invoice(uuid,boolean,date,date,text,numeric,text,jsonb,jsonb,text)'::regprocedure), chr(13), '');
  v_check := E'select nullif(trim(state), \'\') into v_customer_state\n    from customers where id = p_customer_id;';
  if position(v_check in v_src) = 0 then
    raise exception 'create_invoice: expected text not found (customer state)';
  end if;
  v_new := replace(v_src, v_check,
    E'select coalesce(nullif(trim(state), \'\'), private.gstin_state(gstin)) into v_customer_state\n    from customers where id = p_customer_id;');
  execute v_new;

  -- M8: a corrected payment can't leave the bill with less than nothing paid
  v_src := replace(pg_get_functiondef('public.correct_customer_payment(uuid,numeric,text,text)'::regprocedure), chr(13), '');
  v_check := E'  if v_new_paid > v_inv.total_amount then';
  if position(v_check in v_src) = 0 then
    raise exception 'correct_customer_payment: expected text not found (over-paid check)';
  end if;
  v_new := replace(v_src, v_check,
    E'  if v_new_paid < 0 then\n'
    || E'    raise exception ''The corrected amount leaves invoice % with less than nothing paid: % was already given back on it. The least this payment can be is %.'',\n'
    || E'      v_inv.invoice_number, v_pay.amount - v_inv.amount_paid, v_pay.amount - v_inv.amount_paid;\n'
    || E'  end if;\n' || v_check);
  execute v_new;
end
$mig$;

-- M4: make a bill from a saved draft in one step
create or replace function public.create_invoice_from_draft(
  p_draft_id uuid,
  p_customer_id uuid, p_is_draft boolean, p_issue_date date, p_due_date date,
  p_overall_discount_type text, p_overall_discount_value numeric, p_notes text,
  p_items jsonb, p_payments jsonb, p_price_type text)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_draft record;
  v_result jsonb;
begin
  perform set_config('app.sales_rpc', 'on', true);
  if not public.is_app_admin() then
    raise exception 'Not authorised';
  end if;
  -- The lock makes a second save of the same draft wait, then find it already replaced
  select id, invoice_number, status::text as status into v_draft
    from invoices where id = p_draft_id for update;
  if not found then
    raise exception 'This draft no longer exists. Open Invoices to check whether the bill was already made.';
  end if;
  if v_draft.status <> 'draft' then
    raise exception 'Draft #% was already replaced or cancelled, so no new bill was made. Open Invoices to check.', v_draft.invoice_number;
  end if;

  v_result := public.create_invoice(p_customer_id, p_is_draft, p_issue_date, p_due_date,
    p_overall_discount_type, p_overall_discount_value, p_notes, p_items, p_payments, p_price_type);

  perform public.cancel_invoice(p_draft_id,
    'Replaced by ' || case when p_is_draft then 'draft' else 'invoice' end || ' #' || (v_result->>'invoice_number'),
    false, null);

  return v_result || jsonb_build_object('replaced_draft', v_draft.invoice_number);
end;
$$;
revoke all on function public.create_invoice_from_draft(uuid, uuid, boolean, date, date, text, numeric, text, jsonb, jsonb, text) from public, anon;
grant execute on function public.create_invoice_from_draft(uuid, uuid, boolean, date, date, text, numeric, text, jsonb, jsonb, text) to authenticated;
