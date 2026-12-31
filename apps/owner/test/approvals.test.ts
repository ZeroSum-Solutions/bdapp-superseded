import type { ApprovalView } from "@zs/contracts";
import { ApiError } from "@zs/client";
import { describe, expect, it, vi } from "vitest";
import { createApi, type WaitingApproval } from "../src/lib/api";
import { createDesk, mayApprove } from "../src/lib/desk";
import type { Fetch } from "../src/lib/request";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const at = "2026-12-27T10:00:00.000Z";
const approval = (over: Partial<ApprovalView> = {}): ApprovalView => ({
  id: id(1), tenantId: id(2), actionType: "inbox.reply.send", target: { tenantId: id(2), type: "reply", id: id(3) }, payload: {}, summary: "Reply to Maya",
  status: "pending", standing: "pending", requestedBy: id(4), requestedAt: at, expiresAt: "2027-01-03T10:00:00.000Z",
  decidedBy: null, decidedAt: null, decisionNote: null, revokedBy: null, revokedAt: null, revokeNote: null, executedActionId: null,
  send: { contactId: id(5), channel: "email", destination: "maya@example.com", subject: "Hello", body: "See you Friday." },
  contact: { id: id(5), displayName: "Maya" }, requester: { kind: "person", memberId: id(4), role: "staff", email: "sam@example.com" }, ...over,
});
const waiting = (over: Partial<ApprovalView> = {}, whole = true): WaitingApproval => ({ approval: approval(over), whole });

function reading(...answers: { status: number; body: unknown }[]) {
  const fetch = vi.fn<Fetch>(async () => {
    const { status, body } = answers.length > 1 ? answers.shift()! : answers[0]!;
    return new Response(JSON.stringify(body), { status });
  });
  const accessToken = vi.fn(async (not?: string) => (not ? "new" : "old"));
  return { fetch, accessToken, api: createApi({ baseUrl: "https://api.test", fetch, session: { accessToken } }) };
}
const page = (item: unknown) => ({ status: 200, body: { items: [item], limit: 20, offset: 0, nextOffset: null, nextCursor: null } });

describe("OA-9: what may be approved here", () => {
  it("only a card that shows everything", () => {
    expect(mayApprove(waiting())).toBe(true);
    expect(mayApprove(waiting({ actionType: "catalog.intake.apply", send: null }))).toBe(false);
    expect(mayApprove(waiting({}, false))).toBe(false);
  });
  it("a field that this app does not know rules approval out, and the card still shows", async () => {
    const a = approval(), read = async (item: unknown) => (await reading(page(item)).api.approvals(null)).items[0]!;
    expect(mayApprove(await read(a))).toBe(true);
    const newer = await read({ ...a, send: { ...a.send, attachments: ["price-list.pdf"] } });
    expect([newer.approval, mayApprove(newer)]).toEqual([a, false]);
  });
  it("refuses to send an approval for such a card, whatever the screen does", async () => {
    const api = { approve: vi.fn(async () => undefined), reject: vi.fn(async () => undefined) };
    const desk = createDesk({ api, newId: () => "key", onDecided: () => undefined, onSettled: () => undefined });
    expect(await desk.decide(waiting({}, false), "approve")).toBe(false);
    expect(await desk.decide(waiting({}, false), "reject")).toBe(true);
    expect([api.approve.mock.calls.length, api.reject.mock.calls.length]).toEqual([0, 1]);
  });
});

describe("OA-9: one key until the server has answered for good", () => {
  function desk(...answers: (Error | null)[]) {
    let n = 0;
    const keys: string[] = [], onDecided = vi.fn();
    const approve = async (_id: string, o: { idempotencyKey: string }) => { keys.push(o.idempotencyKey); const e = answers.shift(); if (e) throw e; };
    return { keys, onDecided, desk: createDesk({ api: { approve, reject: approve }, newId: () => `key-${++n}`, onDecided, onSettled: () => undefined }) };
  }
  it("a lost answer is asked for again with the same key", async () => {
    const t = desk(new ApiError("network", "offline"), new ApiError("server", "down", 503), null);
    expect(await t.desk.decide(waiting(), "approve")).toBe(false);
    expect(t.desk.state().failures.get(id(1))?.decision).toBe("approve");
    await t.desk.decide(waiting(), "approve");
    expect(await t.desk.decide(waiting(), "approve")).toBe(true);
    expect(t.keys).toEqual(["key-1", "key-1", "key-1"]);
    expect(t.desk.state().failures.size).toBe(0);
    expect(t.onDecided).toHaveBeenCalledTimes(1);
  });
  it("a refusal ends the key, and another decision has its own", async () => {
    const t = desk(new ApiError("forbidden", "no", 403), new ApiError("network", "offline"), null);
    await t.desk.decide(waiting(), "approve");
    await t.desk.decide(waiting(), "approve");
    await t.desk.decide(waiting(), "reject");
    expect(t.keys).toEqual(["key-1", "key-2", "key-3"]);
  });
  it("takes one decision at a time", async () => {
    const t = desk(null, null);
    const first = t.desk.decide(waiting(), "approve");
    expect(await t.desk.decide(waiting({ id: id(9) }), "approve")).toBe(false);
    expect([await first, t.keys]).toEqual([true, ["key-1"]]);
  });
});

describe("the API client", () => {
  it("asks again once with a new token after a 401, with the same key", async () => {
    const t = reading({ status: 401, body: null }, { status: 200, body: {} });
    await t.api.approve(id(1), { idempotencyKey: "k" });
    const sent = t.fetch.mock.calls.map(([, init]) => init.headers as Record<string, string>);
    expect(sent.map((h) => [h.Authorization, h["Idempotency-Key"]])).toEqual([["Bearer old", "k"], ["Bearer new", "k"]]);
  });
  it("gives up after the second 401", async () => {
    const t = reading({ status: 401, body: null });
    await expect(t.api.approvalCount()).rejects.toMatchObject({ kind: "unauthorized" });
    expect(t.fetch).toHaveBeenCalledTimes(2);
  });
  it("refuses an answer that lacks what the app needs", async () => {
    await expect(reading({ status: 200, body: { items: [] } }).api.approvals(null)).rejects.toMatchObject({ kind: "invalid_response" });
  });
});
