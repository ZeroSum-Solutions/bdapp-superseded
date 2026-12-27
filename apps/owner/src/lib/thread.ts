import { isApiError, messageOf } from "@zs/client";
import type { ReplyStatus, ThreadDetail } from "@zs/contracts";

const OUTCOME: Partial<Record<ReplyStatus, string>> = { approved: "It is queued for delivery.", sent: "It was sent.", failed: "Its delivery failed." };
const STALE = new Set(["not_draft", "approved_by_other", "destination_changed"]);

/** What to say when a step on a reply is refused. Someone else getting there first is news, not an error. */
export function stepNotice(error: unknown, entries: ThreadDetail["entries"], replyId: string): { tone: "info" | "danger"; message: string } {
  const message = messageOf(error);
  if (!isApiError(error, "conflict")) return { tone: "danger", message };
  if (error.reason === "destination_changed" && typeof error.details.replyId === "string" && error.details.replyId !== replyId)
    return { tone: "info", message: "A new draft for the new address is in this thread. Check it, then approve it." };
  if (error.reason === "not_draft") {
    const now = entries.flatMap((e) => e.type === "reply" && e.reply.id === replyId ? [e.reply.status] : [])[0] ?? error.details.status;
    if (now === "discarded") return { tone: "info", message: "Someone discarded this draft first." };
    const outcome = typeof now === "string" ? OUTCOME[now as ReplyStatus] : undefined;
    if (outcome) return { tone: "info", message: `Someone already approved this draft. ${outcome}` };
  }
  return { tone: "danger", message: error.reason !== null && STALE.has(error.reason) ? `${message} The thread was reloaded.` : message };
}
