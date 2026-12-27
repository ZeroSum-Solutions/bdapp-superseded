"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useApi } from "@/lib/api/react";
import type { ManagedConnection } from "@/lib/api";
import type { ReturnNotice } from "@/lib/calendar-sync";
import { connectedElsewhere, pollConnectStatus } from "@/lib/managed-connections";
import { useKeys } from "@/lib/queries";
import { invalidateAll } from "./shared";

export interface ConnectStatusWords { toolkit: string | null; timeout: string; notice: (outcome: string | null, reason: string | null) => ReturnNotice | null }

/** Polls connect status once per `active` edge; reads deps from a ref so rerenders never restart the loop. */
export function useConnectStatus(active: boolean, words: ConnectStatusWords, onSettled: (n: ReturnNotice | null) => void) {
  const [api, qc, { keys }] = [useApi(), useQueryClient(), useKeys()];
  const latest = useRef({ api, qc, keys, words, onSettled });
  latest.current = { api, qc, keys, words, onSettled };
  useEffect(() => {
    if (!active) return undefined;
    let stopped = false;
    const settle = (n: ReturnNotice | null) => { if (!stopped) latest.current.onSettled(n); };
    void (async () => {
      try {
        const res = await pollConnectStatus(() => latest.current.api.checkManagedConnectStatus(), { stopped: () => stopped });
        if (res === "stopped") return;
        if (res === "timeout") { settle({ tone: "info", message: latest.current.words.timeout }); return; }
        await invalidateAll(latest.current.qc, [latest.current.keys.managedPending, latest.current.keys.managedConnections]);
        const { qc: cache, keys: k, words: w } = latest.current;
        const other = res.connection === "connected" && connectedElsewhere(w.toolkit, cache.getQueryData<ManagedConnection[]>(k.managedConnections));
        settle(other ? w.notice("error", "attempt_changed") : w.notice(res.connection, res.reason ?? null));
      } catch { settle(latest.current.words.notice("error", "unavailable")); }
    })();
    return () => { stopped = true; };
  }, [active]);
}
