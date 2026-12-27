import { ApiError } from "@zs/client";
import type { AppAlertStatus } from "@zs/contracts";
import { describe, expect, it, vi } from "vitest";
import { arrivedFirst, createAlerts, createTaps, type PushPort } from "../src/lib/alerts";
import { createApi } from "../src/lib/api";
import type { Fetch } from "../src/lib/request";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const TOKEN = "ExponentPushToken[abcdefghijklmnopqrstuv]", at = "2026-12-27T10:00:00.000Z";
const device = (n: number) => ({ id: id(n), fingerprint: "a".repeat(64), enabledAt: at });
const status = (...ids: number[]): AppAlertStatus => ({ offered: true, devices: ids.map(device) });

function setup(kept: string | null = null, over: Partial<PushPort> = {}) {
  let held = kept;
  const steps: string[] = [], step = <T,>(name: string, value: T) => vi.fn(async () => { steps.push(name); return value; });
  const push = { permission: vi.fn(async () => "granted" as const), ask: step("ask", true), token: step("token", TOKEN), unregister: step("unregister", undefined), ...over };
  const record = { read: vi.fn(async () => held), write: vi.fn(async (v: string) => { held = v; }), clear: vi.fn(async () => { held = null; }) };
  const api = { alerts: vi.fn(async () => status()), addAlertDevice: step("add", device(1)), removeAlertDevice: step("remove", undefined) };
  return { alerts: createAlerts({ push, record, newId: () => "key" }), push, record, api, steps, held: () => held };
}
const refused = (kind: ConstructorParameters<typeof ApiError>[0]) => vi.fn(() => Promise.reject(new ApiError(kind, kind)));

describe("A-21: what this phone does", () => {
  it("knows itself by the device it recorded, and never asks for a token or permission to find out", async () => {
    const t = setup(id(1));
    expect(await t.alerts.here(status(2, 1))).toEqual({ offered: true, state: "on" });
    expect(await t.alerts.here(status(2))).toEqual({ offered: true, state: "other" });
    expect(await t.alerts.here(null)).toEqual({ offered: false, state: "other" });
    expect(await setup().alerts.here(status(1))).toEqual({ offered: true, state: "off" });
    expect(t.steps).toEqual([]);
  });
  it("is not on when the phone's settings block it, or a new install was never asked", async () => {
    expect((await setup(id(1), { permission: async () => "blocked" }).alerts.here(status(1))).state).toBe("blocked");
    expect((await setup(id(1), { permission: async () => "unasked" }).alerts.here(status(1))).state).toBe("off");
  });
});

describe("A-21: turning alerts on", () => {
  it("asks first, then takes a token, then saves it, then records the device", async () => {
    const t = setup();
    expect(await t.alerts.turnOn(t.api)).toBe(true);
    expect(t.steps).toEqual(["ask", "token", "add"]);
    expect(t.api.addAlertDevice).toHaveBeenCalledExactlyOnceWith(TOKEN, { idempotencyKey: "key" });
    expect(t.held()).toBe(id(1));
  });
  it("takes no token after a no", async () => {
    const t = setup(null, { ask: async () => false });
    expect(await t.alerts.turnOn(t.api)).toBe(false);
    expect(t.steps).toEqual([]);
  });
  it("leaves nothing behind on the phone when the server or the store fails", async () => {
    const t = setup(id(9));
    t.api.addAlertDevice = refused("network") as never;
    await expect(t.alerts.turnOn(t.api)).rejects.toThrow("network");
    expect(t.steps).toEqual(["ask", "token", "unregister"]);
    expect(t.held()).toBeNull();
    const s = setup();
    s.record.write.mockRejectedValueOnce(new Error("locked"));
    await expect(s.alerts.turnOn(s.api)).rejects.toThrow("locked");
    expect(s.steps).toEqual(["ask", "token", "add", "remove", "unregister"]);
    expect(s.api.removeAlertDevice).toHaveBeenCalledWith(id(1), expect.anything());
  });
});

describe("A-21: turning alerts off, and signing out", () => {
  it("removes the device at the server first, then stops the phone", async () => {
    const t = setup(id(1));
    await t.alerts.turnOff(t.api);
    expect(t.api.removeAlertDevice).toHaveBeenCalledExactlyOnceWith(id(1), { idempotencyKey: "key" });
    expect(t.steps).toEqual(["remove", "unregister"]);
    expect(t.held()).toBeNull();
  });
  it("does nothing on a phone where nobody turned them on", async () => {
    const t = setup();
    await t.alerts.turnOff(t.api);
    expect(t.steps).toEqual([]);
  });
  it("fails as a whole when the server cannot be reached, so a sign-out stops there", async () => {
    const t = setup(id(1));
    t.api.removeAlertDevice = refused("network") as never;
    await expect(t.alerts.turnOff(t.api)).rejects.toThrow("network");
    expect(t.steps).toEqual([]);
    expect(t.held()).toBe(id(1));
  });
  it("still stops the phone for somebody who may no longer remove the device", async () => {
    for (const kind of ["forbidden", "unauthorized"] as const) {
      const t = setup(id(1));
      t.api.removeAlertDevice = refused(kind) as never;
      await t.alerts.turnOff(t.api);
      expect(t.steps).toEqual(["unregister"]);
      expect(t.held()).toBeNull();
    }
  });
  it("keeps the record when the phone did not stop, so it can be tried again", async () => {
    const t = setup(id(1), { unregister: () => Promise.reject(new Error("no")) });
    await expect(t.alerts.turnOff(t.api)).rejects.toThrow("no");
    expect(t.held()).toBe(id(1));
  });
  it("waits for a turn-on that is under way, and removes what it added", async () => {
    let answer!: (token: string) => void;
    const t = setup(null, { token: () => new Promise((done) => { answer = done; }) });
    const on = t.alerts.turnOn(t.api), off = t.alerts.turnOff(t.api);
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    answer(TOKEN);
    await Promise.all([on, off]);
    expect(t.steps).toEqual(["ask", "add", "remove", "unregister"]);
    expect(t.held()).toBeNull();
  });
});

describe("OA-13: a tapped alert", () => {
  it("leads to its approval, or to the list when it is about several", () => {
    const taps = createTaps(), seen = vi.fn();
    taps.subscribe(seen);
    taps.take("a", { count: 1, approvalId: id(1) });
    expect(taps.state()).toEqual({ approvalId: id(1) });
    taps.take("b", { count: 3, approvalId: null });
    expect(taps.state()).toEqual({ approvalId: null });
    expect(seen).toHaveBeenCalledTimes(2);
  });
  it("is taken once, however often the phone reports it", () => {
    const taps = createTaps();
    taps.take("a", { count: 1, approvalId: id(1) });
    taps.clear();
    taps.take("a", { count: 1, approvalId: id(1) });
    expect(taps.state()).toBeNull();
  });
  it("leads nowhere in any other form", () => {
    const taps = createTaps();
    for (const data of [undefined, null, "x", {}, { count: 1, approvalId: null }, { count: 2, approvalId: id(1) },
      { count: 1, approvalId: "../account" }, { count: 1, approvalId: id(1), url: "https://evil.example" }]) taps.take(JSON.stringify(data) ?? "none", data);
    expect(taps.state()).toBeNull();
  });
  it("is not forgotten because of an older one", () => {
    const taps = createTaps();
    taps.take("a", { count: 1, approvalId: id(1) });
    const old = taps.state()!;
    taps.take("b", { count: 1, approvalId: id(2) });
    taps.clear(old);
    expect(taps.state()).toEqual({ approvalId: id(2) });
  });
  it("puts its approval first and keeps the order of the rest", () => {
    const rows = [1, 2, 3].map((n) => ({ approval: { id: id(n) } }));
    expect(arrivedFirst(rows, id(3)).map((r) => r.approval.id)).toEqual([id(3), id(1), id(2)]);
    expect(arrivedFirst(rows, null)).toEqual(rows);
    expect(arrivedFirst(rows, id(8))).toEqual(rows);
  });
});

it("A-21: the calls to the server", async () => {
  const answers = [status(1), { actionId: id(7), result: device(1), replayed: false }, { actionId: id(8), result: { id: id(1), removed: true }, replayed: false }];
  const fetch = vi.fn<Fetch>(async () => new Response(JSON.stringify(answers.shift()), { status: 200 }));
  const api = createApi({ baseUrl: "https://api.test", fetch, session: { accessToken: async () => "token" } });
  expect(await api.alerts()).toEqual(status(1));
  expect(await api.addAlertDevice(TOKEN, { idempotencyKey: "k1" })).toEqual(device(1));
  await api.removeAlertDevice(id(1), { idempotencyKey: "k2" });
  expect(fetch.mock.calls.map(([url, init]) => [init?.method, url, init?.body, new Headers(init?.headers).get("Idempotency-Key")])).toEqual([
    ["GET", "https://api.test/v1/alerts/app", undefined, null],
    ["POST", "https://api.test/v1/alerts/devices", JSON.stringify({ token: TOKEN }), "k1"],
    ["DELETE", `https://api.test/v1/alerts/devices/${id(1)}`, undefined, "k2"],
  ]);
});
