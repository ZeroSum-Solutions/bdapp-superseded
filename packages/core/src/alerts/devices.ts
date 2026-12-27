// Phones that asked for alerts (approvals.md A-18, A-21).
import * as C from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { z } from "zod";
import { createPublicKey } from "node:crypto";
import type { ActionHandler } from "../actions/dispatch.js";
import { asObj, qAll, qFirst, qHit } from "../common.js";
import { iso, lockKey, parseOrFail } from "../crm/rows.js";
import { derivedId } from "../edge/ids.js";
import { sha256Hex } from "../images/port.js";
import { requireMember } from "../members/access.js";

export const ALERT_PERMISSIONS: Readonly<Record<string, C.Permission>> = Object.freeze({
  [C.ALERT_DEVICE_ADD_ACTION]: "approve", [C.ALERT_DEVICE_REMOVE_ACTION]: "approve",
});
/** Either may be absent: each kind of device has its own switch. */
export interface AlertsConfig { readonly publicKey?: string; readonly app?: boolean }
const digest = (text: string) => sha256Hex(Buffer.from(text, "utf8"));
/** The command stays in the action log for good, so it names a subscription only by these. */
export type AlertRegistration = C.AlertSubscription | C.AppAlertDevice;
const parts = (s: AlertRegistration): readonly [endpoint: string, p256dh: string | null, auth: string | null] =>
  "token" in s ? [s.token, null, null] : [s.endpoint, s.keys.p256dh, s.keys.auth];
export const addAlertDevicePayload = (tenantId: string, s: AlertRegistration) => ({
  deviceId: derivedId(tenantId, digest(parts(s)[0]), "alert-device"),
  subscriptionSha256: digest(JSON.stringify(parts(s))),
});
/** One form or the other, so that a wrong body is told what is wrong with it. */
export const alertRegistrationSchema = (body: unknown): z.ZodType<AlertRegistration> =>
  asObj(body)?.token === undefined ? C.alertSubscriptionSchema : C.appAlertDeviceSchema;
/** Node checks that the point is on the curve. */
export const isCurvePoint = (key: string): boolean => {
  const raw = Buffer.from(key, "base64url"), part = (from: number) => raw.subarray(from, from + 32).toString("base64url");
  try { createPublicKey({ key: { kty: "EC", crv: "P-256", x: part(1), y: part(33) }, format: "jwk" }); return true; } catch { return false; }
};
interface DeviceRow { id: string; endpoint: string; enabled_at: Date }
const view = (r: DeviceRow): C.AlertDevice => ({ id: r.id, fingerprint: digest(r.endpoint), enabledAt: iso(r.enabled_at) });
const resolveTarget: ActionHandler["resolveTarget"] = async (_tx, t) => {
  if (t.type !== "alert_device") throw new C.ValidationFailed("Alert device actions require an alert_device target");
  return t;
};

export const alertHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [C.ALERT_DEVICE_ADD_ACTION]: {
    resolveTarget,
    async handle({ tx, command, binding: { tenantId: t, actorId }, now, config }) {
      const { memberId } = await requireMember(tx, t, actorId, "approve");
      const { payload: p } = parseOrFail(C.addAlertDeviceCommandSchema, command);
      // The subscription travels beside the command. The digest binds the two.
      const s = parseOrFail(alertRegistrationSchema(config.alertSubscription), config.alertSubscription), own = addAlertDevicePayload(t, s);
      if (own.deviceId !== p.deviceId || own.subscriptionSha256 !== p.subscriptionSha256)
        throw new C.ValidationFailed("The subscription is not the one the command names");
      const [endpoint, p256dh, auth] = parts(s);
      if (p256dh !== null && !isCurvePoint(p256dh)) throw new C.ValidationFailed("The subscription's key is not valid");
      // A takeover changes two members' lists. Serialize registration and trimming across the company.
      await lockKey(tx, `alert-devices:${t}`);
      // Without `last_message_at`, a message still on its way to the registration before this one settles nothing here.
      const row = (await qFirst<DeviceRow>(tx, `INSERT INTO alert_devices AS d (tenant_id,id,member_id,endpoint,p256dh,auth,enabled_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (tenant_id,id) DO UPDATE SET member_id=EXCLUDED.member_id,p256dh=EXCLUDED.p256dh,
          auth=EXCLUDED.auth,ticket=NULL,ticket_at=NULL,receipt_due_at=NULL,
          last_message_at=CASE WHEN d.member_id=EXCLUDED.member_id AND d.kind='web' THEN d.last_message_at END,enabled_at=CASE WHEN d.member_id=EXCLUDED.member_id THEN d.enabled_at ELSE EXCLUDED.enabled_at END
        RETURNING id,endpoint,enabled_at`, [t, p.deviceId, memberId, endpoint, p256dh, auth, now]))!;
      // `member_id` again: a phone that another member takes over at this moment is theirs, and stays.
      await tx.query(`DELETE FROM alert_devices WHERE tenant_id=$1 AND member_id=$2 AND id IN (SELECT id FROM alert_devices
        WHERE tenant_id=$1 AND member_id=$2 ORDER BY id=$3 DESC,enabled_at DESC,id OFFSET ${C.ALERT_DEVICES_MAX})`, [t, memberId, p.deviceId]);
      return { result: view(row) };
    },
  },
  [C.ALERT_DEVICE_REMOVE_ACTION]: {
    resolveTarget,
    async handle({ tx, command, binding: { tenantId: t, actorId } }) {
      const { memberId } = await requireMember(tx, t, actorId, "approve");
      const { payload: p } = parseOrFail(C.removeAlertDeviceCommandSchema, command);
      const removed = await qHit(tx, "DELETE FROM alert_devices WHERE tenant_id=$1 AND id=$2 AND member_id=$3", [t, p.deviceId, memberId]);
      return { result: { id: p.deviceId, removed } };
    },
  },
});

export const alertDevices = async (tx: Transaction, tId: string, memberId: string, kind: "web" | "app"): Promise<C.AlertDevice[]> =>
  (await qAll<DeviceRow>(tx, `SELECT id,endpoint,enabled_at FROM alert_devices WHERE tenant_id=$1 AND member_id=$2 AND kind=$3
    ORDER BY enabled_at DESC,id LIMIT ${C.ALERT_DEVICES_MAX}`, [tId, memberId, kind])).map(view);
