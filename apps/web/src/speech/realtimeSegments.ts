import { randomUUID } from "~/lib/utils";

type Request = (input: {
  id: string;
  action: "open" | "audio" | "close";
  pcm: Uint8Array;
}) => Promise<readonly { kind: "start" | "end"; ms: number }[] | null>;

// Apple Speech consumes 16 kHz float. Realtime expects 24 kHz PCM16.
export function encodeRealtime(chunk: Float32Array) {
  const pcm = new Int16Array(Math.floor(chunk.length * 1.5));
  for (let i = 0; i < pcm.length; i++) {
    const at = (i * 2) / 3;
    const left = Math.floor(at);
    const a = chunk[left]!;
    const b = chunk[left + 1] ?? a;
    pcm[i] = Math.round(Math.max(-1, Math.min(1, a + (b - a) * (at - left))) * 32767);
  }
  return new Uint8Array(pcm.buffer);
}

export async function realtimeSegments(
  request: Request,
  emit: (pcm: Uint8Array, continuing: boolean) => void,
  fail: () => void,
  allowed: () => boolean,
) {
  const id = randomUUID();
  const empty = new Uint8Array();
  const close = () => request({ id, action: "close", pcm: empty }).catch(() => null);
  if (!(await request({ id, action: "open", pcm: empty }))) throw new Error("Realtime unavailable");
  let buffer = new Float32Array(0);
  let offset = 0;
  let start: number | undefined;
  let stopped = false;
  let pending = Promise.resolve();
  let queued = 0;
  function trim(at: number) {
    const count = Math.min(buffer.length, Math.max(0, at - offset));
    buffer = buffer.slice(count);
    offset += count;
  }
  function flush(end: number, continuing: boolean) {
    if (start === undefined) return;
    const audio = buffer.slice(start - offset, end - offset);
    if (audio.length) emit(new Uint8Array(audio.buffer), continuing);
    trim(end);
    start = continuing ? offset : undefined;
  }
  function error() {
    if (stopped) return;
    stopped = true;
    void close();
    fail();
  }
  return {
    feed(chunk: Float32Array) {
      if (stopped) return;
      if (++queued > 8) return error();
      pending = pending
        .then(async () => {
          if (stopped || !allowed() || !chunk.length) return;
          const next = new Float32Array(buffer.length + chunk.length);
          next.set(buffer);
          next.set(chunk, buffer.length);
          buffer = next;
          const events = await request({ id, action: "audio", pcm: encodeRealtime(chunk) });
          if (stopped || !allowed()) return;
          if (!events) return error();
          for (const event of events) {
            const at = Math.min(
              offset + buffer.length,
              Math.max(offset, Math.round(event.ms * 16)),
            );
            if (event.kind === "start") start = at;
            else flush(at, false);
          }
          const end = offset + buffer.length;
          if (start === undefined) trim(end - 80000);
          else if (end - start >= 16 * 16000) flush(start + 14 * 16000, true);
        })
        .catch(error)
        .finally(() => {
          queued--;
        });
    },
    async finish() {
      stopped = true;
      await close();
      await pending;
      if (allowed()) flush(offset + buffer.length, true);
    },
  };
}
