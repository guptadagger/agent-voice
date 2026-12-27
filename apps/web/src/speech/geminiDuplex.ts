import { GoogleGenAI, InteractionWebRTCTransport } from "@google/genai";

export async function connectGeminiDuplex(options: {
  interactionId: string;
  authToken: string;
  audioElement: HTMLAudioElement;
  onFunction: (name: string, args: Record<string, unknown>) => Promise<string>;
  onError: (error: unknown) => void;
}) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: false,
  });
  let stopped = false;
  try {
    const client = new GoogleGenAI({ apiKey: options.authToken, apiVersion: "v1beta" });
    const session = await client.interactions.connect(
      options.interactionId,
      {
        transport: new InteractionWebRTCTransport({
          mediaStream: stream,
          audioElement: options.audioElement,
        }),
        api_version: "v1beta",
      },
      { timeout_ms: 30_000 },
    );
    const seen = new Set<string>();
    void (async () => {
      try {
        for await (const event of session.receive()) {
          if (event.event_type !== "function_call" || !event.call_id || !event.name) continue;
          const { call_id: callId, name } = event;
          if (seen.has(callId)) continue;
          seen.add(callId);
          void options
            .onFunction(name, event.arguments ?? {})
            .then(
              async (result) => {
                if (!stopped)
                  await session.send({
                    event_type: "function_result",
                    call_id: callId,
                    name,
                    result,
                  });
              },
              async () => {
                if (!stopped)
                  await session.send({
                    event_type: "function_result",
                    call_id: callId,
                    name,
                    result: "Tool failed",
                    is_error: true,
                  });
              },
            )
            .catch(options.onError);
        }
      } catch (error) {
        if (!stopped) options.onError(error);
      }
    })();
    return {
      setMuted: (muted: boolean) => session.transport.setAudioEnabled(!muted),
      stop: async () => {
        if (stopped) return;
        stopped = true;
        try {
          await session.complete();
        } finally {
          stream.getTracks().forEach((track) => track.stop());
        }
      },
    };
  } catch (error) {
    stream.getTracks().forEach((track) => track.stop());
    throw error;
  }
}
