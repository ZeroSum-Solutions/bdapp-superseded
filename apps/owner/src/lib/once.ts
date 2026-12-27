import { type IntentKeys, isApiError } from "@zs/client";
import type { Write } from "./api";

/**
 * One key for the same step until the server has answered it for good, so a lost answer never does it twice.
 * "Too many requests" says nothing about an earlier try whose answer was lost.
 */
export async function once<T>(intents: IntentKeys, step: Record<string, unknown>, send: (o: Write) => Promise<T>): Promise<T> {
  try {
    const answer = await send({ idempotencyKey: intents.keyFor(step) });
    intents.settle(step);
    return answer;
  } catch (error) { if (!isApiError(error, "rate_limited")) intents.settle(step, error); throw error; }
}
