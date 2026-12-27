// inbox.reply.undo (inbox-home.md I-7, companion.md CP-6): the member who drafted a reply takes it back, and its open proposal with it.
import * as C from "@zs/contracts";
import { qAll, qFirst } from "../common.js";
import { actionHandler, ownedTarget } from "../crm/rows.js";
import { openSendApproval, SEND_REPLY_ACTION } from "../inbox/replies.js";
import { findMembership } from "../members/access.js";
import { loadReply } from "../reads/inbox.js";

export const undoReplyHandler = actionHandler(
  ownedTarget("inbox_replies", "inbox_reply", `${C.UNDO_REPLY_ACTION} requires an inbox_reply target`), C.undoReplyCommandSchema,
  async ({ tx, binding: { tenantId: t, actorId }, clock, payload: { replyId } }) => {
    // The approvals before the reply, in the order a send locks them: an approved send either ran before this or finds no draft.
    const asked = await qAll<{ id: string }>(tx, `SELECT id FROM approvals WHERE tenant_id=$1 AND action_type=$2
      AND target_type='inbox_reply' AND target_id=$3 ORDER BY id FOR UPDATE`, [t, SEND_REPLY_ACTION, replyId]);
    const reply = (await qFirst<{ status: C.ReplyStatus; drafted_by: string }>(tx,
      "SELECT status, drafted_by FROM inbox_replies WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [t, replyId]))!;
    if (reply.drafted_by !== actorId) throw new C.Conflict("Another member drafted this reply", { reason: "not_drafter" });
    if (reply.status !== "draft") throw new C.Conflict("The reply is no longer a draft", { reason: "not_draft", status: reply.status });
    const now = clock(); // After the locks, so what expired while it waited counts as expired.
    const open = await openSendApproval(tx, t, replyId, now);
    if (open) {
      if (!asked.some((a) => a.id === open.id))
        throw new C.Conflict("The reply was proposed again just now", { reason: "proposal_changed" });
      if (open.status === "approved") throw new C.Conflict("The send was approved", { reason: "send_approved" });
      const role = (await findMembership(tx, t, actorId))?.role;
      if (open.requestedBy !== actorId && !(role && C.roleCan(role, "approve")))
        throw new C.Conflict("Another member asked to send this reply", { reason: "asked_by_other" });
      await tx.query(`UPDATE approvals SET status='revoked',revoked_by=$3,revoked_at=$4,revoke_note='draft_undone'
        WHERE tenant_id=$1 AND id=$2`, [t, open.id, actorId, now]);
    }
    await tx.query("UPDATE inbox_replies SET status='discarded', discarded_by=$3, discarded_at=$4 WHERE tenant_id=$1 AND id=$2",
      [t, replyId, actorId, now]);
    return { result: (await loadReply(tx, t, replyId))! };
  });
