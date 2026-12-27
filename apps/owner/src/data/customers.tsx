import type { NewContact } from "@zs/client";
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { addCustomer, addedText } from "../lib/customers";
import { useToast } from "../ui/toast";
import { useApp } from "./app";

/** What was typed, once the typing pauses. */
export function useSettled(text: string, ms = 250) {
  const [settled, setSettled] = useState(text);
  useEffect(() => { const timer = setTimeout(() => setSettled(text), ms); return () => clearTimeout(timer); }, [text, ms]);
  return settled;
}
export function useCustomers(search: string) {
  const { customers } = useApp().api;
  return useInfiniteQuery({
    queryKey: ["customers", search], queryFn: ({ pageParam, signal }) => customers.list(search, pageParam, { signal }),
    initialPageParam: null as string | null, getNextPageParam: (page) => page.nextCursor, placeholderData: keepPreviousData,
  });
}
/** Each read stands alone: a member can see the record without the calendar (OA-14). */
export function useCustomer(id: string) {
  const { customers } = useApp().api;
  return {
    record: useQuery({ queryKey: ["customer", id], queryFn: ({ signal }) => customers.one(id, { signal }) }),
    deals: useQuery({ queryKey: ["customerDeals", id], queryFn: ({ signal }) => customers.deals(id, { signal }) }),
    pipelines: useQuery({ queryKey: ["pipelines"], queryFn: ({ signal }) => customers.pipelines({ signal }) }),
    appointments: useQuery({ queryKey: ["customerAppointments", id], queryFn: ({ signal }) => customers.appointments(id, Date.now(), { signal }) }),
  };
}
export function useAddCustomer() {
  const { api, intents } = useApp(), client = useQueryClient(), toast = useToast();
  return useMutation({
    mutationFn: (contact: NewContact) => addCustomer(api.customers, intents, contact),
    // Here, and not at the form: it is said also to a member who left the form before the answer came.
    onSuccess: (added) => {
      client.setQueryData(["customer", added.contact.id], added.contact);
      void client.invalidateQueries({ queryKey: ["customers"] });
      toast(addedText(added));
    },
  });
}
