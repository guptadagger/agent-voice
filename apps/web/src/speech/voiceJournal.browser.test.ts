import { expect, it, vi } from "vite-plus/test";
import { decide, openJournal, playbackCommand, segmentAudio, type Entry } from "./passiveListener";
import { createVoiceJournal } from "./voiceJournal";
import { randomUUID } from "~/lib/utils";
import { realtimeSegments } from "./realtimeSegments";
import { liveSegments, MissingLiveKey } from "./liveSegments";

it("distinguishes missing credentials before sending audio", async () => {
  const request = vi.fn(async () => "missing-key" as const);
  await expect(liveSegments(request, vi.fn(), vi.fn(), () => true)).rejects.toThrow(MissingLiveKey);
  expect(request).toHaveBeenCalledTimes(1);
});

it("uses server timestamps even when a pause and a delayed end arrive across chunks", async () => {
  const emit = vi.fn();
  const fail = vi.fn();
  let count = 0;
  const segments = await realtimeSegments(
    async ({ action, pcm }) => {
      if (action !== "audio") return [];
      expect(pcm.length).toBe(4800);
      count++;
      if (count === 1) return [{ kind: "start", ms: 50 }];
      if (count === 5) return [{ kind: "end", ms: 350 }];
      return [];
    },
    emit,
    fail,
    () => true,
  );
  for (let i = 0; i < 5; i++) segments.feed(new Float32Array(1600).fill(i === 2 ? 0 : 0.2));
  await vi.waitFor(() => expect(emit).toHaveBeenCalledOnce());
  await segments.finish();
  expect(emit.mock.calls[0]![0]).toHaveLength(300 * 64);
  expect(emit.mock.calls[0]![1]).toBe(false);
  expect(fail).not.toHaveBeenCalled();
});

it("stops on a failed connection instead of routing a partial request", async () => {
  const fail = vi.fn();
  const emit = vi.fn();
  const segments = await realtimeSegments(
    async ({ action }) => (action === "audio" ? null : []),
    emit,
    fail,
    () => true,
  );
  segments.feed(new Float32Array(1600));
  await vi.waitFor(() => expect(fail).toHaveBeenCalledOnce());
  await segments.finish();
  expect(emit).not.toHaveBeenCalled();
});

async function harness(...labels: string[]) {
  const owner = randomUUID();
  const store = await openJournal(owner);
  const send = vi.fn(async (_entry: Entry) => true);
  const read = vi.fn(() => true);
  const classify = vi.fn(async (_input: string): Promise<string | null> => labels.shift() ?? null);
  let armed = true;
  const journal = createVoiceJournal(store, {
    owner,
    send,
    interpreter: { model: () => "Jev", read, classify, context: () => "A thread" },
    changed: () => {},
    error: vi.fn(),
  });
  const append = (text: string, incomplete = false, echo = false) =>
    journal.append(
      "session",
      text,
      1000 * (store.entries.length + 1),
      incomplete,
      echo,
      () => armed,
    );
  return {
    owner,
    store,
    journal,
    append,
    send,
    read,
    classify,
    stop: () => {
      armed = false;
    },
    rows: store.entries,
  };
}

it("explains an unresolved Send and lets the user send the held entry without stopping", async () => {
  const h = await harness("clarify", "previous", "task");
  for (const text of ["Unclear request.", "Send."]) {
    await h.append(text);
    await h.journal.drain();
  }
  expect(h.send).not.toHaveBeenCalled();
  expect(h.rows[0]?.reason).toContain("unclear");
  expect(h.rows[1]?.reason).toContain("unsent note");
  await h.journal.run(h.rows[0]!, () => true, true);
  expect(h.send).toHaveBeenCalledOnce();
  await h.append("Message to Codex, it says hello.");
  await h.journal.drain();
  expect(h.send).toHaveBeenCalledTimes(2);
  h.store.close();
});
it("sends the previous note verbatim even when the question mentions sending", async () => {
  const h = await harness("note", "previous");
  await h.append("What do we send to Jev?");
  await h.journal.drain();
  await h.append("Send.");
  await h.journal.drain();
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.rows[1]?.request).toBe("What do we send to Jev?");
  h.store.close();
});
it("submits the last two saved thoughts once with their source IDs", async () => {
  const h = await harness("idea", "note", "pair", "previous");
  for (const text of [
    "Try green.",
    "Use a darker shade.",
    "Send the last two to Codex.",
    "Send.",
  ]) {
    await h.append(text);
    await h.journal.drain();
  }
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.rows[2]?.request).toBe("Try green.\nUse a darker shade.");
  expect(h.rows[2]?.sources).toEqual(h.rows.slice(0, 3).map((r) => r.id));
  expect(h.rows.map((r) => r.status)).toEqual(["continued", "continued", "sent", "review"]);
  h.store.close();
});
it("excludes playback and other sessions and bounds the Jev history", async () => {
  const h = await harness(...Array<string>(6).fill("note"), "previous", "previous");
  for (const text of ["zero", "one", "two", "three", "four", "five"]) {
    await h.append(text);
    await h.journal.drain();
  }
  expect(JSON.parse(h.classify.mock.calls[5]![0])).toEqual({
    current: "five",
    recent: ["one", "two", "three", "four"],
    pendingIdeas: [],
  });
  await h.append("Playback", false, true);
  await h.append("Send.");
  await h.journal.drain();
  await h.journal.append("different", "Send.", 9000, false, false, () => true);
  await h.journal.drain();
  expect(JSON.parse(h.classify.mock.calls.at(-1)![0]).recent).toEqual([]);
  expect(h.send).not.toHaveBeenCalled();
  h.store.close();
});
it("blocks quoted sends, held material and mismatched selections", async () => {
  const h = await harness("hold", "previous", "idea", "pair", "idea", "previous");
  for (const text of [
    "Cancel.",
    "Send.",
    "Try green.",
    "Send.",
    "Try blue.",
    "For example, send.",
  ]) {
    await h.append(text);
    await h.journal.drain();
  }
  expect(h.send).not.toHaveBeenCalled();
  h.store.close();
});

it("retains all samples through uninterrupted speech and flushes the tail once", () => {
  const parts: Uint8Array[] = [];
  const capture = segmentAudio((bytes) => parts.push(bytes));
  for (let i = 1; i <= 60; i++) capture.feed(new Float32Array(8000).fill(i / 100));
  expect(parts.length).toBeGreaterThan(2);
  capture.finish();
  capture.finish();
  const joined = new Float32Array(480000);
  let offset = 0;
  for (const part of parts) {
    const samples = new Float32Array(part.buffer);
    joined.set(samples, offset);
    offset += samples.length;
  }
  expect(offset).toBe(joined.length);
  for (let i = 0; i < 60; i++) expect(joined[i * 8000]).toBeCloseTo((i + 1) / 100);
});

it("ignores silence and never treats a pause alone as consent", () => {
  const emit = vi.fn();
  const capture = segmentAudio(emit);
  for (let i = 0; i < 40; i++) capture.feed(new Float32Array(8000));
  expect(emit).not.toHaveBeenCalled();
  capture.feed(new Float32Array(8000).fill(0.1));
  for (let i = 0; i < 40; i++) capture.feed(new Float32Array(8000));
  expect(emit).toHaveBeenCalledOnce();
  expect(decide("task", "Please change the", true, [])).toBe("thinking");
  expect(decide("task", "Don't run it.", false, [])).toBe("review");
  expect(decide("run", "Run that now", false, [])).toBe("review");
  expect(decide("unexpected", "What?", false, [])).toBe("review");
});

it("keeps recording during interpretation and respects a later cancellation", async () => {
  const h = await harness("note");
  const first = Promise.withResolvers<string>();
  h.classify.mockReturnValueOnce(first.promise);
  await h.append("Change the color.");
  await h.append("Never mind.");
  expect(h.rows).toHaveLength(2);
  first.resolve("task");
  await h.journal.drain();
  expect(h.send).not.toHaveBeenCalled();
  expect(h.rows.at(-1)?.request).toBe("Change the color. Never mind.");
  h.store.close();
});

it("links corrections to an idea, submits once on request, and does not replay on reload", async () => {
  const h = await harness("idea", "revise", "run");
  for (const text of ["An idea. Add green.", "Make that blue.", "Run that now."]) {
    await h.append(text);
    await h.journal.drain();
  }
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.rows[2]?.sources).toEqual(h.rows.map((row) => row.id));
  expect(h.rows[2]?.status).toBe("sent");
  await h.journal.run(h.rows[2]!, () => true);
  expect(h.send).toHaveBeenCalledOnce();
  h.store.close();
  const restored = await openJournal(h.owner);
  expect(restored.entries.find((row) => row.status === "sent")?.request).toContain(
    "Make that blue.",
  );
  restored.close();
});

it("keeps an explicit task separate from further speech while the first submission is busy", async () => {
  const h = await harness("task", "idea");
  const sending = Promise.withResolvers<boolean>();
  h.send.mockReturnValueOnce(sending.promise);
  await h.append("Task explain the build. End task.", true);
  await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
  await h.append("I have an idea for a dashboard.");
  expect(h.rows).toHaveLength(2);
  const reopened = await openJournal(h.owner);
  expect(reopened.entries[0]?.status).toBe("check thread");
  await h.journal.run(reopened.entries[0]!, () => true);
  expect(h.send).toHaveBeenCalledOnce();
  reopened.close();
  sending.resolve(true);
  await h.journal.drain();
  expect(h.rows.map((r) => r.status)).toEqual(["sent", "idea"]);
  h.store.close();
});

it("prevents racing a continuation but allows manual review after stop", async () => {
  const h = await harness("wait");
  await h.append("Tell me more.");
  await h.journal.drain();
  h.stop();
  await h.append("Last words");
  await h.journal.run(h.rows[0]!, () => true, true);
  expect(h.send).not.toHaveBeenCalled();
  await h.journal.run(h.rows[0]!, () => true);
  expect(h.send).toHaveBeenCalledOnce();
  h.store.close();
});

it("disarms classification on stop and saves the tail", async () => {
  const h = await harness();
  const first = Promise.withResolvers<string>();
  h.classify.mockReturnValueOnce(first.promise);
  await h.append("Tell me a joke.");
  h.stop();
  first.resolve("task");
  await h.append("Last words");
  await h.journal.drain();
  expect(h.send).not.toHaveBeenCalled();
  expect(h.rows.map((r) => r.status)).toEqual(["saved", "saved"]);
  h.store.close();
});

it("reads only on explicit request and never routes playback", async () => {
  const h = await harness();
  await h.append("Read its last response.");
  await h.journal.drain();
  await h.append("Please do something", false, true);
  expect(h.classify).not.toHaveBeenCalled();
  expect(h.read).toHaveBeenCalledOnce();
  expect(playbackCommand("Don't read its last response")).toBe(false);
  expect(playbackCommand("For example read its last response")).toBe(false);
  h.store.close();
});

it("routes only the approved leading request inside continuous speech", async () => {
  const h = await harness("prefix", "idea");
  await h.append("Task explain the build end task. I have an idea for a dashboard.", true);
  await h.journal.drain();
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.rows.map((r) => [r.request, r.status])).toEqual([
    ["Task explain the build end task.", "sent"],
    ["I have an idea for a dashboard.", "idea"],
  ]);
  h.store.close();
});

it("rejects an erroneous split on cancellation", async () => {
  const h = await harness("prefix");
  await h.append("Explain the build. No, don't do that.");
  await h.journal.drain();
  expect(h.send).not.toHaveBeenCalled();
  expect(h.rows[0]?.status).toBe("review");
  h.store.close();
});

it("requests a spoken summary only on explicit instruction", async () => {
  const h = await harness();
  await h.append("Summarize its answer.");
  await h.journal.drain();
  expect(h.read).toHaveBeenCalledWith(true, expect.any(Function));
  expect(h.send).not.toHaveBeenCalled();
  h.store.close();
});
