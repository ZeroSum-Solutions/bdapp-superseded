import { ApiError } from "@zs/client";
import { expect, it } from "vitest";
import { stepNotice } from "../src/lib/thread";

const conflict = (details: Record<string, unknown>) => new ApiError("conflict", "Refused.", 409, "conflict", details);
const at = (status: string) => [{ type: "reply", reply: { id: "r1", status } }] as unknown as Parameters<typeof stepNotice>[1];

it("says who got there first instead of showing an error", () => {
  expect(stepNotice(conflict({ reason: "not_draft", status: "discarded" }), [], "r1")).toEqual({ tone: "info", message: "Someone discarded this draft first." });
  expect(stepNotice(conflict({ reason: "not_draft", status: "approved" }), at("sent"), "r1").message).toBe("Someone already approved this draft. It was sent.");
  expect(stepNotice(conflict({ reason: "not_draft", status: "discarded" }), at("draft"), "r1").message).toBe("Someone discarded this draft first.");
});
it("points to the copy the server drafted for a new address, and only when there is one", () => {
  expect(stepNotice(conflict({ reason: "destination_changed", replyId: "r2" }), at("failed"), "r1").tone).toBe("info");
  expect(stepNotice(conflict({ reason: "destination_changed", destination: "new@example.com" }), at("draft"), "r1")).toEqual({ tone: "danger", message: "Refused." });
});
it("leaves other failures as they are", () => {
  expect(stepNotice(new Error("x"), [], "r1").tone).toBe("danger");
  expect(stepNotice(conflict({ reason: "no_email" }), at("draft"), "r1").tone).toBe("danger");
});
