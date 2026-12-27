import { isApiError } from "@zs/client";
import { alertMessageSchema, type AppAlertStatus } from "@zs/contracts";
import type { OwnerApi } from "./api";
import type { SecretStore } from "./session";

/** What the phone itself does (approvals.md A-21). `ask` shows the phone's question; `permission` never does. */
export interface PushPort {
  permission(): Promise<"granted" | "blocked" | "unasked">;
  ask(): Promise<boolean>;
  token(): Promise<string>;
  unregister(): Promise<void>;
}
/** `other`: this phone still takes alerts, but not for this member: somebody whose session ended turned them on here.
 *  `blocked`: the phone's settings refuse alerts from this app. */
export type PhoneAlerts = "on" | "off" | "other" | "blocked";
export interface AlertsHere { offered: boolean; state: PhoneAlerts }
type AlertsApi = Pick<OwnerApi, "alerts" | "addAlertDevice" | "removeAlertDevice">;
export interface Alerts {
  /** `status` null: this member approves nothing, so the server has no list for them. */
  here(status: AppAlertStatus | null): Promise<AlertsHere>;
  /** False: the owner, or the phone's settings, said no. */
  turnOn(api: AlertsApi): Promise<boolean>;
  turnOff(api: AlertsApi): Promise<void>;
}

/** `record` keeps the ID of the device that somebody turned on here. The phone's own token is asked for only in `turnOn`. */
export function createAlerts({ push, record, newId }: { push: PushPort; record: SecretStore; newId: () => string }): Alerts {
  // One change at a time: a sign-out in the middle of a turn-on has to remove what that adds.
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T,>(work: () => Promise<T>): Promise<T> => { const mine = last.then(work, work); last = mine.catch(() => undefined); return mine; };
  /** The phone first. Without the record this app would no longer know that it has something to stop. */
  const stop = async () => { await push.unregister(); await record.clear(); };
  return {
    async here(status) {
      const [permission, id] = await Promise.all([push.permission(), record.read()]), offered = status?.offered ?? false;
      if (permission !== "granted") return { offered, state: permission === "blocked" ? "blocked" : "off" };
      return { offered, state: id === null ? "off" : status?.devices.some((d) => d.id === id) ? "on" : "other" };
    },
    turnOn: (api) => inTurn(async () => {
      if (!await push.ask()) return false;
      let added: string | null = null;
      try {
        added = (await api.addAlertDevice(await push.token(), { idempotencyKey: newId() })).id;
        await record.write(added);
      } catch (error) {
        // Maybe saved, but nobody here knows it: the phone must not go on taking alerts that no screen can turn off.
        if (added !== null) await api.removeAlertDevice(added, { idempotencyKey: newId() }).catch(() => undefined);
        await stop().catch(() => undefined);
        throw error;
      }
      return true;
    }),
    turnOff: (api) => inTurn(async () => {
      const id = await record.read();
      if (id === null) return;
      try { await api.removeAlertDevice(id, { idempotencyKey: newId() }); } catch (error) {
        // Who lost the permission or the session cannot remove it any more, but the phone can still stop.
        if (!isApiError(error, "forbidden") && !isApiError(error, "unauthorized")) throw error;
      }
      await stop();
    }),
  };
}

/** Where a tapped alert leads: one approval, or the whole list. A new tap is a new object. */
export interface Arrival { approvalId: string | null }
export interface Taps {
  state(): Arrival | null;
  subscribe(listener: () => void): () => void;
  /** `key` names the alert. The phone can report one tap twice: as it happens, and again when the app asks for the last one. */
  take(key: string, data: unknown): void;
  /** `arrival`: only if it is still that one. */
  clear(arrival?: Arrival): void;
}
/** It outlives the signed-in screens, so an alert that is tapped while signed out still leads somewhere after the sign-in. */
export function createTaps(): Taps {
  let state: Arrival | null = null;
  const taken = new Set<string>(), listeners = new Set<() => void>();
  const set = (next: Arrival | null) => { state = next; for (const l of [...listeners]) l(); };
  return {
    state: () => state,
    subscribe(listener) { listeners.add(listener); return () => void listeners.delete(listener); },
    take(key, data) {
      const message = alertMessageSchema.safeParse(data);
      if (!message.success || taken.has(key)) return;
      taken.add(key);
      set({ approvalId: message.data.approvalId });
    },
    clear(arrival) { if (state && (!arrival || arrival === state)) set(null); },
  };
}
/** The approval that an alert named goes first; the rest keep their order. */
export const arrivedFirst = <T extends { approval: { id: string } }>(rows: readonly T[], id: string | null): T[] =>
  [...rows.filter((r) => r.approval.id === id), ...rows.filter((r) => r.approval.id !== id)];
