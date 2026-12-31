// OS-27: checks a prospect package, splits it between two versions of the emails and loads drafts. Never activates or sends.
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  contactEmailInputSchema, OUTREACH_OPENER_MAX, outreachStepsSchema, outreachWindowSchema, type OutreachCampaignRecord,
  type OutreachMailboxRecord, type OutreachRowReason,
} from "@zs/contracts";
import { hardSuppressionHit, normaliseDomain } from "./hard-suppression.js";
import { campaignVariables, canonicalJson, templateProblem, unknownVariableProblem } from "./templates.js";

export const LOAD_PREFIX = "cold", LOAD_MAX_PROSPECTS = 2_000, LOAD_IMPORT_CHUNK = 200, LOAD_PER_COMPANY = 2;
export const LOAD_ADDRESS_MAX_AGE_DAYS = 90, LOAD_EVIDENCE_MAX_AGE_DAYS = 180;
export const LOAD_FIRST_EMAIL_WORDS = 90, LOAD_FOLLOW_UP_WORDS = 75, LOAD_OPENER_WORDS = 35, LOAD_SUBJECT_CHARS = 60;
const DAY_MS = 86_400_000;

const slug = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Use lower-case letters, digits and single dashes").max(30);
const line = (max: number) => z.string().trim().min(1).max(max).refine((v) => !/[\r\n\0]/.test(v), "One line only");
const sourceUrl = z.url({ protocol: /^https?$/ }).max(2048);
const seenOn = z.iso.date();
const variantSchema = z.strictObject({ slug, share: z.number().int().min(20).max(100), steps: outreachStepsSchema });
/** `provider` is a paid lookup service. A guessed or generated address has no value here on purpose (CAN-SPAM). */
const addressSource = z.strictObject({ how: z.enum(["published", "provider"]), url: sourceUrl, seenOn });
const evidence = z.strictObject({ url: sourceUrl, seenOn, quote: line(600) });
export const outreachLoadProspectSchema = z.strictObject({
  email: line(254), firstName: line(100), lastName: line(100).optional(), company: line(200), website: line(300),
  industry: line(100).optional(), country: z.string().regex(/^[A-Z]{2}$/, "Use a two-letter country code"),
  opener: line(OUTREACH_OPENER_MAX).optional(), addressSource, evidence: evidence.optional(),
});
export type OutreachLoadProspect = z.infer<typeof outreachLoadProspectSchema>;
export const outreachLoadPackageSchema = z.strictObject({
  experiment: slug, question: line(300), changes: z.enum(["subject", "first_email", "follow_ups"]).optional(),
  window: outreachWindowSchema, dailyCapPerMailbox: z.number().int().min(1).max(50),
  mailboxes: z.array(z.string().trim().toLowerCase().min(3).max(254)).min(1).max(5),
  variants: z.array(variantSchema).min(1).max(2), prospects: z.array(outreachLoadProspectSchema).min(1).max(LOAD_MAX_PROSPECTS),
});
export type OutreachLoadPackage = z.infer<typeof outreachLoadPackageSchema>;

export const LOAD_ROW_REASONS = Object.freeze([
  "invalid_email", "country_not_supported", "address_not_at_company", "address_source_old", "opener_missing", "opener_without_evidence",
  "opener_not_in_evidence", "opener_too_long", "evidence_old", "hard_suppressed", "duplicate", "company_limit",
] as const);
export type LoadRowReason = (typeof LOAD_ROW_REASONS)[number];
export interface LoadProblem { readonly path: string; readonly message: string }
export interface LoadVariantPlan {
  readonly slug: string; readonly name: string; readonly share: number;
  readonly steps: OutreachLoadPackage["variants"][number]["steps"]; readonly rows: readonly OutreachLoadProspect[];
}
export interface LoadPlan {
  readonly digest: string; readonly experiment: string; readonly variants: readonly LoadVariantPlan[];
  readonly rejected: ReadonlyArray<{ readonly row: number; readonly reason: LoadRowReason }>;
}
export type LoadCheck = { readonly ok: true; readonly plan: LoadPlan } | { readonly ok: false; readonly problems: readonly LoadProblem[] };

const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, "").split(/\s+/).filter(Boolean);
const wordCount = (s: string) => words(s.replace(/\{\{[a-z_]+\}\}/g, " ")).length;
/** The opener must reuse three words in a row from the quoted source, so it says something the source says. */
export const sharesThreeWords = (opener: string, quote: string): boolean => {
  const [a, b] = [words(opener), ` ${words(quote).join(" ")} `];
  return a.some((_, i) => i + 3 <= a.length && b.includes(` ${a.slice(i, i + 3).join(" ")} `));
};
const sameCompany = (a: string, b: string) => a !== "" && (a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`));

function copyProblems(v: OutreachLoadPackage["variants"][number], i: number): LoadProblem[] {
  const out: LoadProblem[] = [], add = (path: string, message: string) => out.push({ path: `variants.${i}.${path}`, message });
  const unknown = unknownVariableProblem(v.steps);
  if (unknown) add(unknown.path, "Unknown variable");
  if (templateProblem(v.steps)) add("steps", "The text still says placeholder");
  const subject = v.steps[0]!.subject ?? "";
  if (subject.length > LOAD_SUBJECT_CHARS) add("steps.0.subject", `At most ${LOAD_SUBJECT_CHARS} characters`);
  if (/^\s*(re|fwd?)\s*:/i.test(subject)) add("steps.0.subject", "A first email must not look like a reply or a forward");
  if (/[A-Z]{2}/.test(subject) && subject === subject.toUpperCase()) add("steps.0.subject", "Not all capitals");
  v.steps.forEach((s, n) => {
    const max = n === 0 ? LOAD_FIRST_EMAIL_WORDS : LOAD_FOLLOW_UP_WORDS, count = wordCount(s.body);
    if (count > max) add(`steps.${n}.body`, `At most ${max} words, it has ${count}`);
    if ((s.body.match(/https?:\/\/|www\./gi) ?? []).length > 1) add(`steps.${n}.body`, "At most one link");
    if (/\[[^[\]\n]{1,200}\]|<[^<>\n]{1,200}>/.test(`${s.subject ?? ""}\n${s.body}`)) add(`steps.${n}`, "A bracketed gap is still open");
  });
  return out;
}
/** Two versions may differ in the one named part only; otherwise a result would not say what caused it. */
function changeProblem(p: OutreachLoadPackage): LoadProblem | null {
  const [a, b] = p.variants;
  if (!a || !b) return p.changes === undefined ? null : { path: "changes", message: "One version changes nothing" };
  if (p.changes === undefined) return { path: "changes", message: "Name what differs: subject, first_email or follow_ups" };
  const parts = (v: typeof a) => ({ subject: v.steps[0]!.subject, first_email: v.steps[0]!.body, follow_ups: canonicalJson(v.steps.slice(1)) });
  const [x, y] = [parts(a), parts(b)];
  const differs = (["subject", "first_email", "follow_ups"] as const).filter((k) => x[k] !== y[k]);
  return differs.length === 1 && differs[0] === p.changes ? null
    : { path: "changes", message: `The versions differ in ${differs.join(", ") || "nothing"}, not in ${p.changes} alone` };
}

/** Same company, same version: colleagues who compare emails see one text, and a reload never moves anyone. */
export const variantIndex = (experiment: string, domain: string, shares: readonly number[]): number => {
  const point = (parseInt(sha(`${experiment}\n${domain}`).slice(0, 12), 16) / 2 ** 48) * 100;
  let edge = 0;
  for (const [i, share] of shares.entries()) if (point < (edge += share)) return i;
  return shares.length - 1;
};

export function checkOutreachLoad(raw: unknown, now: Date): LoadCheck {
  const parsed = outreachLoadPackageSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, problems: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) };
  const p = parsed.data, problems = p.variants.flatMap(copyProblems), change = changeProblem(p);
  if (change) problems.push(change);
  if (p.variants.reduce((n, v) => n + v.share, 0) !== 100) problems.push({ path: "variants", message: "The shares must add up to 100" });
  if (new Set(p.variants.map((v) => v.slug)).size !== p.variants.length) problems.push({ path: "variants", message: "Slugs must differ" });
  if (new Set(p.mailboxes).size !== p.mailboxes.length) problems.push({ path: "mailboxes", message: "Mailboxes must differ" });
  if (problems.length > 0) return { ok: false, problems };

  const stale = (day: string, maxDays: number) => {
    const age = now.getTime() - Date.parse(`${day}T00:00:00.000Z`);
    return age > maxDays * DAY_MS || age < -DAY_MS; // a day ahead is another time zone; more is a wrong date
  };
  const usesOpener = p.variants.some((v) => campaignVariables(v.steps).has("opener"));
  const seen = new Set<string>(), perCompany = new Map<string, number>();
  const rejected: { row: number; reason: LoadRowReason }[] = [], rows: OutreachLoadProspect[][] = p.variants.map(() => []);
  for (const [row, r] of p.prospects.entries()) {
    const email = contactEmailInputSchema.safeParse(r.email), site = normaliseDomain(r.website);
    const reasonOf = (): LoadRowReason | null => {
      if (!email.success || !email.data) return "invalid_email";
      if (r.country !== "US") return "country_not_supported";
      if (hardSuppressionHit({ email: email.data, website: r.website, company: r.company, name: `${r.firstName} ${r.lastName ?? ""}`.trim() }))
        return "hard_suppressed";
      if (!sameCompany(normaliseDomain(email.data), site)) return "address_not_at_company";
      if (stale(r.addressSource.seenOn, LOAD_ADDRESS_MAX_AGE_DAYS)) return "address_source_old";
      if (usesOpener && !r.opener) return "opener_missing";
      if (r.opener) {
        if (!r.evidence) return "opener_without_evidence";
        if (stale(r.evidence.seenOn, LOAD_EVIDENCE_MAX_AGE_DAYS)) return "evidence_old";
        if (words(r.opener).length > LOAD_OPENER_WORDS) return "opener_too_long";
        if (!sharesThreeWords(r.opener, r.evidence.quote)) return "opener_not_in_evidence";
      }
      if (seen.has(email.data)) return "duplicate";
      return (perCompany.get(site) ?? 0) >= LOAD_PER_COMPANY ? "company_limit" : null;
    };
    const reason = reasonOf();
    if (reason) { rejected.push({ row: row + 1, reason }); continue; }
    seen.add(email.data!); perCompany.set(site, (perCompany.get(site) ?? 0) + 1);
    rows[variantIndex(p.experiment, site, p.variants.map((v) => v.share))]!.push({ ...r, email: email.data! });
  }
  const digest = sha(canonicalJson(p));
  return { ok: true, plan: { digest, experiment: p.experiment, rejected, variants: p.variants.map((v, i) => ({
    slug: v.slug, share: v.share, steps: v.steps, rows: rows[i]!,
    // The copy hash keeps results of two different texts apart even when a slug is used twice.
    name: [LOAD_PREFIX, p.experiment, v.slug, sha(canonicalJson(v.steps)).slice(0, 8), digest.slice(0, 8)].join("/"),
  })) } };
}

/** The owner routes the loader calls (OS-22), so every write runs as the signed-in owner and leaves the usual record. */
export interface OutreachLoadApi {
  listMailboxes(): Promise<readonly OutreachMailboxRecord[]>;
  createCampaign(body: Record<string, unknown>, key: string): Promise<OutreachCampaignRecord>;
  importProspects(campaignId: string, body: Record<string, unknown>, key: string): Promise<{
    readonly imported: number; readonly rejected: ReadonlyArray<{ readonly index: number; readonly reason: OutreachRowReason }>;
  }>;
  requestActivation(campaignId: string, key: string): Promise<{ readonly approvalId: string }>;
}
export interface LoadReport {
  readonly name: string; readonly campaignId: string; readonly imported: number; readonly approvalId: string | null;
  readonly refused: Readonly<Record<string, number>>;
}
/** Safe to run again with the same package: every key derives from it, so a second run repeats no write. */
export async function applyOutreachLoad(plan: LoadPlan, pkg: OutreachLoadPackage, api: OutreachLoadApi): Promise<LoadReport[]> {
  const boxes = new Map((await api.listMailboxes()).map((m) => [m.email.toLowerCase(), m]));
  const mailboxIds = pkg.mailboxes.map((address, i) => {
    const box = boxes.get(address);
    if (!box || box.status !== "active") throw new Error(`Mailbox ${i + 1} of the package is not connected`);
    return box.id;
  });
  const out: LoadReport[] = [];
  for (const v of plan.variants) {
    if (v.rows.length === 0) continue;
    const key = (part: string) => `cold-load:${plan.digest.slice(0, 32)}:${v.slug}:${part}`;
    const campaign = await api.createCampaign({
      name: v.name, steps: v.steps, window: pkg.window, dailyCapPerMailbox: pkg.dailyCapPerMailbox, mailboxIds }, key("create"));
    let imported = 0;
    const refused: Record<string, number> = {};
    for (let at = 0; at < v.rows.length; at += LOAD_IMPORT_CHUNK) {
      const prospects = v.rows.slice(at, at + LOAD_IMPORT_CHUNK).map((r) => ({
        email: r.email, firstName: r.firstName, company: r.company, website: r.website,
        ...(r.lastName ? { lastName: r.lastName } : {}), ...(r.industry ? { industry: r.industry } : {}),
        ...(r.opener ? { opener: r.opener } : {}) }));
      const res = await api.importProspects(campaign.id, { prospects }, key(`import-${at}`));
      imported += res.imported;
      for (const { reason } of res.rejected) refused[reason] = (refused[reason] ?? 0) + 1;
    }
    const approvalId = imported > 0 ? (await api.requestActivation(campaign.id, key("activate"))).approvalId : null;
    out.push({ name: v.name, campaignId: campaign.id, imported, approvalId, refused });
  }
  return out;
}
