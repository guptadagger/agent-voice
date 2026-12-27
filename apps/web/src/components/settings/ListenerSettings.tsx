import { useState, useEffect } from "react";
import { RefreshCwIcon } from "lucide-react";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { Button } from "../ui/button";

const modes = ["local", "realtime", "live"] as const;
const modeSchema = Schema.Literals(modes);
export function useListenerMode() {
  return useLocalStorage("t3.listener.mode", "local", modeSchema);
}
const liveProviderSchema = Schema.Literals(["openrouter", "openai"]);
export function useLiveProvider() {
  return useLocalStorage("t3.listener.liveProvider", "openrouter", liveProviderSchema);
}
export function useModeNames() {
  const gt = useGT();
  return { local: gt`Local`, realtime: gt`Realtime`, live: gt`GPT-Live` };
}
export function useListenerModel(mode: string) {
  const live = mode === "live";
  return useLocalStorage(
    live ? "t3.listener.liveModel" : "t3.listener.realtimeModel",
    live ? "openai/gpt-live-1.2" : "openai/gpt-realtime-2.1",
    Schema.String,
  );
}
type Model = { id: string; name: string; protocol: string };
function ModelPicker({ live }: { live: boolean }) {
  const gt = useGT();
  const [model, select] = useListenerModel(live ? "live" : "realtime");
  const [rows, setRows] = useState<readonly Model[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [result, setResult] = useState<{ id: string; code: string } | null>(null);
  const bridge = window.desktopBridge?.appleSpeech;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The desktop owns the cache and credentials, ignore results after closing settings.
  useEffect(() => {
    let current = true;
    if (!bridge?.listVoiceModels) return;
    void bridge
      .listVoiceModels(refresh > 0)
      .catch(() => null)
      .then((data) => {
        if (!current) return;
        if (data) setRows(data);
        setFailed(!data);
        setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [bridge, refresh]);
  if (!bridge?.listVoiceModels) return null;
  const choices = rows.filter((row) => row.protocol === (live ? "gpt_live" : "openai_realtime"));
  const selected = choices.find((row) => row.id === model);
  const code = result?.id === model ? result.code : "";
  const messages: Record<string, string> = {
    checking: gt`Checking…`,
    configured: gt`Listen session opened. No audio was sent. Turn detection is untested.`,
    setup: gt`OpenRouter accepted the connection, but Listen could not start a session. Stop any active recording or try another model.`,
    key: gt`Check your OpenRouter API key.`,
    filters: gt`OpenRouter blocks realtime for keys with content filters, even in Flag mode. Check Guardrails → Assignments in your workspace.`,
    moderation: gt`This provider or account requires moderation. OpenRouter cannot moderate realtime audio.`,
    network: gt`Could not reach OpenRouter.`,
    unavailable: gt`OpenRouter rejected this connection.`,
  };
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Select
          value={model}
          onValueChange={(value) => {
            if (value) {
              select(value);
              setResult(null);
            }
          }}
        >
          <SelectTrigger size="sm" className="min-w-0 flex-1" aria-label={gt`OpenRouter model`}>
            <SelectValue>{selected?.name ?? model}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="start" alignItemWithTrigger={false}>
            {!selected && <SelectItem value={model}>{model}</SelectItem>}
            {choices.map((row) => (
              <SelectItem key={row.id} value={row.id}>
                {row.name}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-label={gt`Refresh models`}
          disabled={loading}
          onClick={() => {
            setLoading(true);
            setRefresh((n) => n + 1);
          }}
        >
          <RefreshCwIcon className={loading ? "animate-spin" : ""} />
        </Button>
      </div>
      {model.startsWith("google/gemini-") && (
        <p className="text-xs text-muted-foreground">
          <T>
            Gemini may generate billable replies. Listen discards them and estimates missing speech
            timestamps.
          </T>
        </p>
      )}
      {failed && (
        <p role="alert" className="text-xs">
          <T>Could not refresh models. Your selection is saved.</T>
        </p>
      )}
      {bridge.checkVoiceRoute && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={result?.code === "checking"}
          onClick={async () => {
            setResult({ id: model, code: "checking" });
            const status = await bridge.checkVoiceRoute!(model).catch(() => "network");
            setResult({ id: model, code: status });
          }}
        >
          <T>Check connection</T>
        </Button>
      )}
      {code && (
        <p role="status" className="text-xs">
          {messages[code]}
        </p>
      )}
    </div>
  );
}
export function ListenerSettings() {
  const [mode, select] = useListenerMode();
  const names = useModeNames();
  const [provider, setProvider] = useLiveProvider();
  const direct = mode === "live" && provider === "openai";
  return (
    <div className="space-y-3 text-sm">
      <div className="flex flex-wrap gap-1">
        {modes.map((id) => (
          <Button
            key={id}
            type="button"
            size="sm"
            variant={mode === id ? "default" : "outline"}
            aria-pressed={mode === id}
            onClick={() => select(id)}
          >
            {names[id]}
          </Button>
        ))}
      </div>
      {mode === "live" && window.desktopBridge?.appleSpeech?.supportsOpenAiLive && (
        <div className="flex gap-1">
          {(["openrouter", "openai"] as const).map((id) => (
            <Button
              key={id}
              type="button"
              size="sm"
              variant={provider === id ? "default" : "outline"}
              aria-pressed={provider === id}
              onClick={() => setProvider(id)}
            >
              {id === "openai" ? "OpenAI" : "OpenRouter"}
            </Button>
          ))}
        </div>
      )}
      {mode !== "local" && !direct && <ModelPicker key={mode} live={mode === "live"} />}
      <p className="text-muted-foreground leading-relaxed">
        {mode === "local" ? (
          <T>
            Apple Speech transcribes on this Mac. Open Transcript and press Send to share a segment
            with this thread.
          </T>
        ) : direct ? (
          <T>
            Audio goes directly to OpenAI (gpt-live-1.2). Set OPENAI_API_KEY for the desktop app.
            Delegated requests go to this thread.
          </T>
        ) : mode === "realtime" ? (
          <T>
            OpenRouter streams audio to the selected model for turn detection. Apple Speech
            transcribes on this Mac. Open Transcript and press Send to share a segment with this
            thread.
          </T>
        ) : (
          <T>
            OpenRouter streams audio to the selected model. Delegated requests go directly to this
            thread.
          </T>
        )}
      </p>
      <p className="text-xs text-muted-foreground">
        <T>
          Applies to your next recording on this device. Connected time includes silence. Notes only
          stays on this Mac.
        </T>
      </p>
    </div>
  );
}
