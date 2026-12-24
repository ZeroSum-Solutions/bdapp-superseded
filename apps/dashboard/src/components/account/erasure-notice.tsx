"use client";

import { CheckCircle, WarningCircle } from "@phosphor-icons/react";
import type { QueryKey } from "@tanstack/react-query";
import type { ErasureRequest } from "@zs/contracts";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ErrorNote } from "@/components/ui/states";
import { useBusinessErasure, useDisplayZone, useKeys } from "@/lib/queries";
import { DELETE_DATA, useCan } from "@/lib/session";
import { cn } from "@/lib/utils";
import { ActionButton, LINK_CLS, NoticeStrip, useIntentMutation, When, useWriteEnv } from "./shared";

export const DELETE_PATH = "/account/delete", BUSINESS_NOTICE = "business-erasure", CUSTOMER_NOTICE = "customer-erasure";
/** Asks for the time zone of the business only where a date shows. */
export const ShownAt = ({ at }: { at: string }) => <When at={at} zone={useDisplayZone()} />;

/** DR-5, DR-13: when a deletion runs, for everybody who sees the record. Any owner can take it back here until it starts. */
export function ErasureNotice({ id, state, queryKey, words }: {
  id: string; state: { request: ErasureRequest | null } | null | undefined; queryKey: QueryKey;
  words: { planned: (when: ReactNode) => ReactNode; running: string; keep: string; kept: string };
}) {
  const [{ api, qc }, owner, box, path] = [useWriteEnv(), useCan(DELETE_DATA), useRef<HTMLDivElement>(null), usePathname()], request = state?.request ?? null;
  /** The request that was taken back here, or that this tried to take back. The next page starts without it. */
  const [tried, setTried] = useState<string | null>(null), [seen, setSeen] = useState(path);
  if (seen !== path) { setSeen(path); setTried(null); }
  const keep = useIntentMutation({
    run: (requestId: string, options) => api.cancelErasure(requestId, options), invalidate: () => [queryKey], failOffline: true,
    onSuccess: () => { qc.setQueryData<{ request: ErasureRequest | null }>(queryKey, (now) => now && { ...now, request: null }); },
  });
  // It is over for that request, whoever took it back, and also when the answer was lost: say so. No answer about the record itself means that it is gone.
  const over = tried !== null && (request?.id !== tried || request.status !== "waiting"), kept = over && !!state && !request;
  useEffect(() => { if (over && document.activeElement === document.body) box.current?.focus(); }, [over]);
  if (!request && !kept) return null;
  const Icon = request ? WarningCircle : CheckCircle;
  return (
    <div ref={box} id={id} data-testid={id} tabIndex={-1} className="mb-4 space-y-2 outline-none">
      <div className={cn("flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md p-3 text-sm text-fg-2", request ? "bg-warn-tint" : "bg-success-tint")}>
        <p role="status" className="flex min-w-0 flex-1 basis-60 items-start gap-2">
          <Icon size={20} aria-hidden className={cn("mt-px shrink-0", request ? "text-warn" : "text-success")} />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {!request ? words.kept : request.status === "waiting" ? words.planned(<ShownAt at={request.dueAt} />) : words.running}
          </span>
        </p>
        {owner && request?.status === "waiting" ? (
          <ActionButton variant="secondary" busy={keep.isPending} label={words.keep} busyLabel="Taking it back" onClick={() => { setTried(request.id); keep.mutate(request.id); }} />
        ) : null}
      </div>
      {keep.isError && tried !== null && request?.id === tried ? <ErrorNote error={keep.error} /> : null}
    </div>
  );
}

/** Every member sees the date on every page (DR-13). Owners also see that a deletion stopped, for as long as the server says so (DR-14). */
export function BusinessErasureNotice() {
  const [state, { keys }, path] = [useBusinessErasure().data, useKeys(), usePathname()];
  return (
    <>
      <ErasureNotice id={BUSINESS_NOTICE} state={state} queryKey={keys.businessErasure} words={{
        planned: (when) => <>This business and everything in it will be deleted on {when}.</>,
        running: "This business is being deleted now. This cannot be taken back.",
        keep: "Keep this business", kept: "This business stays. Nothing was deleted.",
      }} />
      {state?.stopped && !state.request && path !== DELETE_PATH ? (
        <NoticeStrip tone="danger" testId="business-erasure-stopped" className="mb-4 items-center">
          The deletion of this business stopped, and nothing was deleted. <Link href={DELETE_PATH} className={LINK_CLS}>See why</Link>
        </NoticeStrip>
      ) : null}
    </>
  );
}
