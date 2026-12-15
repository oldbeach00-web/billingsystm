"use client";

import { useParams } from "next/navigation";
import { ReturnEditor } from "@/components/returns/ReturnEditor";

export default function SalesReturnPage() {
  const { id } = useParams<{ id: string }>();
  return <ReturnEditor kind="sales" id={id} />;
}
