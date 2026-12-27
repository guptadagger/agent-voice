// oxlint-disable effecttsgo/global-timers -- Bound the socket lifetime across independent audio IPC calls.
type LiveEvent = { kind: "text" | "delegate"; value: string; ms: number };
type Command = {
  provider?: "openai" | "openrouter" | undefined;
  model?: string | undefined;
  id: string;
  action: "open" | "audio" | "close";
  pcm: Uint8Array;
};
const sessions = new Map<string, ReturnType<typeof connectLive>>();

export function connectLive(socket: WebSocket, remove: () => void, model = "openai/gpt-live-1.2") {
  const ready = Promise.withResolvers<boolean>();
  const closed = Promise.withResolvers<LiveEvent[] | null>();
  const events: LiveEvent[] = [];
  const seen = new Set<string>();
  let ending = false;
  let done = false;
  let timeout = setTimeout(fail, 12000);
  function finish(result: LiveEvent[] | null) {
    if (done) return;
    done = true;
    clearTimeout(timeout);
    ready.resolve(false);
    closed.resolve(result);
    remove();
    socket.close();
  }
  function fail() {
    finish(null);
  }
  const send = (payload: unknown) => socket.send(JSON.stringify(payload));
  socket.onerror = socket.onclose = fail;
  socket.onopen = () =>
    send({
      type: "session.start",
      session: {
        model: model.slice(model.indexOf("/") + 1),
        audio: { format: { type: "audio/pcm", rate: 24000 }, output: { voice: "marin" } },
        delegation: { type: "client" },
        instructions:
          "You are a silent dictation interface. Never speak or acknowledge. Client delegation sends the entire pending transcript directly to a coding agent. Delegate only complete, unambiguous requests addressed to that agent. Allow long pauses. Never delegate notes, ideas, unfinished thoughts, quoted examples, cancellations or mixed notes and requests. Do not assume a delegation succeeded.",
      },
    });
  socket.onmessage = ({ data }) => {
    try {
      const e = JSON.parse(data);
      if (e.type === "session.started") {
        if (e.session?.delegation?.type !== "client") return fail();
        ready.resolve(true);
      } else if (
        e.type === "session.input_transcript.delta" &&
        typeof e.delta === "string" &&
        Number.isFinite(e.end_ms)
      ) {
        events.push({ kind: "text", value: e.delta, ms: e.end_ms });
      } else if (
        e.type === "session.delegation.created" &&
        e.delegation?.target === "client" &&
        typeof e.delegation.id === "string" &&
        Number.isFinite(e.offset_ms) &&
        !seen.has(e.delegation.id)
      ) {
        seen.add(e.delegation.id);
        events.push({ kind: "delegate", value: e.delegation.id, ms: e.offset_ms });
      } else if (e.type === "session.closed" && ending) finish(events.splice(0));
      else if (e.type === "error") fail();
      // Discard all generated speech. Only an explicit local playback command can speak.
    } catch {
      fail();
    }
  };
  return {
    ready: ready.promise,
    close() {
      if (!ending && !done) {
        ending = true;
        clearTimeout(timeout);
        timeout = setTimeout(fail, 15000);
        if (socket.readyState === 1) send({ type: "session.close" });
        else fail();
      }
      return closed.promise;
    },
    audio(pcm: Uint8Array) {
      if (
        done ||
        ending ||
        socket.readyState !== 1 ||
        socket.bufferedAmount > 192000 ||
        !pcm.length ||
        pcm.length % 2 ||
        pcm.length > 48000
      ) {
        fail();
        return null;
      }
      clearTimeout(timeout);
      timeout = setTimeout(fail, 12000);
      send({ type: "session.input_audio.append", audio: Buffer.from(pcm).toString("base64") });
      return events.splice(0);
    },
  };
}
export async function live(
  { id, action, pcm, provider = "openrouter", model = "openai/gpt-live-1.2" }: Command,
  key: string,
) {
  const existing = sessions.get(id);
  if (action === "close") return existing?.close() ?? null;
  if (action === "audio") return existing?.audio(pcm) ?? null;
  if (
    provider === "openai"
      ? !key.startsWith("sk-") || key.startsWith("sk-or-")
      : !key.startsWith("sk-or-")
  )
    return "missing-key" as const;
  if (sessions.size) return null;
  // Node's built-in WebSocket accepts an initialization dictionary in the main process.
  const NodeSocket = WebSocket as unknown as new (
    url: string,
    init: { headers: Record<string, string> },
  ) => WebSocket;
  const socket = new NodeSocket(
    provider === "openai"
      ? "wss://api.openai.com/v1/live/sessions"
      : "wss://openrouter.ai/api/alpha/realtime?model=" + encodeURIComponent(model),
    {
      headers: { Authorization: "Bearer " + key },
    },
  );
  const session = connectLive(
    socket,
    () => sessions.delete(id),
    provider === "openai" ? "gpt-live-1.2" : model,
  );
  sessions.set(id, session);
  return (await session.ready) ? [] : null;
}
