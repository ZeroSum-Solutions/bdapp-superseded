import { codeRequest, createIntentKeys, type CodeRequest } from "@zs/client";
import { expect, it } from "vitest";

it("C-46: only a send that just failed goes again with its key; every other press asks for a new code", () => {
  let n = 0;
  const newId = () => `id-${++n}`, keys = createIntentKeys(newId);
  const key = (last: { isError: boolean; variables: CodeRequest | undefined }, orderNumber = "1043") => {
    const variables = codeRequest(last, orderNumber, newId);
    return { variables, key: keys.keyFor({ kind: "order-code", contactId: "c", ...variables }) };
  };
  const first = key({ isError: false, variables: undefined });
  // Its answer is lost, so nothing settles the key. The same press again repeats the request.
  const again = key({ isError: true, variables: first.variables });
  expect(again.key).toBe(first.key);
  // A check in between clears the failed send. So does leaving the conversation, or using the code and asking for the same order later.
  const later = key({ isError: false, variables: undefined });
  expect(later.key).not.toBe(first.key);
  expect(key({ isError: true, variables: later.variables }, "77").key).not.toBe(later.key);
});
