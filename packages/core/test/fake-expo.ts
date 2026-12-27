// Expo's push service in memory: it checks a request, gives a ticket, and has the receipt a little later.
import { randomBytes, randomUUID } from "node:crypto";

interface Sent { readonly to: string; readonly title: string; readonly data: unknown; readonly ttl: number; readonly priority: string; readonly channelId: string }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
/** As Expo words it: the text names the phone. */
const failure = (to: string, error: string) => ({ status: "error", message: `"${to}" failed: ${error}`, details: { error } });

export function createFakeExpo(clock: { now(): Date }) {
  const phones = new Set<string>(), received: Sent[] = [], asked: string[][] = [], calls: { url: string; init: RequestInit }[] = [];
  const receipts = new Map<string, { readonly at: number; readonly to: string }>(), errors: string[] = [];
  /** What the next requests get instead: a status, a body, a ticket error, or no answer at all. */
  const next: (number | "timeout" | { readonly body: unknown } | { readonly error: string })[] = [];
  let receiptDelay = 60_000;
  return {
    received, asked, calls, next,
    phone(): string { const token = `ExponentPushToken[${randomBytes(16).toString("base64url")}]`; phones.add(token); return token; },
    /** The app was deleted: Expo learns it from Apple or Google, so only a receipt or a later ticket says so. */
    forget: (token: string) => phones.delete(token),
    failReceipt: (error: string) => { errors.push(error); },
    loseReceipts: () => { receiptDelay = Infinity; },
    fetch: async (url: string, init: RequestInit): Promise<Response> => {
      calls.push({ url, init });
      const forced = next.shift(), body = JSON.parse(String(init.body)) as unknown;
      if (forced === "timeout") throw new DOMException("The operation timed out", "TimeoutError");
      if (typeof forced === "number") return json({ errors: [{ code: "FORCED" }] }, forced);
      if (forced && "body" in forced) return json(forced.body);
      const now = clock.now().getTime();
      if (url === "https://exp.host/--/api/v2/push/send") {
        const [message] = body as Sent[];
        if (forced) return json({ data: [failure(message!.to, forced.error)] });
        const id = randomUUID(); receipts.set(id, { at: now + receiptDelay, to: message!.to }); received.push(message!);
        return json({ data: [{ status: "ok", id }] });
      }
      if (url !== "https://exp.host/--/api/v2/push/getReceipts") return json({}, 404);
      const { ids } = body as { ids: string[] }; asked.push(ids);
      return json({ data: Object.fromEntries(ids.flatMap((id) => {
        const r = receipts.get(id);
        if (!r || r.at > now) return [];
        const error = phones.has(r.to) ? errors.shift() : "DeviceNotRegistered";
        return [[id, error ? failure(r.to, error) : { status: "ok" }]];
      })) });
    },
  };
}
export type FakeExpo = ReturnType<typeof createFakeExpo>;
