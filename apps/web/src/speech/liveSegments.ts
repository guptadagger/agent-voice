import { randomUUID } from "~/lib/utils";
import type { DesktopBridge } from "@t3tools/contracts/ipc";
import * as Schema from "effect/Schema";
import { encodeRealtime } from "./realtimeSegments";

type Request = NonNullable<NonNullable<DesktopBridge["appleSpeech"]>["liveVoice"]>;
export type LiveUpdate = (id: string, text: string, at: number, delegate: boolean) => Promise<void>;

export class MissingLiveKey extends Schema.TaggedError<MissingLiveKey>()("MissingLiveKey", {}) {}

export async function liveSegments(
  request: Request,
  update: LiveUpdate,
  fail: () => void,
  allowed: () => boolean,
) {
  const id = randomUUID();
  const empty = new Uint8Array();
  const result = await request({ id, action: "open", pcm: empty });
  if (result === "missing-key") throw new MissingLiveKey();
  if (!result) throw new Error("Live unavailable");
  const origin = Date.now();
  let parts: { ms: number; value: string }[] = [];
  const boundaries: { ms: number; received: number }[] = [];
  let last = -1;
  let row = randomUUID();
  let pending = Promise.resolve();
  let stopping = false;
  let queued = 0;
  let failed = false;
  let dirty = false;
  const close = () => request({ id, action: "close", pcm: empty });
  const error = () => {
    if (failed) return;
    failed = true;
    void close().catch(() => null);
    fail();
  };
  async function save(count: number, delegate: boolean) {
    const text = parts
      .slice(0, count)
      .map((p) => p.value)
      .join("")
      .trim();
    if (text) await update(row, text, origin + parts[0]!.ms, delegate);
  }
  async function accept(events: Awaited<ReturnType<Request>>, final = false) {
    if (!events || events === "missing-key") return error();
    if (!allowed()) return;
    for (const event of events) {
      if (event.kind === "text") {
        if (event.ms <= last) {
          // A delayed transcript must never be treated as a new command.
          if (event.value.trim()) await update(randomUUID(), event.value, origin + event.ms, false);
          continue;
        }
        parts.push(event);
        dirty = true;
      } else if (event.ms > last) {
        if (event.ms > (boundaries.at(-1)?.ms ?? last))
          boundaries.push({ ms: event.ms, received: Date.now() });
      }
    }
    // Give delayed transcript deltas time to arrive, even during continuous speech.
    while (boundaries.length && (final || Date.now() - boundaries[0]!.received >= 500)) {
      const cutoff = boundaries.shift()!.ms;
      const count = parts.findIndex((p) => p.ms > cutoff);
      const size = count < 0 ? parts.length : count;
      if (size) await save(size, !final);
      parts = parts.slice(size);
      row = randomUUID();
      last = cutoff;

      dirty = true;
    }
    // Bound undecided speech so a long monologue cannot exceed the classifier input limit.
    if (!boundaries.length && parts.length && parts.at(-1)!.ms - parts[0]!.ms > 60000) {
      await save(parts.length, false);
      last = parts.at(-1)!.ms;
      row = randomUUID();
      parts = [];
      dirty = false;
    }
    if (dirty && parts.length) {
      await save(parts.length, false);
      dirty = false;
    }
  }
  return {
    feed(chunk: Float32Array) {
      if (stopping || failed || !chunk.length) return;
      if (++queued > 12) return error();
      pending = pending
        .then(async () => {
          if (!failed && allowed())
            await accept(await request({ id, action: "audio", pcm: encodeRealtime(chunk) }));
        })
        .catch(error)
        .finally(() => {
          queued--;
        });
    },
    async finish() {
      stopping = true;
      await pending;
      if (!failed) await accept(await close(), true);
    },
  };
}
