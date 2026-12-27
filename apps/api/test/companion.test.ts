// companion.md CP-1, CP-2, CP-8, CP-10, CP-12 over HTTP.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { companionAnswerSchema } from "@zs/contracts";
import { parseServerEnv } from "../src/config.js";
import { appOnDatabase, call, contactAndDeal } from "./helpers.js";
import { BASE_ENV, checkBadEnv } from "./api-test-kit.js";
import { expectErr, useApi } from "./helpers-t09.js";

const api = useApi({ companion: true });
const turn = (body: unknown, o: { token?: string; key?: string } = {}) =>
  call(api.h.app, "POST", "/v1/companion/turns", { token: o.token ?? api.h.a.token, key: o.key ?? randomUUID(), body });
const zone = "UTC";

describe("/v1/companion", () => {
  it("is 404 while off, and says to a member whether it is on", async () => {
    const off = appOnDatabase(api.h.database.db), token = api.h.a.token;
    expect([(await call(off, "GET", "/v1/companion", { token })).body, (await call(api.h.app, "GET", "/v1/companion", { token })).body]).toEqual([{ on: false }, { on: true }]);
    expectErr(await call(off, "POST", "/v1/companion/turns", { token, key: randomUUID(), body: { zone, say: "help" } }), 404, "NotFound");
    for (const [method, path] of [["GET", "/v1/companion"], ["POST", "/v1/companion/turns"]] as const)
      expect((await call(api.h.app, method, path, { ...(method === "POST" ? { key: randomUUID(), body: { zone, say: "help" } } : {}) })).status).toBe(401);
    expect([parseServerEnv(BASE_ENV).companion, parseServerEnv({ ...BASE_ENV, COMPANION: "on" }).companion]).toEqual([false, true]);
    checkBadEnv(parseServerEnv, BASE_ENV, [[{ COMPANION: "yes" }, "COMPANION"]]);
  });
  it("answers 200 for what it will not do, and an HTTP error for a bad body, a missing key and a reused key", async () => {
    const no = await turn({ zone, say: "show Nobody Here" });
    expect([no.status, no.body]).toEqual([200, { intent: "customer", text: "No customer is called “Nobody Here”.", cards: [] }]);
    expectErr(await turn({ zone, say: "" }), 400, "ValidationFailed");
    expectErr(await call(api.h.app, "POST", "/v1/companion/turns", { token: api.h.a.token, body: { zone, say: "help" } }), 400);
    const { contactId } = await contactAndDeal(api.h, api.h.a, "uma@example.com"), key = randomUUID();
    const draft = (body: string) => turn({ zone, intent: { kind: "draft_reply", contactId, body } }, { key });
    const saved = await draft("Ready."); expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(companionAnswerSchema.parse(saved.body).cards[0]).toMatchObject({ kind: "draft", body: "Ready.", waiting: true });
    expectErr(await draft("Other."), 409, "Conflict", { reason: "idempotency_key_reused" });
    // Another company's token finds neither the customer nor the draft.
    expect((await turn({ zone, intent: { kind: "customer", contactId } }, { token: api.h.b.token })).body).toMatchObject({ cards: [] });
  });
  it("leaves no trace of the words in a log or an error (CP-12)", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const out = vi.spyOn(process.stdout, "write"), err = vi.spyOn(process.stderr, "write");
    try {
      const word = "Zanzibarite", key = randomUUID();
      const { contactId } = await contactAndDeal(api.h, api.h.a, "vic@example.com");
      await turn({ zone, intent: { kind: "draft_reply", contactId, body: `${word} one` } }, { key });
      const answers = [await turn({ zone, intent: { kind: "draft_reply", contactId, body: `${word} two` } }, { key }),
        await turn({ zone: word, say: word }), await turn({ zone, say: "help", [word]: 1 }), await turn({ zone, say: `show ${word}\u0000x` }), await turn({ zone, say: `${word}\u0000` }), await turn({ zone, say: `x ${word}` })];
      expect(answers.map((a) => a.status)).toEqual([409, 400, 400, 200, 200, 200]);
      for (const a of answers) expect(JSON.stringify(a.body)).not.toContain(word);
      for (const s of [...spies, out, err]) expect(JSON.stringify(s.mock.calls)).not.toContain(word);
    } finally { for (const s of [...spies, out, err]) s.mockRestore(); }
  });
});
