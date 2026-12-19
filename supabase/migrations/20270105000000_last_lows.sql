-- Audit batch 13 (audit report 18 Dec 2026: L6 part): a ₹0 sales bill can be edited
--
-- A bill can be made for ₹0 (for example a free item or a 100% discount), but edit_invoice and
-- correct_invoice_prices refused any total that wasn't above ₹0, so such a bill could never be
-- edited. Both now refuse only a total below ₹0; a ₹0 bill is "paid", as create_invoice makes it.
-- Existing bills are not changed. Rollback: supabase/rollback/20270105_undo_last_lows.sql

do $migration$
declare
  v_oid oid;
  v_def text;
  v_old text;
  v_new text;
begin
  select p.oid into strict v_oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'edit_invoice';
  v_def := replace(pg_get_functiondef(v_oid), chr(13), '');
  v_old := $o$  if v_grand <= 0 then
    raise exception 'The bill total must be greater than 0.';
  end if;
$o$;
  v_new := $n$  if v_grand < 0 then
    raise exception 'The bill total can''t be below 0.';
  end if;
$n$;
  if (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'edit_invoice: expected text not found exactly once';
  end if;
  execute replace(v_def, v_old, v_new);

  select p.oid into strict v_oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'correct_invoice_prices';
  v_def := replace(pg_get_functiondef(v_oid), chr(13), '');
  v_old := $o$  if v_grand <= 0 then
    raise exception 'The corrected invoice total must be greater than 0.';
  end if;
$o$;
  v_new := $n$  if v_grand < 0 then
    raise exception 'The corrected invoice total can''t be below 0.';
  end if;
$n$;
  if (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'correct_invoice_prices: expected text not found exactly once';
  end if;
  execute replace(v_def, v_old, v_new);
end;
$migration$;
