import { expect, it } from "vite-plus/test";
import { jevBody, jevDecision } from "./jev.ts";

it("sends only voice context and five parallel questions", () => {
  const request = jevBody(
    JSON.stringify({
      current: "Tell me a joke",
      recentThread: "private chat",
      pendingIdeas: ["green"],
      pcm: "audio",
    }),
  );
  expect(JSON.parse(JSON.stringify(request.state))).toEqual({
    current: "Tell me a joke",
    pendingIdeas: ["green"],
  });
  expect(Object.keys(request.questions)).toEqual([
    "completion",
    "intent",
    "correction",
    "submission",
    "scope",
  ]);
  expect(request.questions.intent.type).toBe("choice");
});
function answer(overrides: Record<string, string> = {}, confidence = 0.99, current = "") {
  const values = {
    completion: "complete",
    intent: "task",
    submission: "ordinary",
    correction: "none",
    scope: "current",
    ...overrides,
  };
  return jevDecision(
    {
      answers: Object.fromEntries(
        Object.entries(values).map(([key, choice]) => [
          key,
          { type: "choice", choice, confidence: key === "intent" ? confidence : 0.99 },
        ]),
      ),
    },
    current,
  );
}
it("resolves explicit submissions while protecting incomplete and cancelled messages", () => {
  const text = "Message to Codex, it says hello.";
  expect(answer({ intent: "note", submission: "send" }, 0.46, text)).toBe("task");
  expect(answer({ intent: "note", submission: "hold" }, 0.46, text)).toBe("hold");
  expect(
    answer({ completion: "unfinished", submission: "send" }, 0.9, "Tell Codex to change the"),
  ).toBe("wait");
  expect(answer({ submission: "send" }, 0.8, "Send a message to Scott saying hello.")).toBe(
    "clarify",
  );
  expect(answer({ intent: "submit", scope: "unclear" }, 0.5, "Send")).toBe("previous");
  expect(answer({ intent: "question" }, 0.57, "What is going on?")).toBe("task");
});
it("combines five judgments and holds back conflicting or incomplete work", () => {
  expect(answer()).toBe("task");
  expect(answer({ intent: "question" })).toBe("task");
  expect(answer({ intent: "run" }, 0.6)).toBe("jev-uncertain");
  expect(answer({ completion: "unfinished" })).toBe("wait");
  expect(answer({ submission: "hold", scope: "prefix" })).toBe("hold");
  expect(answer({ intent: "change", correction: "correction" })).toBe("correction");
  expect(answer({ correction: "correction" })).toBe("clarify");
  expect(answer({ scope: "previous" })).toBe("clarify");
  expect(answer({ scope: "pair", intent: "submit", submission: "send" })).toBe("pair");
  expect(answer({ scope: "constructor" })).toBe("jev-invalid");
  expect(jevDecision({ answers: {} })).toBe("jev-invalid");
  expect(jevDecision(null)).toBe("jev-invalid");
});
