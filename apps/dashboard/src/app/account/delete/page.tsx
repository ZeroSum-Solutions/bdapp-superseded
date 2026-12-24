import type { Metadata } from "next";
import { DeleteView } from "@/components/account/delete-view";

export const metadata: Metadata = { title: "Delete this business" };
export default function DeletePage() { return <DeleteView />; }
