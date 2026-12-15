"use client";

import { useParams } from "next/navigation";
import { InvoiceEditor } from "@/components/invoices/InvoiceEditor";

export default function EditInvoicePage() {
  const { id } = useParams<{ id: string }>();
  return <InvoiceEditor kind="sales" id={id} />;
}
