// Who agreed to the companion's model, and what they report (companion.md CP-16).
import {
  COMPANION_AGREE_ACTION, COMPANION_REPORT_ACTION, COMPANION_REVOKE_ACTION, COMPANION_TARGET, Conflict, TenantDenied,
  agentKindConfigSchemas, agreeCompanionCommandSchema, reportCompanionCommandSchema, revokeCompanionCommandSchema,
  type AgreeCompanionRequest, type CompanionModelStatus, type Target,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { loadControls, readGlobalKilled } from "../agents/controls.js";
import { resolveSettings } from "../agents/shared.js";
import { qHit } from "../common.js";
import { parseOrFail } from "../crm/rows.js";
import { requireMember } from "../members/access.js";

export const COMPANION_KIND = "companion" as const;
/** CP-16: bound to the tenant, the member, the provider and the version of the wording. `lock`: one that is being taken back
 *  or goes with its member is waited for, and then does not count. */
export const hasAgreed = (tx: Transaction, tid: string, memberId: string, terms: AgreeCompanionRequest, lock = false) => qHit(tx,
  `SELECT 1 FROM companion_agreements WHERE tenant_id=$1 AND member_id=$2 AND provider=$3 AND wording_version=$4${lock ? " FOR SHARE" : ""}`,
  [tid, memberId, terms.provider, terms.wordingVersion]);
export async function companionModelState(tx: Transaction, tid: string, lock: boolean): Promise<CompanionModelStatus["state"]> {
  const global = await readGlobalKilled(tx, lock), c = await loadControls(tx, tid, lock, COMPANION_KIND);
  return global || c.killed || c.stopped ? "stopped" : c.settings.enabled ? "on" : "off";
}

const resolveTarget = (tx: Transaction, target: Target) => resolveSettings(tx, target, COMPANION_TARGET);
export const companionHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [COMPANION_AGREE_ACTION]: {
    resolveTarget,
    async handle({ tx, command, binding, now }) {
      const { payload } = parseOrFail(agreeCompanionCommandSchema, command), tid = binding.tenantId;
      const { memberId, role } = await requireMember(tx, tid, binding.actorId, "inbox.drafts");
      await tx.query(`INSERT INTO agent_settings (tenant_id, agent_kind, config, updated_at) VALUES ($1,$2,$3,$4)
        ON CONFLICT (tenant_id, agent_kind) DO NOTHING`,
      [tid, COMPANION_KIND, JSON.stringify(agentKindConfigSchemas.companion.parse({})), now]);
      const c = await loadControls(tx, tid, true, COMPANION_KIND);
      if (c.killed || c.stopped) throw new Conflict("The companion's model is stopped; an owner has to resume it first", { reason: "tenant_killed" });
      if (!c.settings.enabled) {
        if (role !== "owner") throw new Conflict("An owner has to agree first", { reason: "disabled" });
        await tx.query(`UPDATE agent_settings SET enabled=true, updated_by=$3, updated_at=$4, revision=revision+1
          WHERE tenant_id=$1 AND agent_kind=$2`, [tid, COMPANION_KIND, binding.actorId, now]);
      }
      await tx.query(`INSERT INTO companion_agreements (tenant_id, member_id, provider, wording_version, agreed_at) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (tenant_id, member_id) DO UPDATE SET provider=excluded.provider, wording_version=excluded.wording_version,
          agreed_at=excluded.agreed_at`, [tid, memberId, payload.provider, payload.wordingVersion, now]);
      return { result: { agreed: true } };
    },
  },
  [COMPANION_REVOKE_ACTION]: {
    resolveTarget,
    async handle({ tx, command, binding }) {
      parseOrFail(revokeCompanionCommandSchema, command);
      const { memberId } = await requireMember(tx, binding.tenantId, binding.actorId, "inbox.drafts");
      await tx.query("DELETE FROM companion_agreements WHERE tenant_id=$1 AND member_id=$2", [binding.tenantId, memberId]);
      return { result: { agreed: false } };
    },
  },
  [COMPANION_REPORT_ACTION]: {
    resolveTarget,
    async handle({ tx, command, binding }) {
      const { payload } = parseOrFail(reportCompanionCommandSchema, command), tid = binding.tenantId;
      await requireMember(tx, tid, binding.actorId, "inbox.drafts");
      if (!(await qHit(tx, "SELECT 1 FROM agent_model_calls WHERE tenant_id=$1 AND agent_kind=$2 AND subject_id=$3 AND outcome='ok'",
        [tid, COMPANION_KIND, payload.reportId]))) throw new TenantDenied();
      return { result: { reported: true } };
    },
  },
});
