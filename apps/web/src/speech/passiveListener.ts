export type Entry = {
  id: string;
  owner: string;
  session: string;
  at: number;
  text: string;
  status:
    | "saved"
    | "thinking"
    | "note"
    | "idea"
    | "review"
    | "sending"
    | "sent"
    | "read"
    | "revised"
    | "continued"
    | "check thread";
  sources: string[];
  request: string;
  reason?: string;
  live?: boolean;
  decisionMs?: number;
  model?: "Jev" | "Codex";
};

export async function openJournal(owner: string) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("t3-voice-journal", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("entries", { keyPath: "id" }).createIndex("owner", "owner");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const entries = await new Promise<Entry[]>((resolve, reject) => {
    const request = db.transaction("entries").objectStore("entries").index("owner").getAll(owner);
    request.onsuccess = () => resolve(request.result.sort((a: Entry, b: Entry) => a.at - b.at));
    request.onerror = () => reject(request.error);
  });
  // A reopened journal cannot tell whether the thread accepted an in-flight send.
  for (const row of entries) {
    if (row.status === "sending") row.status = "check thread";
  }
  return {
    entries,
    close: () => db.close(),
    save(rows: Entry[], remove = false) {
      return new Promise<void>((resolve, reject) => {
        const tx = db.transaction("entries", "readwrite");
        const store = tx.objectStore("entries");
        for (const row of rows) {
          if (remove) store.delete(row.id);
          else store.put(row);
        }
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    },
  };
}

// 16 kHz PCM, delivered in half-second chunks. Cut near a low-energy
// boundary during sustained speech. The next segment keeps every remaining sample.
export function segmentAudio(emit: (audio: Uint8Array, continuing: boolean) => void) {
  let buffer = new Float32Array(0);
  let voiced = false;
  let silence = 0;
  function flush(end = buffer.length) {
    const audio = buffer.slice(0, end);
    buffer = buffer.slice(end);
    if (voiced && audio.length) emit(new Uint8Array(audio.buffer), buffer.length > 0);
    voiced = buffer.length > 0;
    silence = 0;
  }
  return {
    feed(chunk: Float32Array) {
      const next = new Float32Array(buffer.length + chunk.length);
      next.set(buffer);
      next.set(chunk, buffer.length);
      buffer = next;
      let energy = 0;
      for (const sample of chunk) energy += sample * sample;
      if (energy > chunk.length * 0.000002) {
        voiced = true;
        silence = 0;
      } else silence += chunk.length;
      if (!voiced) buffer = buffer.slice(-8000);
      else if (silence >= 16000) flush();
      else if (buffer.length >= 160000) {
        let best = Infinity;
        let cut = 144000;
        for (let i = 112000; i <= 159200; i += 800) {
          let energy = 0;
          for (let j = i; j < i + 800; j++) energy += buffer[j]! ** 2;
          if (energy < best) {
            best = energy;
            cut = i + 400;
          }
        }
        flush(cut);
      }
    },
    finish: () => flush(),
  };
}

export function playbackCommand(text: string) {
  return /^(?:please )?(?:read (?:me )?(?:its|the|your) last (?:response|answer|reply)(?: aloud)?|read that aloud)[.!?]*$/iu.test(
    text.trim(),
  );
}

export function decide(label: string | null, current: string, incomplete: boolean, ideas: Entry[]) {
  if (!label) return "review";
  if (label === "wait") return "thinking";
  if (label === "note") return "note";
  if (label === "idea") return "idea";
  if (label === "clarify") return "review";
  if (incomplete && !/\bend task[.!?]*$/iu.test(current)) return "thinking";
  if (label === "revise" || label === "run") {
    if (ideas.length !== 1) return "review";
    return label === "revise" ? "idea" : "sending";
  }
  if (label !== "task" && label !== "correction") return "review";
  if (
    /\b(?:for example|do not execute|don['’]t (?:do|run|send|execute)|never mind|just kidding)\b/iu.test(
      current,
    )
  )
    return "review";
  return "sending";
}
