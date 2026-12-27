// oxlint-disable effecttsgo/global-timers -- Bound the socket lifetime across independent audio IPC calls.
type Boundary = { kind: "start" | "end"; ms: number };
type Command = {
  model?: string | undefined;
  id: string;
  action: "open" | "audio" | "close";
  pcm: Uint8Array;
};
const sessions = new Map<string, ReturnType<typeof connect>>();

function connect(key: string, close: () => void, model = "openai/gpt-realtime-2.1") {
  // Node's built-in WebSocket accepts an initialization dictionary in the main process.
  const NodeSocket = WebSocket as unknown as new (
    url: string,
    init: { headers: Record<string, string> },
  ) => WebSocket;
  const socket = new NodeSocket(
    "wss://openrouter.ai/api/alpha/realtime?model=" + encodeURIComponent(model),
    {
      headers: { Authorization: "Bearer " + key },
    },
  );
  const events: Boundary[] = [];
  const gemini = model.startsWith("google/gemini-");
  let sentBytes = 0;
  let idle = setTimeout(close, 12000);
  const ready = Promise.withResolvers<boolean>();
  function stop() {
    clearTimeout(idle);
    ready.resolve(false);
    socket.close();
  }
  socket.onclose = socket.onerror = close;
  socket.onmessage = ({ data }) => {
    try {
      const e = JSON.parse(data);
      if (e.type === "session.created") {
        socket.send(
          JSON.stringify({
            type: "session.update",
            session: {
              type: "realtime",
              ...(gemini ? { instructions: "Remain silent. Do not respond to speech." } : {}),
              audio: {
                input: {
                  transcription: null,
                  turn_detection: {
                    type: "semantic_vad",
                    eagerness: "auto",
                    create_response: false,
                    interrupt_response: false,
                  },
                },
              },
            },
          }),
        );
      } else if (e.type === "session.updated") {
        // Gemini acknowledges the update without echoing the audio configuration.
        if (gemini && e.session?.model === model) {
          ready.resolve(true);
          return;
        }
        const input = e.session.audio.input;
        const vad = input.turn_detection;
        if (
          vad?.type !== "semantic_vad" ||
          vad.create_response !== false ||
          vad.interrupt_response !== false ||
          input.transcription
        )
          return close();
        ready.resolve(true);
      } else if (e.type === "input_audio_buffer.speech_started") {
        // Gemini sends null timestamps. Include pre-roll for network and detection latency.
        // The renderer clamps this to the audio remaining after the previous segment.
        const ms = e.audio_start_ms ?? (gemini ? Math.max(0, sentBytes / 48 - 2000) : undefined);
        if (!Number.isFinite(ms)) return close();
        events.push({ kind: "start", ms });
      } else if (e.type === "input_audio_buffer.speech_stopped") {
        const ms = e.audio_end_ms ?? (gemini ? sentBytes / 48 : undefined);
        if (!Number.isFinite(ms)) return close();
        events.push({ kind: "end", ms });
      } else if (
        e.type === "error" ||
        // Gemini can generate responses even with create_response disabled. Drop all output.
        (!gemini && (e.type.startsWith("response.") || e.type.includes("transcription")))
      )
        close();
    } catch {
      close();
    }
  };
  return {
    stop,
    ready: ready.promise,
    append(pcm: Uint8Array) {
      if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 192000) {
        close();
        return null;
      }
      clearTimeout(idle);
      idle = setTimeout(close, 12000);
      sentBytes += pcm.byteLength;
      socket.send(
        JSON.stringify({
          type: "input_audio_buffer.append",
          audio: Buffer.from(pcm).toString("base64"),
        }),
      );
      return events.splice(0);
    },
  };
}

export async function realtime(command: Command, key?: string): Promise<Boundary[] | null> {
  const { id, action, pcm } = command;
  const close = () => {
    const session = sessions.get(id);
    sessions.delete(id);
    session?.stop();
  };
  if (action === "close") {
    close();
    return [];
  }
  if (action === "open") {
    const secret = key;
    if (!secret?.startsWith("sk-or-") || sessions.has(id) || sessions.size >= 4) return null;
    const session = connect(secret, close, command.model);
    sessions.set(id, session);
    return (await session.ready) ? [] : null;
  }
  if (!pcm.length || pcm.length % 2 || pcm.length > 48000) return null;
  return sessions.get(id)?.append(pcm) ?? null;
}
