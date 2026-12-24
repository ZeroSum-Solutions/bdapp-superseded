// data-retention.md DR-1: the words and IDs of a result that belong to the receipt. The database refuses any change of them.
import type { JsonValue } from "@zs/contracts";
import { asObj } from "../common.js";

const RECEIPT_WORDS = ["outcome", "status", "notice", "customerNotice", "changed", "applied", "id", "approvalId"] as const;
/** `next`, an emptied form of the stored result `was`, with the receipt part exactly as it was. */
export function keepReceipt(was: unknown, next: unknown): JsonValue {
  const old = asObj(was), out = asObj(next);
  if (!old || !out) return next as JsonValue;
  const kept: Record<string, unknown> = { ...out };
  for (const word of RECEIPT_WORDS) if (Object.hasOwn(old, word)) kept[word] = old[word];
  const id = asObj(old["contact"])?.["id"];
  if (id !== undefined) kept["contact"] = { ...asObj(out["contact"]), id };
  return kept as JsonValue;
}
