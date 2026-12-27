// What an agent's own principal may do (agents.md G-1, G-14). Apart from the sessions, because a member's session needs it too (CP-17).
import { TenantDenied, type AgentKind } from "@zs/contracts";
import { asObj } from "../common.js";
import type { Authorize } from "../edge/session.js";
import { AGENT_COMMON_ACTIONS, AGENT_KIND_ACTIONS } from "./handlers.js";
import { agentActorId } from "./principals.js";

/** G-1, G-14: principal runs only its kind's actions plus common actions scoped to its own kind. */
export const agentAuthorizeFor = (kind: AgentKind): Authorize => async (_tx, b) => {
  const common = AGENT_COMMON_ACTIONS.includes(b.actionType);
  if (b.actorId !== agentActorId(b.tenantId, kind) || (!common && !AGENT_KIND_ACTIONS[kind].includes(b.actionType))
    || (common && asObj(b.payload)?.agentKind !== kind)) throw new TenantDenied();
};
