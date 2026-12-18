-- Undo audit batch 7 database part: bills stop saving details. The columns and any saved
-- details are kept, so bills made meanwhile still print as made.
drop trigger if exists trg_invoices_save_details on public.invoices;
drop function if exists public.invoices_save_details();
