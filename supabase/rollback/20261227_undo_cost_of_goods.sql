-- Undo audit batch 4b (20261227000000_cost_of_goods.sql): cost of goods sold.
-- Removes the trigger and its function. The unit_cost column is kept, because the costs it
-- holds are the record of what was sold at what cost; drop it by hand only if you are sure.
drop trigger if exists trg_invoice_items_cost on public.invoice_items;
drop function if exists public.invoice_item_cost();
