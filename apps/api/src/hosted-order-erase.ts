// Operator-run erasure of one buyer's order replies from Etsy orders (connections.md C-34); service_role only. Etsy sends no privacy event.
// Neither the address nor an order number is printed or recorded: only how many replies.
import { parseArgs } from "node:util";
import { contactEmailInputSchema, uuidSchema } from "@zs/contracts";
import { eraseEtsyBuyer, type OrderCustomer } from "@zs/core";
import { asService } from "@zs/db";
import { describeError, describeHosted, refuser, type HostedDatabaseTarget } from "./hosted.js";
import {
  DryRunRollback, HOSTED_MODE_OPTIONS, parseHostedModeFlags, parseHostedTarget, readTenantName, runDryRollback, runManagedFlow,
  type ApplyMode, type BaseHostedDeps,
} from "./script-utils.js";

export interface OrderEraseSummary { readonly tenantId: string; readonly tenantName: string; readonly replies: number }
export interface HostedOrderEraseConfig {
  readonly tenantId: string; readonly customer: OrderCustomer; readonly mode: ApplyMode; readonly target: HostedDatabaseTarget;
}
const refuse: (reason: string) => never = refuser("erase order replies");

export function parseHostedOrderEraseArgs(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): HostedOrderEraseConfig {
  const { values: v } = parseArgs({ args: [...argv], options: {
    tenant: { type: "string" }, email: { type: "string" }, order: { type: "string", multiple: true }, ...HOSTED_MODE_OPTIONS } });
  const tenant = uuidSchema.safeParse(v.tenant), email = v.email === undefined ? null : contactEmailInputSchema.safeParse(v.email);
  if (!tenant.success) refuse("pass --tenant <uuid>");
  if (email === null && !v.order) refuse("pass --email <address>, --order <number> (as often as needed), or both");
  if (email !== null && !email.success) refuse("--email is not an email address");
  const orderIds = (v.order ?? []).map((n) => /^#?([1-9][0-9]{0,19})$/.exec(n.trim())?.[1] ?? refuse("--order is not an Etsy order number"));
  return { tenantId: tenant.data, customer: { orderIds, email: email?.data ?? null }, mode: parseHostedModeFlags(v), target: parseHostedTarget(env) };
}

export function runHostedOrderErase(config: HostedOrderEraseConfig, deps: BaseHostedDeps): Promise<OrderEraseSummary> {
  const { tenantId, customer } = config;
  const erase = (dryRun: boolean) => runDryRollback(() => asService(deps.service, async (tx): Promise<OrderEraseSummary> => {
    const row = await readTenantName(tx, tenantId);
    if (!row) refuse(`tenant ${tenantId} does not exist`);
    const summary = { tenantId, tenantName: row.name, replies: await eraseEtsyBuyer(tx, tenantId, customer, deps.clock.now()) };
    if (dryRun) throw new DryRunRollback(summary);
    return summary;
  }));
  return runManagedFlow(config.mode, {
    target: describeHosted(config.target), initial: { tenantId }, dryRunResult: "rolled back",
    checkBackup: deps.checkBackup, clock: deps.clock, log: deps.log, logError: deps.logError, execute: erase,
    verify: async (_applied, receipt) => {
      const { replies } = await erase(true); receipt.repliesLeft = replies;
      if (replies !== 0) throw new Error("Order replies of this buyer are still there");
    },
    finalize: async ({ receipt, phase, failure, plan, result }) => {
      let committed: boolean | "unknown" = false;
      if (phase === "verify" && result) committed = result.replies > 0;
      else if (phase === "apply" && plan && plan.replies > 0) {
        try {
          const { replies } = await erase(true); receipt.repliesLeft = replies;
          committed = replies === 0 ? true : replies === plan.replies ? false : "unknown";
        } catch (error) { receipt.repliesLeft = `unreadable: ${describeError(error)}`; committed = "unknown"; }
      }
      return { committed, result: failure ? "failed" : result!.replies === 0 ? "unchanged" : "committed" };
    },
  });
}
