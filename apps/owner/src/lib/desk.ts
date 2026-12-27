import {
  canApproveHere, createIntentKeys, noteFailure, settleFailures, type Decision, type Failures, type QueueRow,
} from "@zs/client";
import type { ApprovalView } from "@zs/contracts";
import type { OwnerApi, WaitingApproval } from "./api";

/** OA-9: a card can be approved only when it shows everything, so a field this app does not know rules it out. */
export const mayApprove = ({ approval, whole }: WaitingApproval) => whole && canApproveHere(approval);
export const UPDATE_TEXT = "This card may not show everything that would happen. Update the app or approve it on the web, or reject it here.";

export interface DeskState { failures: Failures; busy: { id: string; decision: Decision } | null }
/** Decisions of one signed-in person. It outlives the screen, so coming back loses neither a failed card nor its key. */
export interface Desk {
  state(): DeskState;
  subscribe(listener: () => void): () => void;
  decide(waiting: WaitingApproval, decision: Decision): Promise<boolean>;
  dismiss(id: string): void;
}
export function createDesk({ api, newId, onDecided, onSettled }: {
  api: Pick<OwnerApi, "approve" | "reject">; newId: () => string;
  onDecided: (a: ApprovalView, decision: Decision) => void; onSettled: () => void;
}): Desk {
  const intents = createIntentKeys(newId), listeners = new Set<() => void>();
  let state: DeskState = { failures: new Map(), busy: null };
  const set = (next: Partial<DeskState>) => { state = { ...state, ...next }; for (const l of [...listeners]) l(); };
  return {
    state: () => state,
    subscribe(listener) { listeners.add(listener); return () => void listeners.delete(listener); },
    async decide(waiting, decision) {
      const { approval } = waiting, intent = { approvalId: approval.id, decision };
      if (state.busy || (decision === "approve" && !mayApprove(waiting))) return false;
      set({ busy: { id: approval.id, decision } });
      try {
        await api[decision](approval.id, { idempotencyKey: intents.keyFor(intent) });
        intents.settle(intent);
        set({ busy: null, failures: settleFailures(state.failures, approval) });
        onDecided(approval, decision);
        return true;
      } catch (error) {
        intents.settle(intent, error);
        set({ busy: null, failures: noteFailure(state.failures, { approval, decision, error }) });
        return false;
      } finally { onSettled(); }
    },
    dismiss(id) { set({ failures: new Map([...state.failures].filter(([key]) => key !== id)) }); },
  };
}
export const isBusy = (s: DeskState, row: QueueRow, decision: Decision) => s.busy?.id === row.approval.id && s.busy.decision === decision;
