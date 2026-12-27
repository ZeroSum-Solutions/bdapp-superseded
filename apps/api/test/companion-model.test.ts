// companion.md CP-12, CP-16, CP-17 over HTTP, and the environment that turns the model on.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { COMPANION_WORDING_VERSION, companionAnswerSchema, companionStatusSchema } from "@zs/contracts";
import { DEEPSEEK_DEFAULT_MODEL, FAKE_MODEL_ID, FAKE_MODEL_PRICES, createFakeCompanionModel } from "@zs/core";
import { parseServerEnv } from "../src/config.js";
import { BASE_ENV, checkBadEnv } from "./api-test-kit.js";
import { appOnDatabase, call } from "./helpers.js";
import { expectErr, useApi } from "./helpers-t09.js";

const model = { provider: "fake", model: createFakeCompanionModel(), prices: FAKE_MODEL_PRICES };
const api = useApi({ companion: true, companionModel: model });
const terms = { provider: "fake", wordingVersion: COMPANION_WORDING_VERSION };
const send = (method: string, path: string, body?: unknown, o: { token?: string; app?: typeof api.h.app } = {}) =>
  call(o.app ?? api.h.app, method, `/v1/companion${path}`, { token: o.token ?? api.h.a.token, key: randomUUID(), ...(body === undefined ? {} : { body }) });
const turn = (say: string) => send("POST", "/turns", { zone: "UTC", say });

describe("/v1/companion with a model", () => {
  it("asks only after Agree, takes a report, and stops asking after it is taken back", async () => {
    const status = async () => companionStatusSchema.parse((await call(api.h.app, "GET", "/v1/companion", { token: api.h.a.token })).body).model;
    expect(await status()).toEqual({ ...terms, agreed: false, state: "off" });
    expect((await turn("is anyone waiting on an answer")).body).toMatchObject({ intent: null });
    expectErr(await send("POST", "/agreement", { ...terms, provider: "cerebras" }), 409, "Conflict", { reason: "disclosure_changed" });
    expectErr(await send("POST", "/agreement", { ...terms, agreed: true }), 400, "ValidationFailed");
    expect((await send("POST", "/agreement", terms)).status).toBe(200);
    expect(await status()).toEqual({ ...terms, agreed: true, state: "on" });
    const { intent, reportId } = companionAnswerSchema.parse((await turn("is anyone waiting on an answer")).body);
    expect(intent).toBe("inbox");
    expect((await send("POST", "/reports", { reportId, reason: "wrong_meaning" })).status).toBe(200);
    expect((await send("POST", "/reports", { reportId, reason: "wrong_meaning" }, { token: api.h.b.token })).status).toBe(403);
    // Without the switch: no status, no way in, and still a way back.
    const off = appOnDatabase(api.h.database.db, { companion: true });
    expect((await call(off, "GET", "/v1/companion", { token: api.h.a.token })).body).toEqual({ on: true });
    expectErr(await send("POST", "/agreement", terms, { app: off }), 404, "NotFound");
    expect((await send("DELETE", "/agreement", undefined, { app: off })).status).toBe(200);
    expect((await turn("is anyone waiting on an answer")).body).toMatchObject({ intent: null });
    for (const [method, path] of [["POST", "/agreement"], ["DELETE", "/agreement"], ["POST", "/reports"]] as const)
      expect((await call(api.h.app, method, `/v1/companion${path}`, { key: randomUUID(), ...(method === "POST" ? { body: terms } : {}) })).status).toBe(401);
  });
  it("leaves no trace of the words in a log, an error or the database (CP-12)", async () => {
    await send("POST", "/agreement", terms);
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const out = vi.spyOn(process.stdout, "write"), err = vi.spyOn(process.stderr, "write"), word = "Zanzibarite";
    try {
      const throwing = { ...model, model: createFakeCompanionModel((q) => { throw new Error(q.sentence); }) };
      const app = appOnDatabase(api.h.database.db, { companion: true, companionModel: throwing });
      const failed = await send("POST", "/turns", { zone: "UTC", say: `sing ${word}` }, { app });
      expect([failed.status, companionAnswerSchema.parse(failed.body).intent]).toEqual([200, null]);
      expect(JSON.stringify([failed.body, (await turn(`sing ${word}`)).body])).not.toContain(word);
      for (const s of [...spies, out, err]) expect(JSON.stringify(s.mock.calls)).not.toContain(word);
    } finally { for (const s of [...spies, out, err]) s.mockRestore(); }
    for (const table of ["agent_model_calls", "actions", "outbox"]) {
      const rows = await api.h.database.pool.query(`SELECT count(*)::int AS n FROM ${table} t WHERE t::text LIKE $1`, [`%${word}%`]);
      expect(rows.rows[0], table).toEqual({ n: 0 });
    }
  });
});

describe("COMPANION_MODEL (CP-17)", () => {
  const on = { ...BASE_ENV, COMPANION: "on", COMPANION_MODEL: "on", AGENT_MODEL_PERSONAL_DATA: "cerebras" }, key = ["test", "key"].join("-");
  it("is off by default, and reads nothing else while off", () => {
    expect(parseServerEnv(BASE_ENV).companionModel).toBeNull();
    expect(parseServerEnv({ ...BASE_ENV, AGENT_MODEL_PERSONAL_DATA: "deepseek", CEREBRAS_MODEL: "x" }).companionModel).toBeNull();
    expect(parseServerEnv({ ...on, AGENT_MODEL_PERSONAL_DATA: "fake" }).companionModel).toEqual({ provider: "fake" });
    expect(parseServerEnv({ ...on, CEREBRAS_API_KEY: key }).companionModel).toEqual({ provider: "cerebras", apiKey: key, model: "gpt-oss-120b" });
  });
  it("does not start half set up, on DeepSeek, on an unknown price or with too little time", () => {
    checkBadEnv(parseServerEnv, on, [
      [{}, "CEREBRAS_API_KEY"], [{ COMPANION_MODEL: "yes" }, "COMPANION_MODEL"], [{ COMPANION: "off" }, "COMPANION=on"],
      [{ AGENT_MODEL_PERSONAL_DATA: undefined }, "AGENT_MODEL_PERSONAL_DATA"], [{ AGENT_MODEL_PERSONAL_DATA: "deepseek" }, "AGENT_MODEL_PERSONAL_DATA"],
      [{ CEREBRAS_API_KEY: key, CEREBRAS_MODEL: "some-model" }, "CEREBRAS_MODEL"],
      [{ CEREBRAS_API_KEY: "  " }, "CEREBRAS_API_KEY"], ...[DEEPSEEK_DEFAULT_MODEL, FAKE_MODEL_ID].map((m) => [{ CEREBRAS_API_KEY: key, CEREBRAS_MODEL: m }, "CEREBRAS_MODEL"] as [Record<string, string>, string]), [{ CEREBRAS_API_KEY: key, REQUEST_TIMEOUT_MS: "5000" }, "REQUEST_TIMEOUT_MS"],
    ]);
  });
});
