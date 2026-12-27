// Operator-run erasure of one buyer's order replies from Etsy or Faire orders (connections.md C-34); service_role only. Neither sends a privacy event.
// Neither the address nor an order number is printed or recorded: only how many replies, and how many links of a customer to a Faire retailer (C-44).
import { parseArgs } from "node:util";
import { ETSY_TOOLKIT, FAIRE_TOOLKIT, contactEmailInputSchema, uuidSchema } from "@zs/contracts";
import { eraseStoreBuyer, type OrderCustomer } from "@zs/core";
import { asService } from "@zs/db";
import { describeError, describeHosted, refuser, type HostedDatabaseTarget } from "./hosted.js";
import {
  DryRunRollback, HOSTED_MODE_OPTIONS, parseHostedModeFlags, parseHostedTarget, readTenantName, runDryRollback, runManagedFlow,
  type ApplyMode, type BaseHostedDeps,
} from "./script-utils.js";

export interface OrderEraseSummary { readonly tenantId: string; readonly tenantName: string; readonly replies: number; /** Live shops whose lookups on their way are now void. */ readonly shops: number; readonly links: number }
export interface HostedOrderEraseConfig {
  readonly tenantId: string; readonly toolkit: typeof ETSY_TOOLKIT | typeof FAIRE_TOOLKIT; readonly customer: OrderCustomer; readonly mode: ApplyMode; readonly target: HostedDatabaseTarget;
}
const refuse: (reason: string) => never = refuser("erase order replies");

/** Node's own message repeats the argument it did not expect, which here can be the buyer's address or order number. */
const readFlags = (argv: readonly string[]) => {
  try {
    return parseArgs({ args: [...argv], options: {
      tenant: { type: "string" }, toolkit: { type: "string", default: ETSY_TOOLKIT }, email: { type: "string" }, order: { type: "string", multiple: true }, ...HOSTED_MODE_OPTIONS } }).values;
  } catch { return refuse("an argument is unknown, has no value, or has no flag before it"); }
};

/** The store's own ID from the number that people see. Faire's ID is that number in small letters behind `bo_`. */
const ORDER_ID = {
  [ETSY_TOOLKIT]: (n: string) => /^#?([1-9][0-9]{0,19})$/.exec(n)?.[1],
  [FAIRE_TOOLKIT]: (n: string) => { const id = /^(?:#|bo_)?([A-Za-z0-9]{1,40})$/.exec(n)?.[1]; return id && `bo_${id.toLowerCase()}`; },
};
export function parseHostedOrderEraseArgs(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): HostedOrderEraseConfig {
  const v = readFlags(argv);
  const tenant = uuidSchema.safeParse(v.tenant), email = v.email === undefined ? null : contactEmailInputSchema.safeParse(v.email);
  if (!tenant.success) refuse("pass --tenant <uuid>");
  const toolkit = v.toolkit === ETSY_TOOLKIT || v.toolkit === FAIRE_TOOLKIT ? v.toolkit : refuse("--toolkit is etsy or faire");
  if (email === null && !v.order) refuse("pass --email <address>, --order <number> (as often as needed), or both");
  if (email !== null && !email.success) refuse("--email is not an email address");
  const orderIds = (v.order ?? []).map((n) => ORDER_ID[toolkit](n.trim()) ?? refuse(`--order is not an order number of ${toolkit}`));
  return { tenantId: tenant.data, toolkit, customer: { orderIds, email: email?.data ?? null }, mode: parseHostedModeFlags(v), target: parseHostedTarget(env) };
}

export function runHostedOrderErase(config: HostedOrderEraseConfig, deps: BaseHostedDeps): Promise<OrderEraseSummary> {
  const { tenantId, toolkit, customer } = config;
  const erase = (dryRun: boolean) => runDryRollback(() => asService(deps.service, async (tx): Promise<OrderEraseSummary> => {
    const row = await readTenantName(tx, tenantId);
    if (!row) refuse(`tenant ${tenantId} does not exist`);
    const summary = { tenantId, tenantName: row.name, ...(await eraseStoreBuyer(tx, tenantId, toolkit, customer, deps.clock.now())) };
    if (dryRun) throw new DryRunRollback(summary);
    return summary;
  }));
  /** How many replies and links a second run would still erase, written to the receipt. */
  const left = async (receipt: Record<string, unknown>) => {
    try {
      const { replies, links } = await erase(true);
      Object.assign(receipt, { repliesLeft: replies, linksLeft: links });
      return replies + links;
    }
    catch (error) { receipt.repliesLeft = `unreadable: ${describeError(error)}`; throw error; }
  };
  return runManagedFlow(config.mode, {
    target: describeHosted(config.target), initial: { tenantId, toolkit }, dryRunResult: "rolled back",
    checkBackup: deps.checkBackup, clock: deps.clock, log: deps.log, logError: deps.logError, execute: erase,
    verify: async (_applied, receipt) => {
      if (await left(receipt) !== 0) throw new Error("Order replies or links of this buyer are still there");
    },
    finalize: async ({ receipt, phase, failure, result }) => {
      const changed = result !== undefined && result.replies + result.shops + result.links > 0;
      // An apply that failed may still have been committed: the answer can be lost after the commit. What is left is told, not concluded from.
      if (phase === "apply") { await left(receipt).catch(() => undefined); return { committed: "unknown", result: "failed" }; }
      return { committed: phase === "verify" && changed, result: failure ? "failed" : changed ? "committed" : "unchanged" };
    },
  });
}
