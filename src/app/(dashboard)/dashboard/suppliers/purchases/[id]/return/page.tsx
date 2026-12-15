"use client";

import { useParams } from "next/navigation";
import { ReturnEditor } from "@/components/returns/ReturnEditor";

export default function PurchaseReturnPage() {
  const { id } = useParams<{ id: string }>();
  return <ReturnEditor kind="purchase" id={id} />;
}
