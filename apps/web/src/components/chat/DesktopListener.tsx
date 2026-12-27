import { useNavigate } from "@tanstack/react-router";
import { AudioLinesIcon, NotebookPenIcon, SettingsIcon, FileTextIcon } from "lucide-react";
import {
  Dialog,
  DialogClose,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogPanel,
} from "../ui/dialog";
import { Popover, PopoverTrigger, PopoverPopup } from "../ui/popover";
import {
  useListenerModel,
  ListenerSettings,
  useListenerMode,
  useLiveProvider,
  useModeNames,
} from "../settings/ListenerSettings";
import { T, useGT } from "gt-react";
import { randomUUID } from "~/lib/utils";
import { useEffect, useRef, useState } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useVoiceTranscriptionDestination } from "~/speech/useEnvironmentSpeechInput";
import { listenOnMac } from "~/speech/listenOnMac";
import { openJournal, type Entry } from "~/speech/passiveListener";
import { createVoiceJournal } from "~/speech/voiceJournal";
import { VoiceLevelLine } from "./VoiceLevelLine";
import { Button } from "../ui/button";

type ListenerProps = {
  owner: string;
  language: string;
  isDraft?: boolean;
  disabled: boolean;
  active: boolean;
  onActive: (active: boolean) => void;
  send: (row: Entry) => Promise<boolean>;
};
export function DesktopListener(props: ListenerProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const destination = useVoiceTranscriptionDestination();
  const [mode] = useListenerMode();
  const [provider] = useLiveProvider();
  const apple = window.desktopBridge?.appleSpeech;
  const directLive =
    mode === "live" && provider === "openai" && apple?.supportsOpenAiLive && apple.liveVoice;
  const localGrantId = destination.onDevice ? destination.grantId : null;
  if (!directLive && !apple?.prepare) return null;
  if (!directLive && !localGrantId) {
    return (
      <Button
        type="button"
        size="xs"
        variant="ghost"
        onClick={() =>
          void navigate({ to: "/settings/voice", hash: "voice-transcription-destination" })
        }
      >
        {gt`Listen`}
      </Button>
    );
  }
  return (
    <VoiceJournalPanel {...props} grantId={localGrantId} capture={listenOnMac} key={localGrantId} />
  );
}

export function VoiceJournalPanel(
  props: ListenerProps & { grantId: string | null; capture: typeof listenOnMac },
) {
  const gt = useGT();
  const labels = {
    saved: gt`Saved`,
    thinking: gt`Waiting for speech`,
    note: gt`Note`,
    idea: gt`Idea`,
    review: gt`Review`,
    sending: gt`Sending`,
    sent: gt`Sent`,
    read: gt`Read`,
    revised: gt`Revised`,
    continued: gt`Continued`,
    "check thread": gt`Check thread`,
  };
  const phases = {
    Off: gt`Off`,
    Starting: gt`Starting`,
    Listening: gt`Listening`,
    Saving: gt`Saving`,
  };
  const [open, setOpen] = useState(false);
  const [preferred] = useListenerMode();
  const [provider] = useLiveProvider();
  const preferredRoute = preferred === "live" && provider === "openai" ? "openai" : preferred;
  const [selectedModel] = useListenerModel(preferred);
  const names = useModeNames();
  const [panel, setPanel] = useState<"settings" | "transcript" | null>(null);
  const [recording, setRecording] = useState<typeof preferredRoute | "notes">("notes");
  const mode = props.active ? recording : preferredRoute;
  const realtime = mode !== "local" && mode !== "notes";
  const [sessionId, setSessionId] = useState("");
  const [requested, setRequested] = useState(false);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [error, setError] = useState("");
  const [phase, setPhase] = useState<"Off" | "Starting" | "Listening" | "Saving">("Off");
  const [ready, setReady] = useState(false);
  const [limit, setLimit] = useState(20);
  const draw = useRef<(() => void) | null>(null);
  const subscribe = useStableCallback((listener: () => void) => {
    draw.current = listener;
    return () => {
      draw.current = null;
    };
  });
  const [history] = useState(() => new Float32Array(80));
  const journal = useRef<ReturnType<typeof createVoiceJournal> | null>(null);
  const stop = useRef<((review?: boolean) => Promise<void>) | null>(null);
  const active = useStableCallback(props.onActive);
  const send = useStableCallback(props.send);
  const fail = useStableCallback((message: string) => {
    setError(message);
    setOpen(true);
    void stop.current?.();
  });
  const unavailable = gt`Cannot open the local transcript.`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bind local storage and microphone lifetime to the selected thread
  useEffect(() => {
    if (!requested) return;
    let alive = true;
    let close = () => {};
    void openJournal(props.owner)
      .then((store) => {
        if (!alive) {
          store.close();
          return;
        }
        close = store.close;
        const instance = createVoiceJournal(store, {
          owner: props.owner,
          changed: (rows) => {
            if (alive) setEntries(rows);
          },
          error: (message) => {
            if (alive) {
              setError(message);
              setOpen(true);
            }
          },
          send,
        });
        journal.current = instance;
        setEntries([...store.entries]);
        setReady(true);
      })
      .catch(() => alive && fail(unavailable));
    return () => {
      alive = false;
      const instance = journal.current;
      journal.current = null;
      const saving = stop.current?.();
      active(false);
      void Promise.resolve(saving)
        .then(() => instance?.drain())
        .finally(close);
    };
  }, [props.owner, active, send, fail, unavailable, requested]);
  async function start(route: boolean) {
    const instance = journal.current;
    const directLive = route && mode === "openai";
    if (!instance || props.disabled || stop.current || (!directLive && !props.grantId)) return;
    setError("");
    history.fill(0);
    setRecording(route ? preferredRoute : "notes");
    setOpen(false);
    const controller = new AbortController();
    const session = randomUUID();
    setSessionId(session);
    let armed = true;
    let finish: (() => Promise<void>) | undefined;
    const allowed = () => armed && route && journal.current === instance;
    const end = async (review = false) => {
      if (!armed) return;
      armed = false;
      setPhase("Saving");
      try {
        if (finish) await finish();
        else controller.abort();
      } catch {
        setError(gt`Could not finish recording.`);
      } finally {
        stop.current = null;
        if (journal.current === instance) {
          active(false);
          setPhase("Off");
          if (review && props.isDraft && route && instance.hasUnsentTranscript(session)) {
            setOpen(false);
            setPanel("transcript");
          }
        }
      }
    };
    stop.current = end;
    active(true);
    setPhase("Starting");
    try {
      finish = await props.capture({
        ...(route && realtime && mode !== "openai" ? { voiceModel: selectedModel } : {}),
        ...(directLive ? { liveProvider: "openai" as const } : {}),
        realtime: route && realtime,
        ...(route && (mode === "live" || mode === "openai")
          ? {
              live: (id: string, text: string, at: number, delegate: boolean) =>
                instance.live(session, id, text, at, delegate, allowed),
            }
          : {}),
        scoreTurn: undefined,
        signal: controller.signal,
        grantId: props.grantId,
        language: props.language,
        level: (level) => {
          history.copyWithin(0, 1);
          history[history.length - 1] = level;
          draw.current?.();
        },
        segment: (text, at, incomplete, echo) =>
          instance.append(session, text, at, incomplete, echo, allowed, route),
        fail,
      });
      if (armed) setPhase("Listening");
      else await finish();
    } catch (cause) {
      if (armed) fail(cause instanceof Error ? cause.message : gt`Microphone unavailable`);
    }
  }

  return (
    <div className="relative flex items-center gap-1">
      <Popover
        open={open}
        onOpenChange={(value) => {
          if (value) setRequested(true);
          setOpen(value);
        }}
      >
        <PopoverTrigger render={<Button type="button" size="xs" variant="ghost" />}>
          {props.active && (
            <VoiceLevelLine
              history={history}
              subscribe={subscribe}
              className="h-4 w-12 text-success"
            />
          )}
          {props.active ? phases[phase] : gt`Listen`}
        </PopoverTrigger>
        <PopoverPopup side="top" align="end" width="sm" padding="compact">
          <div className="space-y-1">
            <div className="flex items-center justify-between px-1 text-xs text-muted-foreground">
              <span>
                {mode === "notes" ? gt`Notes only` : names[mode === "openai" ? "live" : mode]}
                {mode === "openai" ? " · OpenAI" : realtime && <T> · OpenRouter</T>}
              </span>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-label={gt`Voice settings`}
                onClick={() => {
                  setOpen(false);
                  setPanel("settings");
                }}
              >
                <SettingsIcon className="size-4" />
              </Button>
            </div>
            {!props.active && (
              <>
                {mode === "openai" && (
                  <p className="px-1 text-xs text-muted-foreground">
                    <T>Microphone audio is sent to OpenAI while listening.</T>
                  </p>
                )}
                <Button
                  className="w-full justify-start"
                  type="button"
                  size="sm"
                  disabled={!ready || props.disabled}
                  onClick={() => void start(true)}
                >
                  <AudioLinesIcon />
                  {mode === "live" || mode === "openai" ? (
                    <T>Listen &amp; route</T>
                  ) : (
                    <T>Listen &amp; review</T>
                  )}
                </Button>
                {props.grantId && (
                  <Button
                    className="w-full justify-start"
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={!ready || props.disabled}
                    onClick={() => void start(false)}
                  >
                    <NotebookPenIcon />
                    <T>Notes only</T>
                  </Button>
                )}
              </>
            )}
            <Button
              className="w-full justify-start"
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setOpen(false);
                setPanel("transcript");
              }}
            >
              <FileTextIcon />
              <T>Transcript</T>
              {entries.some((row) => row.status === "review" || row.status === "check thread") && (
                <span aria-hidden className="ms-auto size-1.5 rounded-full bg-primary" />
              )}
            </Button>
            {error && (
              <p role="alert" className="p-1 text-xs whitespace-normal text-destructive">
                {error}
              </p>
            )}
          </div>
        </PopoverPopup>
      </Popover>
      {props.active && (
        <Button type="button" size="xs" variant="ghost" onClick={() => void stop.current?.(true)}>
          <T>Stop</T>
        </Button>
      )}
      <Dialog
        open={panel !== null}
        onOpenChange={(value) => {
          if (!value) setPanel(null);
        }}
      >
        <DialogPopup showCloseButton={false} className="sm:max-w-xl">
          <DialogHeader className="flex-row items-center justify-between">
            <DialogTitle>{panel === "settings" ? gt`Voice settings` : gt`Transcript`}</DialogTitle>
            <DialogClose render={<Button type="button" size="sm" variant="ghost" />}>
              <T>Close</T>
            </DialogClose>
          </DialogHeader>
          <DialogPanel>
            {panel === "settings" ? (
              <ListenerSettings />
            ) : (
              <>
                <div className="text-sm whitespace-normal">
                  {!entries.length && (
                    <p className="py-8 text-center text-muted-foreground">
                      <T>No transcript yet for this thread.</T>
                    </p>
                  )}
                  {entries
                    .slice(-limit)
                    .reverse()
                    .map((row) => (
                      <div className="border-b py-4 last:border-0" key={row.id}>
                        <div className="flex items-center gap-2 text-xs text-muted-foreground">
                          <time>{new Date(row.at).toLocaleTimeString()}</time>
                          <strong>
                            {row.status === "thinking" &&
                            (!props.active || row.session !== sessionId || row !== entries.at(-1))
                              ? labels.review
                              : labels[row.status]}
                          </strong>
                          {["review", "idea", "thinking", "saved"].includes(row.status) &&
                            (!props.active ||
                              row.status === "review" ||
                              (row.status === "thinking" &&
                                row === entries.at(-1) &&
                                row.session === sessionId)) && (
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                disabled={props.disabled}
                                onClick={() =>
                                  void journal.current
                                    ?.run(row, () => journal.current !== null, props.active)
                                    .catch(() => fail(gt`Check the thread before retrying.`))
                                }
                              >
                                <T>Send</T>
                              </Button>
                            )}
                        </div>
                        <p className="my-1 select-text wrap-anywhere leading-relaxed">
                          {row.request}
                        </p>
                        {row.decisionMs !== undefined && (
                          <p className="text-xs text-muted-foreground">
                            {row.live ? <T>GPT-Live · </T> : null}
                            {row.model} · {row.decisionMs} ms
                          </p>
                        )}
                        {row.status === "thinking" && (
                          <p className="text-xs text-muted-foreground">
                            {row.reason}{" "}
                            {props.active &&
                              row.session === sessionId &&
                              row === entries.at(-1) &&
                              gt`Keep speaking or press Send.`}
                          </p>
                        )}
                        {row.status === "review" && (
                          <p className="text-xs text-muted-foreground">
                            {row.reason ?? gt`Held for review. What should I do with this?`}
                          </p>
                        )}
                      </div>
                    ))}
                  {entries.length > limit && (
                    <Button type="button" size="xs" onClick={() => setLimit(limit + 50)}>
                      <T>Older entries</T>
                    </Button>
                  )}
                </div>
                {entries.length > 0 && !props.active && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      if (window.confirm(gt`Delete this thread’s local voice journal?`))
                        void journal.current
                          ?.clear()
                          .catch(() => fail(gt`Could not clear the journal.`));
                    }}
                  >
                    <T>Clear journal</T>
                  </Button>
                )}
              </>
            )}
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
