// OS-27: argument parsing and the HTTP client of the outreach loader. It calls the owner routes only.
import {
  activationRequestResultSchema, importOutreachProspectsOutputSchema, outreachCampaignOutputSchema, outreachMailboxListSchema,
} from "@zs/contracts";
import {
  applyOutreachLoad, checkOutreachLoad, outreachLoadPackageSchema, type LoadPlan, type OutreachLoadApi,
} from "@zs/core";

export const LOAD_USAGE = "Usage: outreach:load <package.json> [--apply]\n"
  + "Without --apply it only checks the package. With --apply it needs ZS_API_URL and ZS_ACCESS_TOKEN (an owner's).";
export const parseLoadArgs = (argv: readonly string[]): { readonly file: string; readonly apply: boolean } | null => {
  const files = argv.filter((a) => !a.startsWith("--")), flags = argv.filter((a) => a.startsWith("--"));
  return files.length === 1 && flags.every((f) => f === "--apply") && flags.length <= 1
    ? { file: files[0]!, apply: flags.length === 1 } : null;
};
export const parseApiUrl = (raw: string): string => {
  const url = new URL(raw), local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || url.username || url.password || url.search || url.hash
    || url.pathname !== "/") throw new Error("ZS_API_URL must be an https origin such as https://api.example.com");
  return url.origin;
};

export function createLoadApi(base: string, token: string, doFetch: typeof fetch = fetch): OutreachLoadApi {
  const send = async (method: "GET" | "POST", path: string, body?: unknown, key?: string): Promise<unknown> => {
    const res = await doFetch(`${base}/v1/outreach${path}`, {
      method, redirect: "error", signal: AbortSignal.timeout(60_000),
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(key === undefined ? {} : { "Idempotency-Key": key }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = await res.json().catch(() => null) as { error?: { code?: unknown } } | null;
    // The code only: a message can repeat what was sent, which holds names and addresses.
    if (!res.ok) throw new Error(`${method} ${path.replace(/[0-9a-f-]{36}/g, ":id")} answered ${res.status} ${String(value?.error?.code ?? "")}`.trim());
    return value;
  };
  return {
    listMailboxes: async () => outreachMailboxListSchema.parse(await send("GET", "/mailboxes")).items,
    createCampaign: async (body, key) => outreachCampaignOutputSchema.parse(await send("POST", "/campaigns", body, key)).result,
    importProspects: async (id, body, key) =>
      importOutreachProspectsOutputSchema.parse(await send("POST", `/campaigns/${id}/prospects`, body, key)).result,
    requestActivation: async (id, key) => activationRequestResultSchema.parse(await send("POST", `/campaigns/${id}/activation`, {}, key)),
  };
}

const tally = (reasons: readonly string[]) => {
  const n = new Map<string, number>();
  for (const r of reasons) n.set(r, (n.get(r) ?? 0) + 1);
  return [...n].map(([reason, count]) => `${reason} ${count}`).join(", ");
};
/** Row numbers and reasons only: the output can be pasted anywhere without showing a person. */
export const planLines = (plan: LoadPlan): string[] => [
  `Package ${plan.digest.slice(0, 8)}, experiment ${plan.experiment}`,
  ...plan.variants.map((v) => `  ${v.name}: ${v.rows.length} people, share ${v.share}%, ${v.steps.length} emails`),
  ...(plan.rejected.length === 0 ? [] : [`  Left out ${plan.rejected.length}: ${tally(plan.rejected.map((r) => r.reason))}`,
    ...plan.rejected.slice(0, 50).map((r) => `    prospect ${r.row}: ${r.reason}`)]),
];

export async function runOutreachLoad(raw: unknown, now: Date, api: OutreachLoadApi | null, print: (line: string) => void): Promise<boolean> {
  const check = checkOutreachLoad(raw, now);
  if (!check.ok) {
    print("The package was refused:");
    for (const p of check.problems.slice(0, 50)) print(`  ${p.path || "package"}: ${p.message}`);
    return false;
  }
  for (const l of planLines(check.plan)) print(l);
  if (api === null) { print("Checked only. Nothing was written. Add --apply to create the drafts."); return true; }
  for (const r of await applyOutreachLoad(check.plan, outreachLoadPackageSchema.parse(raw), api)) {
    print(`Draft ${r.name}: ${r.imported} people loaded${Object.keys(r.refused).length === 0 ? ""
      : `, refused by the hub: ${Object.entries(r.refused).map(([k, n]) => `${k} ${n}`).join(", ")}`}`);
    if (r.approvalId) print(`  Waiting for the owner's approval ${r.approvalId}`);
  }
  print("Nothing was sent. Each draft starts only after an owner approves it, and only while sending is switched on.");
  return true;
}
