// outreach-sequencer.md OS-27: the package check, the split and the order of the writes.
import { describe, expect, it } from "vitest";
import {
  applyOutreachLoad, checkOutreachLoad, outreachLoadPackageSchema, sharesThreeWords, variantIndex, type LoadCheck, type OutreachLoadApi,
} from "../../src/index.js";

const NOW = new Date("2026-12-26T12:00:00.000Z");
const steps = (subject = "Your shop in AI answers", body = "Hi {{first_name}}. {{opener}} Want the one-page check for {{company}}?") => [
  { subject, body, delayBusinessDays: 0 }, { body: "Any thoughts, {{first_name}}?", delayBusinessDays: 3 }];
const person = (n: number, change: Record<string, unknown> = {}) => ({
  email: `pat@shop${n}.example`, firstName: "Pat", company: `Shop ${n}`, website: `https://www.shop${n}.example/about`, country: "US",
  opener: "Saw you moved into the new studio in Ojai last month.",
  addressSource: { how: "published", url: `https://shop${n}.example/contact`, seenOn: "2026-12-20" },
  evidence: { url: `https://shop${n}.example/news`, seenOn: "2026-12-20", quote: "We moved into the new studio in Ojai on November 3." }, ...change });
const pkg = (change: Record<string, unknown> = {}) => ({
  experiment: "first-line", question: "Which subject gets more replies?", changes: "subject",
  window: { start: "08:00", end: "10:30" }, dailyCapPerMailbox: 10, mailboxes: ["owner-a@zerosum-solutions.com"],
  variants: [{ slug: "a", share: 50, steps: steps() }, { slug: "b", share: 50, steps: steps("A question about {{company}}") }],
  prospects: Array.from({ length: 40 }, (_, i) => person(i)), ...change });
const planOf = (c: LoadCheck) => { if (!c.ok) throw new Error(JSON.stringify(c.problems)); return c.plan; };
const problems = (change: Record<string, unknown>) => { const c = checkOutreachLoad(pkg(change), NOW); return c.ok ? [] : c.problems.map((p) => p.message); };
const reasons = (...changes: Record<string, unknown>[]) =>
  planOf(checkOutreachLoad(pkg({ prospects: changes.map((c, i) => person(i, c)) }), NOW)).rejected.map((r) => r.reason);

describe("OS-27 package check", () => {
  it("splits every accepted person once, keeps a company together and gives the same answer again", () => {
    const people = Array.from({ length: 200 }, (_, i) => [person(i), person(i, { email: `sam@shop${i}.example` })]).flat();
    const a = planOf(checkOutreachLoad(pkg({ prospects: people }), NOW)), b = planOf(checkOutreachLoad(pkg({ prospects: people }), NOW));
    expect(a).toEqual(b);
    expect(a.variants[0]!.rows.length + a.variants[1]!.rows.length).toBe(400);
    expect(Math.abs(a.variants[0]!.rows.length - 200)).toBeLessThan(60);
    const domains = (i: number) => new Set(a.variants[i]!.rows.map((r) => r.email.split("@")[1]));
    expect([...domains(0)].filter((d) => domains(1).has(d))).toEqual([]);
    expect(a.variants[0]!.name).toMatch(/^cold\/first-line\/a\/[0-9a-f]{8}\/[0-9a-f]{8}$/);
  });
  it("follows the shares", () => {
    const n = (shares: number[]) => Array.from({ length: 4000 }, (_, i) => variantIndex("x", `d${i}.example`, shares)).filter((v) => v === 0).length;
    expect(Math.abs(n([80, 20]) - 3200)).toBeLessThan(120);
    expect(n([100])).toBe(4000);
  });
  it("leaves people out, each with a reason", () => {
    expect(reasons(
      { email: "not-an-address" }, { country: "DE" }, { email: "pat@gmail.com" },
      { addressSource: { how: "published", url: "https://shop3.example", seenOn: "2026-08-01" } },
      { addressSource: { how: "published", url: "https://shop4.example", seenOn: "2027-02-01" } },
      { opener: undefined }, { evidence: undefined }, { opener: "Love what you are building over there." },
      { evidence: { ...person(8).evidence, seenOn: "2026-01-01" } }, { opener: `new studio in Ojai ${"really ".repeat(35)}` },
      { company: "Broken English" },
    )).toEqual(["invalid_email", "country_not_supported", "address_not_at_company", "address_source_old", "address_source_old",
      "opener_missing", "opener_without_evidence", "opener_not_in_evidence", "evidence_old", "opener_too_long", "hard_suppressed"]);
    const same = (email: string) => ({ email, website: "shop.example" });
    expect(reasons(same("a@shop.example"), same("A@shop.example"), same("b@shop.example"), same("c@shop.example")))
      .toEqual(["duplicate", "company_limit"]);
  });
  it("refuses a guessed address, unknown fields and copy that misleads or is unfinished", () => {
    expect(problems({ prospects: [person(1, { addressSource: { how: "guessed", url: "https://x.example", seenOn: "2026-12-20" } })] })).toHaveLength(1);
    expect(problems({ sendNow: true })).toHaveLength(1);
    const one = (subject: string, body?: string) => problems({ changes: undefined, variants: [{ slug: "a", share: 100, steps: steps(subject, body) }] });
    expect(one("Re: our call")).toEqual(["A first email must not look like a reply or a forward"]);
    expect(one("OPEN THIS NOW")).toEqual(["Not all capitals"]);
    expect(one("x".repeat(61))).toEqual(["At most 60 characters"]);
    expect(one("Hello", "word ".repeat(91))).toEqual(["At most 90 words, it has 91"]);
    expect(one("Hello", "https://a.example and https://b.example")).toEqual(["At most one link"]);
    expect(one("Hello", "Hi [Name]")).toEqual(["A bracketed gap is still open"]);
    expect(one("Hello", "Hi {{nickname}}")).toEqual(["Unknown variable"]);
  });
  it("lets two versions differ in the one named part only", () => {
    expect(problems({})).toEqual([]);
    expect(problems({ changes: "first_email" })).toEqual(["The versions differ in subject, not in first_email alone"]);
    expect(problems({ changes: undefined })).toHaveLength(1);
    expect(problems({ variants: [{ slug: "a", share: 50, steps: steps() }, { slug: "b", share: 50, steps: steps() }] }))
      .toEqual(["The versions differ in nothing, not in subject alone"]);
    expect(problems({ variants: [{ slug: "a", share: 50, steps: steps() }, { slug: "b", share: 40, steps: steps("Another") }] }))
      .toEqual(["The shares must add up to 100"]);
  });
  it("matches three words in a row, not three words", () => {
    expect(sharesThreeWords("Saw the new studio, in Ojai!", "our new studio in town")).toBe(true);
    expect(sharesThreeWords("studio new in", "our new studio in town")).toBe(false);
  });
});

describe("OS-27 writes", () => {
  const api = (status = "active") => {
    const calls: { op: string; key: string; body?: Record<string, unknown> }[] = [];
    const fake: OutreachLoadApi = {
      listMailboxes: async () => [{ id: "m1", email: "owner-a@zerosum-solutions.com", displayName: "A", status: status as "active",
        pausedUntil: null, dailyLimit: 20, sendsToday: 0 }],
      createCampaign: async (body, key) => { calls.push({ op: "create", key, body }); return { id: `c-${key}` } as never; },
      importProspects: async (_id, body, key) => {
        calls.push({ op: "import", key, body }); return { imported: (body.prospects as unknown[]).length - 1, rejected: [{ index: 0, reason: "suppressed" }] }; },
      requestActivation: async (_id, key) => { calls.push({ op: "ask", key }); return { approvalId: "ap" }; },
    };
    return { calls, fake };
  };
  it("creates, imports in parts, asks for approval, and repeats the same keys", async () => {
    const raw = pkg({ changes: undefined, variants: [{ slug: "a", share: 100, steps: steps() }], prospects: Array.from({ length: 450 }, (_, i) => person(i)) });
    const [plan, parsed, one, two] = [planOf(checkOutreachLoad(raw, NOW)), outreachLoadPackageSchema.parse(raw), api(), api()];
    const report = await applyOutreachLoad(plan, parsed, one.fake);
    await applyOutreachLoad(plan, parsed, two.fake);
    expect(one.calls.map((c) => c.op)).toEqual(["create", "import", "import", "import", "ask"]);
    expect(two.calls.map((c) => c.key)).toEqual(one.calls.map((c) => c.key));
    expect(new Set(one.calls.map((c) => c.key)).size).toBe(5);
    expect(report).toEqual([expect.objectContaining({ imported: 447, approvalId: "ap", refused: { suppressed: 3 } })]);
    // Where an address came from stays in the owner's file; the hub gets the person only.
    expect(JSON.stringify(one.calls)).not.toMatch(/addressSource|evidence|seenOn/);
  });
  it("writes nothing when a mailbox is not connected", async () => {
    const { calls, fake } = api("reauthorize"), raw = pkg();
    await expect(applyOutreachLoad(planOf(checkOutreachLoad(raw, NOW)), outreachLoadPackageSchema.parse(raw), fake)).rejects.toThrow("not connected");
    expect(calls).toEqual([]);
  });
});
