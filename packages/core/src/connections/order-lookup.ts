// Connections C-32, C-43: what every store's order lookup does around its own reads. No order is told from a store that is
// switched off, gone or changed, and the log says how it ended, never what was asked.
import type { OrderLookupAnswer, OrderStatus } from "@zs/contracts";

export type NoAnswer = Exclude<OrderLookupAnswer, { outcome: "matched" }>;
/** C-46: one order and who placed it. It stays inside the worker: no answer, report or error has it. */
export interface FoundOrder {
  readonly outcome: "found"; readonly connectionId: string; readonly orderId: string;
  /** Null: the order has no address. */ readonly placedBy: string | null;
  /** Null: the store's answer cannot be told. */ readonly order: OrderStatus | null;
}
export interface OrderQuestion { readonly tenantId: string; readonly orderNumber: string; readonly replyEmail: string }
interface StoreRow { readonly id: string; readonly status: string; readonly external_account_id: string | null }
export async function askStore<Row extends StoreRow, A extends { readonly outcome: string } = OrderLookupAnswer>(deps: {
  readonly enabled: boolean;
  /** The tenant's live connection to this kind of store, read by tenant. */
  readonly connectionOf: () => Promise<Row | null>;
  /** False: no order of this kind of store can have that number, so nothing is read. */ readonly known?: boolean;
  readonly look: (row: Row) => Promise<A | NoAnswer>;
  readonly report: (e: { readonly connectionId: string | null; readonly code: string; readonly ms: number }) => void;
  readonly nowMs: () => number;
}): Promise<A | NoAnswer> {
  const started = deps.nowMs();
  let connectionId: string | null = null;
  const report = (code: string) => deps.report({ connectionId, code, ms: Math.max(0, deps.nowMs() - started) });
  const answer = async (): Promise<A | NoAnswer> => {
    if (!deps.enabled) return { outcome: "off" };
    const row = await deps.connectionOf();
    connectionId = row?.id ?? null;
    if (!row) return { outcome: "not_connected" };
    if (row.status !== "active") return { outcome: "needs_reconnect" };
    if (deps.known === false) return { outcome: "not_matched" };
    const out = await deps.look(row);
    // A disconnect, an uninstall or another store that committed meanwhile wins, over a failure too: the store that was
    // just disconnected refuses its old key.
    const after = await deps.connectionOf();
    if (!after || after.id !== row.id || after.external_account_id !== row.external_account_id) return { outcome: "not_connected" };
    return after.status === "active" ? out : { outcome: "needs_reconnect" };
  };
  // A database that fails is a line in the log too, and still an error for the caller.
  const out = await answer().catch((err: unknown) => { report("failed"); throw err; });
  report(["matched", "found", "not_matched"].includes(out.outcome) ? "answered" : out.outcome);
  return out;
}
