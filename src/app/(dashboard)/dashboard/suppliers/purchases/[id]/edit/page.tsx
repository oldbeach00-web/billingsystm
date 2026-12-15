"use client";

import { useParams } from "next/navigation";
import { InvoiceEditor } from "@/components/invoices/InvoiceEditor";

export default function EditPurchaseInvoicePage() {
  const { id } = useParams<{ id: string }>();
  return <InvoiceEditor kind="purchase" id={id} />;
}
