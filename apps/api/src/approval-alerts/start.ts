// Builds the alert worker (approvals.md A-19, A-21): the runtime pool claims under RLS, the service pool only finds the tenants.
import { createAlertWorker, createExpoPush, createPushSender, type AlertRunSummary } from "@zs/core";
import { describeCronError } from "../cron-alerts.js";
import { serviceOf, withDualPools } from "../delivery/worker-kit.js";
import { PUSH_TIMEOUT_MS, type ApprovalAlertsEnv } from "./config.js";

export const startApprovalAlerts = (
  env: ApprovalAlertsEnv,
  deps: { readonly clock: { now(): Date }; readonly fetch?: (url: string, init: RequestInit) => Promise<Response> },
) => withDualPools(env, { runtimeApp: "zs-approval-alerts", serviceApp: "zs-approval-alerts-service", label: "Approval alerts", runtimeMax: 1 },
  ({ servicePool, db }): { runner: { run(): Promise<AlertRunSummary> } } => {
    const send = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
    return { runner: createAlertWorker({
      service: serviceOf(servicePool), db, clock: deps.clock, timeoutMs: PUSH_TIMEOUT_MS, budgetMs: env.budgetMs,
      ...(env.keys === null ? {} : { send: createPushSender({ keys: env.keys, clock: deps.clock, timeoutMs: PUSH_TIMEOUT_MS, fetch: send }) }),
      ...(env.app === null ? {} : { app: createExpoPush({ ...env.app, timeoutMs: PUSH_TIMEOUT_MS, fetch: send }) }),
      report: (e) => console.error("Approval alert not sent", "error" in e ? { tenantId: e.tenantId, error: describeCronError(e.error) } : e),
    }) };
  });
