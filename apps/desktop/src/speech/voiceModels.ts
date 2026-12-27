// oxlint-disable-next-line effecttsgo/node-builtin-import -- HTTP Upgrade exposes provider rejection bodies that WebSocket hides.
import * as NodeHttps from "node:https";
import * as Schema from "effect/Schema";
import { realtime } from "./realtime.ts";
import { live } from "./live.ts";

const catalog = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      input_modalities: Schema.Array(Schema.Struct({ type: Schema.String })),
      endpoints: Schema.Array(Schema.Struct({ event_schema: Schema.String })),
    }),
  ),
});
type Model = { id: string; name: string; protocol: string };
let cache: { until: number; rows: Model[] } | undefined;
let pending: Promise<Model[]> | undefined;
const endpoint = "https://openrouter.ai/api/alpha/realtime";
export function voiceModels(key: string, refresh: boolean) {
  if (!key.startsWith("sk-or-")) return Promise.resolve(null);
  if (!refresh && cache && cache.until > performance.now()) return Promise.resolve(cache.rows);
  // oxlint-disable-next-line effecttsgo/global-fetch -- Share one cancellable request across desktop IPC calls.
  pending ??= fetch(endpoint + "/models", {
    headers: { Authorization: "Bearer " + key },
    signal: AbortSignal.timeout(8000),
    redirect: "error",
  })
    .then(async (response) => {
      if (!response.ok) throw new Error("Model list unavailable");
      const rows = Schema.decodeUnknownSync(catalog)(await response.json()).data.flatMap((m) => {
        if (
          !m.input_modalities.some((i) => i.type === "audio") ||
          !/^[a-z0-9._-]+\/[a-z0-9._:-]+$/i.test(m.id)
        )
          return [];
        const protocol = m.endpoints.find(
          (e) => e.event_schema === "openai_realtime" || e.event_schema === "gpt_live",
        )?.event_schema;
        return protocol ? [{ id: m.id, name: m.name, protocol }] : [];
      });
      if (!rows.length) throw new Error("Empty model list");
      cache = { until: performance.now() + 3600000, rows };
      return rows;
    })
    .finally(() => {
      pending = undefined;
    });
  return pending.catch(() => null);
}

// Exercise the listener's session negotiation without sending any microphone data.
export async function checkVoiceRoute(key: string, model: string) {
  if (!key.startsWith("sk-or-")) return "key";
  const rows = await voiceModels(key, false);
  const protocol = rows?.find((row) => row.id === model)?.protocol;
  const adapter = (protocol ? protocol === "gpt_live" : model.startsWith("openai/gpt-live"))
    ? live
    : realtime;
  const command = {
    id: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex"),
    model,
    pcm: new Uint8Array(),
  };
  const opened = await adapter({ ...command, action: "open" }, key);
  if (Array.isArray(opened)) {
    await adapter({ ...command, action: "close" }, "");
    return "configured";
  }
  // WebSocket hides rejection bodies. Retry only the upgrade to identify policy errors.
  return new Promise<string>((resolve) => {
    const req = NodeHttps.get(
      endpoint + "?model=" + encodeURIComponent(model),
      {
        signal: AbortSignal.timeout(8000),
        headers: {
          Authorization: "Bearer " + key,
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString(
            "base64",
          ),
        },
      },
      (res) => {
        let message = "";
        res.on("data", (chunk) => {
          if (message.length < 4096) message += chunk.toString();
        });
        res.on("error", () => resolve("network"));
        res.on("end", () =>
          resolve(
            res.statusCode === 401
              ? "key"
              : message.includes("content-filtering")
                ? "filters"
                : message.includes("moderation is required")
                  ? "moderation"
                  : "unavailable",
          ),
        );
      },
    );
    req.on("upgrade", (_, socket) => {
      socket.destroy();
      resolve("setup");
    });
    req.on("error", () => resolve("network"));
  });
}
