import type { VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { speechModelDownloadPercent } from "@t3tools/shared/speech";
import { mSource, msg, useGT, useMessages } from "gt-react";
import { MicIcon, XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState, useRef, type PointerEvent } from "react";

import { endsWithSendCue, endsWithSendNow, stripSendCue } from "~/speech/voiceTurn";
import { VoiceInputErrorPill } from "./VoiceInputErrorPill";
import { VoiceLevelLine } from "./VoiceLevelLine";
import { VOICE_LEVEL_PILL_METER, VOICE_LEVEL_PILL_SURFACE, VoiceInputPill } from "./VoiceInputPill";
import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { useVoiceTranscriptionDestination } from "~/speech/useEnvironmentSpeechInput";
import {
  IDLE_VOICE_STATE,
  SILENT_LEVEL_HISTORY,
  useRetainedVoiceInputSession,
  useVoiceInputSessionActivity,
  useVoiceInputSessionSnapshot,
} from "~/speech/voiceInputSession";
import { useStableCallback } from "~/hooks/useStableCallback";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

type DownloadProgress = { downloaded: number; total: number } | null;

const keepFocus = (event: PointerEvent) => event.preventDefault();

/** One short status line per phase; also mirrored into the preview annotation editor. */
export function resolveSpeechPresentation(
  state: VoiceInputState,
  progress: DownloadProgress,
  resolve: MessageResolver = mSource,
): { status: string | null; active: boolean } {
  switch (state.phase) {
    case "idle":
      return { status: null, active: false };
    case "error":
      return { status: state.error ?? resolve(msg("Voice input failed")), active: false };
    case "preparing":
      return {
        status: progress
          ? resolve(
              msg`Downloading model ${{
                percent: speechModelDownloadPercent(
                  progress.downloaded,
                  Math.max(1, progress.total),
                ),
              }}%`,
            )
          : resolve(msg("Starting…")),
        active: true,
      };
    case "recording":
      return {
        status: resolve(msg({ context: "voice input status" })`Recording`),
        active: true,
      };
    case "transcribing":
      return { status: resolve(msg("Transcribing…")), active: true };
    case "post-processing":
      return { status: resolve(msg("Cleaning up…")), active: true };
  }
}

/** The recording-stop square, the same shape as the composer's Interrupt glyph. */
export function StopGlyph() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="currentColor"
      aria-hidden="true"
      className="size-3 text-destructive"
    >
      <rect x="2" y="2" width="8" height="8" rx="1.5" />
    </svg>
  );
}

type SpeechControlsProps = {
  state: VoiceInputState;
  rawAudio?: boolean | undefined;
  shortcutLabel?: string | null | undefined;
  disabled?: boolean | undefined;
  /** Compact matches the `xs` buttons beside text-field editors. */
  size?: "default" | "compact" | undefined;
  /**
   * Errors, a model download and transcript cleanup report in `ComposerSpeechNotice`, floating
   * beside this control, so the control keeps one size in every state: the size of the Send
   * button it sits next to.
   */
  floatingStatus?: boolean | undefined;
  /** A first-use model download in progress: the mic waits as a spinner until it ends. */
  download?: DownloadProgress | undefined;
  onStart(): void;
  onStop(): void;
  /** Called when the pointer or focus reaches the idle mic, so the model loads before a press. */
  onPrewarm?: (() => void) | undefined;
};

/**
 * The one dictation control: a mic that becomes Stop while it records and a spinner while
 * dictation starts or the transcript is on its way. It never moves or grows.
 */
function ComposerSpeechButton(props: SpeechControlsProps) {
  const gt = useGT();
  const m = useMessages();
  const { phase } = props.state;
  if (phase === "error" && !props.floatingStatus) return null;
  const download = props.rawAudio ? null : (props.download ?? null);
  const recording = phase === "recording";
  // With its notice floating, a failed dictation leaves the mic ready to record again.
  const idle = (phase === "idle" || phase === "error") && download === null;
  // A failed transcription keeps its audio, so the next press retries it instead of recording.
  const retries =
    !props.rawAudio && phase === "error" && props.state.errorCode === "transcription-failed";
  const label = idle
    ? retries
      ? gt`Retry transcription`
      : props.rawAudio
        ? gt`Record audio`
        : gt`Start voice input`
    : recording
      ? gt`Stop voice input`
      : phase === "transcribing" && props.rawAudio
        ? gt`Saving…`
        : (resolveSpeechPresentation(
            download ? { ...props.state, phase: "preparing" } : props.state,
            download,
            m,
          ).status ?? "");
  const showsShortcut = (idle || recording) && props.shortcutLabel;
  const onClick = () => {
    if (recording) props.onStop();
    else if (idle && !props.disabled) props.onStart();
  };

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size={
            props.size === "compact" ? "icon-xs" : props.floatingStatus ? "icon-pill" : "icon-sm"
          }
          variant={recording ? "secondary" : "ghost"}
          aria-label={label}
          aria-busy={!idle && !recording ? true : undefined}
          aria-disabled={!idle && !recording ? true : undefined}
          disabled={idle && props.disabled}
          onPointerDown={keepFocus}
          onPointerEnter={idle ? props.onPrewarm : undefined}
          onFocus={idle ? props.onPrewarm : undefined}
          onClick={onClick}
          className="shrink-0"
        />
      }
      label={
        <>
          <div>
            {label}
            {showsShortcut ? ` (${props.shortcutLabel})` : ""}
          </div>
          {recording ? <div>{gt`Esc discards the recording`}</div> : null}
        </>
      }
    >
      {idle ? <MicIcon /> : recording ? <StopGlyph /> : <Spinner aria-hidden size="sm" />}
    </SharedTooltipTrigger>
  );
}

/** Every dictation state for one editor: the mic, its error, and Skip while a transcript is cleaned up. */
export function ComposerSpeechControls(
  props: SpeechControlsProps & { onCancel(): void; onSkipPostProcessing(): void },
) {
  const gt = useGT();
  // With a floating status, ComposerSpeechNotice shows (and clears) the note instead.
  const heardNothing = useQuietNoSpeech(
    props.floatingStatus ? IDLE_VOICE_STATE : props.state,
    props.onCancel,
  );
  if (props.floatingStatus) return <ComposerSpeechButton {...props} />;
  if (heardNothing) {
    return (
      <VoiceInputPill size={props.size}>
        <span role="status" className="px-3 text-sm text-muted-foreground">
          {gt`No speech heard`}
        </span>
      </VoiceInputPill>
    );
  }
  if (props.state.phase === "error") {
    return (
      <VoiceInputErrorPill
        size={props.size}
        error={props.state.error}
        errorAction={props.state.errorAction}
        errorCode={props.state.errorCode}
        disabled={props.disabled ?? false}
        cancelShortcutLabel="Esc"
        onRetry={props.onStart}
        onDismiss={props.onCancel}
      />
    );
  }
  return (
    <>
      {props.state.phase !== "post-processing" ? null : (
        <Button
          type="button"
          size={props.size === "compact" ? "xs-pill" : "sm-pill"}
          variant="ghost"
          onPointerDown={keepFocus}
          onClick={props.onSkipPostProcessing}
          className="shrink-0"
        >
          {gt({ context: "verb, skips cleaning up the transcript" })`Skip`}
        </Button>
      )}
      <ComposerSpeechButton {...props} />
    </>
  );
}

/** A first-use model download, reported where the mic sits until dictation can start. */
function ComposerSpeechDownload(props: {
  progress: NonNullable<DownloadProgress>;
  onCancel(): void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { status } = resolveSpeechPresentation(
    { phase: "preparing", error: null, errorAction: null },
    props.progress,
    m,
  );
  return (
    <VoiceInputPill>
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="icon-sm-pill"
            variant="ghost"
            aria-label={gt`Cancel download`}
            onPointerDown={keepFocus}
            onClick={props.onCancel}
            className="shrink-0"
          />
        }
        label={gt`Cancel download`}
      >
        <XIcon />
      </SharedTooltipTrigger>
      <div role="status" className="flex min-w-0 items-center gap-2 pe-2.5">
        <Spinner aria-hidden size="sm" tone="muted" className="shrink-0" />
        <span className="min-w-0 truncate text-sm text-muted-foreground">{status}</span>
      </div>
    </VoiceInputPill>
  );
}

// pcmWorklet emits one level every 50 ms. Count captured audio, so a suspended
// microphone or a stalled renderer cannot run down the clock on its own.
const LEVELS_PER_SECOND = 20;
const PAUSE_SECONDS = 10;

export function ComposerAutoVoice(props: {
  ownerKey: string;
  disabled: boolean;
  readyToListen: boolean;
  start: () => Promise<void>;
  send: (text: string) => boolean;
}) {
  const gt = useGT();
  const { session } = useRetainedVoiceInputSession(useVoiceTranscriptionDestination());
  const snapshot = useVoiceInputSessionSnapshot(session);
  const canAttach =
    snapshot.state.phase === "recording" &&
    snapshot.target?.ownerKey === props.ownerKey &&
    !snapshot.draftHadText;
  const [remaining, setRemaining] = useState<number | null>(null);
  const [resume, setResume] = useState<(() => Promise<void>) | null>(null);
  const [heardWords, setHeardWords] = useState(false);
  const [turnStatus, setTurnStatus] = useState<string | null>(null);
  const active = remaining !== null;
  const running = useRef<AbortController | null>(null);
  const send = useStableCallback(props.send);
  const ready = useStableCallback(() => !props.disabled && props.readyToListen);
  const start = useStableCallback(props.start);

  function toggle() {
    if (running.current) {
      running.current.abort();
      return;
    }
    if (!session || !ready() || (session.state.phase !== "idle" && !canAttach)) return;
    const controller = new AbortController();
    running.current = controller;
    const { signal } = controller;
    const owner = props.ownerKey;
    let generation = 0;
    let pauseSeconds = PAUSE_SECONDS;
    let confirmed = false;
    let cue = false;
    let quiet = 0;
    let voiced = 0;
    let peak = 0;
    let lastLevel = 0;
    let lastText = "";
    let restarting = false;
    let timer: number | undefined;
    const listen = async () => {
      if (signal.aborted) return;
      if (!ready() || session.state.phase !== "idle") return controller.abort();
      generation++;
      pauseSeconds = PAUSE_SECONDS;
      confirmed = cue = false;
      quiet = voiced = lastLevel = peak = 0;
      lastText = "";
      setHeardWords(false);
      setTurnStatus(null);
      window.clearTimeout(timer);
      setResume(null);
      restarting = false;
      setRemaining(0);
      await start();
      if (
        !signal.aborted &&
        (session.ownerKey !== owner || session.getSnapshot().state.phase !== "recording")
      )
        controller.abort();
    };
    const finish = (explicit: boolean) => {
      setRemaining(0);
      if (
        !ready() ||
        !session.queueSubmission(
          owner,
          (text) => {
            restarting = true;
            // If the final transcript revised away a suspected cue, keep it for review.
            if (
              signal.aborted ||
              (explicit && !confirmed) ||
              (text.trim() && !send(text)) ||
              signal.aborted
            )
              return controller.abort();
            timer = window.setTimeout(() => controller.abort(), 10_000);
            setResume(() => listen);
          },
          (text) => {
            confirmed = endsWithSendCue(text);
            return confirmed ? stripSendCue(text) : text;
          },
        )
      )
        controller.abort();
    };
    const unsubscribeText = session.subscribeTranscript((text) => {
      if (signal.aborted || session.ownerKey !== owner || session.state.phase !== "recording")
        return;
      if (text === lastText) return;
      lastText = text;
      cue = endsWithSendCue(text);
      if (!text) return;
      setHeardWords(true);
      if (endsWithSendNow(text) || (cue && quiet >= 8)) return finish(true);
      // A quiet speaker can produce words below the meter threshold. Treat a
      // revision as speech and invalidate any score for the previous pause.
      voiced = Math.max(4, voiced + 1);
      quiet = 0;
      pauseSeconds = PAUSE_SECONDS;
      setRemaining(0);
      setTurnStatus(null);
    });
    const unsubscribe = session.subscribeActivity(() => {
      if (signal.aborted || session.ownerKey !== owner || session.state.phase !== "recording")
        return;
      const { levels, level } = session.getActivity();
      if (levels !== lastLevel) {
        lastLevel = levels;
        // A loud utterance can leave the microphone floor just above 0.04.
        // Limit the adjustment so softer follow-up speech still resets the timer.
        peak = Math.max(peak, level);
        if (level >= Math.min(0.06, Math.max(0.04, peak * 0.1))) {
          voiced++;
          if (quiet) {
            setTurnStatus(null);
            setRemaining(0);
            cue = false;
          }
          quiet = 0;
          pauseSeconds = PAUSE_SECONDS;
          return;
        }
        if (voiced < 4) return;
        quiet++;
        if (quiet === LEVELS_PER_SECOND) {
          const atVoice = voiced;
          const capture = generation;
          void session
            .scoreTurn()
            .catch(() => null)
            .then((score) => {
              if (
                signal.aborted ||
                generation !== capture ||
                voiced !== atVoice ||
                session.state.phase !== "recording"
              )
                return;
              if (score === null) {
                setTurnStatus(gt`Smart Turn unavailable. Using the 10-second timer.`);
                return;
              }
              setTurnStatus(
                score < 0.8
                  ? gt`Smart Turn detected an unfinished thought. Waiting 18 seconds.`
                  : gt`Smart Turn detected a complete thought. Waiting 10 seconds.`,
              );
              // A confident ending still gets the full correction window.
              if (score < 0.8) {
                pauseSeconds = 18;
                setRemaining(Math.ceil(pauseSeconds - quiet / LEVELS_PER_SECOND));
              }
            });
        }
      } else return;
      if (voiced < 4) return;
      if (cue && quiet >= 8) return finish(true);
      if (quiet >= pauseSeconds * LEVELS_PER_SECOND) return finish(false);
      if (quiet && quiet % LEVELS_PER_SECOND === 0)
        setRemaining(pauseSeconds - quiet / LEVELS_PER_SECOND);
    });
    const unsubscribeState = session.subscribe(() => {
      // A manual Stop, Escape or error ends the loop. Submission callbacks run
      // synchronously just after the idle notification.
      if (session.state.phase === "idle" || session.state.phase === "error") {
        queueMicrotask(() => {
          if (!restarting && (session.state.phase === "idle" || session.state.phase === "error"))
            controller.abort();
        });
      }
    });
    signal.addEventListener(
      "abort",
      () => {
        running.current = null;
        unsubscribe();
        unsubscribeState();
        unsubscribeText();
        window.clearTimeout(timer);
        setResume(null);
        setRemaining(null);
        if (session.ownerKey !== owner) return;
        if (session.state.phase === "recording") void session.stop();
        else if (session.state.phase === "preparing") session.cancel();
      },
      { once: true },
    );
    if (canAttach) {
      // Preserve the existing recording. Only new preview events may issue a command.
      const activity = session.getActivity();
      lastLevel = activity.levels;
      lastText = activity.preview
        ? (activity.preview.committed + activity.preview.tentative).trim()
        : "";
      setHeardWords(!!lastText);
      if (lastText) voiced = 4;
      setTurnStatus(null);
      setRemaining(0);
    } else {
      void listen();
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resume capture once the dispatched draft clears
  useEffect(() => {
    if (!resume || props.disabled || !props.readyToListen) return;
    const timer = window.setTimeout(() => void resume(), 0);
    return () => window.clearTimeout(timer);
  }, [resume, props.disabled, props.readyToListen]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disarm the microphone when the owning composer leaves
  useEffect(() => {
    if (!session) return;
    return () => running.current?.abort();
  }, [session]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- losing permission or changing thread must disarm auto-send
  useEffect(() => {
    if (props.disabled) running.current?.abort();
  }, [props.disabled]);
  if (!session) return null;
  return (
    <Button
      type="button"
      size="xs"
      variant={active ? "default" : "ghost"}
      aria-pressed={active}
      title={
        active
          ? [turnStatus, gt`Stop automatic sending and keep the current draft`]
              .filter(Boolean)
              .join(" ")
          : gt`Say “send” as a separate sentence, or end with “send now”, “over”, “Roger” or “ten-four” to send, or pause for 10–18 seconds`
      }
      disabled={
        !active &&
        (props.disabled || !props.readyToListen || (snapshot.state.phase !== "idle" && !canAttach))
      }
      onPointerDown={keepFocus}
      onClick={toggle}
    >
      {resume
        ? gt`Resuming…`
        : remaining
          ? gt`Send in ${{ seconds: remaining }}s`
          : active
            ? snapshot.state.phase === "transcribing"
              ? gt`Finalizing…`
              : heardWords
                ? gt`Auto on · Hearing words`
                : gt`Auto on`
            : gt`Auto`}
    </Button>
  );
}

export function ComposerDictationPreview({ ownerKey }: { ownerKey: string }) {
  const { session } = useRetainedVoiceInputSession(useVoiceTranscriptionDestination());
  const preview = useVoiceInputSessionActivity(session, ownerKey, (activity) => activity.preview);
  const text = preview ? (preview.committed + preview.tentative).trim() : "";
  if (!text) return null;
  return (
    <div
      data-chat-composer-voice-preview="true"
      className="max-h-28 overflow-y-auto px-1 pb-2 text-sm text-muted-foreground wrap-anywhere"
    >
      {text.length > 200 ? "…" + text.slice(-200) : text}
    </div>
  );
}

/**
 * While a draft records, a full row of level bars stands in for its text. It subscribes to the
 * level itself, so the editor around it does not re-render many times a second.
 */
export function ComposerDictationLevel(props: {
  ownerKey: string;
  live: boolean;
  /**
   * `row` fills an empty draft; `pill` is the capsule's meter that floats above the editor.
   * `compact` shares the controls row.
   */
  size?: "row" | "pill" | "compact";
}) {
  const { session } = useRetainedVoiceInputSession(useVoiceTranscriptionDestination());
  const { target } = useVoiceInputSessionSnapshot(session);
  const owns = session !== null && target?.ownerKey === props.ownerKey;
  // After Stop the bars hold their last shape, dimmed, until the transcript takes their place.
  return (
    <VoiceLevelLine
      subscribe={owns ? session.subscribeLevel : undefined}
      history={session?.getLevelHistory() ?? SILENT_LEVEL_HISTORY}
      fadeEdges={props.size === "pill" ? "symmetric" : true}
      className={cn(
        "text-foreground",
        props.size === "pill"
          ? cn(VOICE_LEVEL_PILL_METER, "mx-0.5 w-48")
          : props.size === "compact"
            ? "h-5 min-w-6 flex-1"
            : "h-8 w-full",
        !props.live && "opacity-50",
      )}
    />
  );
}

export function ComposerDictationLevelPill(props: { ownerKey: string; live: boolean }) {
  return (
    <div
      className={cn(
        VOICE_LEVEL_PILL_SURFACE,
        "flex h-8 items-center rounded-full px-0.75",
        // Rises into place from the composer below it.
        "origin-bottom transition-[opacity,translate,scale] duration-260 ease-out starting:translate-y-[3px] starting:scale-94 starting:opacity-0 motion-reduce:transition-none",
      )}
    >
      <ComposerDictationLevel size="pill" ownerKey={props.ownerKey} live={props.live} />
    </div>
  );
}

/**
 * Silence is not a failure: its note is quiet and clears itself. True while `state` is that note,
 * which `onDismiss` ends after a moment.
 */
export function useQuietNoSpeech(state: VoiceInputState, onDismiss: () => void): boolean {
  const heardNothing = state.phase === "error" && state.errorCode === "no-speech";
  const dismiss = useEffectEvent(onDismiss);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer clears the "no speech" note
  useEffect(() => {
    if (!heardNothing) return;
    const timer = window.setTimeout(dismiss, 2_500);
    return () => window.clearTimeout(timer);
  }, [heardNothing]);
  return heardNothing;
}

/**
 * What dictation has to say while its control stays put: a failure and how to recover, a model
 * download with its cancel, or transcript cleanup with Skip. Null when there is nothing to say.
 */
export function ComposerSpeechNotice(props: {
  state: VoiceInputState;
  download: DownloadProgress;
  disabled?: boolean;
  onStart(): void;
  onCancel(): void;
  onCancelDownload(): void;
  onSkipPostProcessing(): void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { phase } = props.state;
  const heardNothing = useQuietNoSpeech(props.state, props.onCancel);

  const content =
    phase === "idle" && props.download ? (
      <ComposerSpeechDownload progress={props.download} onCancel={props.onCancelDownload} />
    ) : heardNothing ? (
      <VoiceInputPill>
        <span role="status" className="px-3 text-sm text-muted-foreground">
          {gt`No speech heard`}
        </span>
      </VoiceInputPill>
    ) : phase === "error" ? (
      <VoiceInputErrorPill
        error={props.state.error}
        errorAction={props.state.errorAction}
        errorCode={props.state.errorCode}
        disabled={props.disabled ?? false}
        cancelShortcutLabel="Esc"
        onRetry={props.onStart}
        onDismiss={props.onCancel}
      />
    ) : phase === "post-processing" ? (
      <VoiceInputPill>
        <div role="status" className="flex min-w-0 items-center gap-2 ps-3">
          <Spinner aria-hidden size="sm" tone="muted" className="shrink-0" />
          <span className="min-w-0 truncate text-sm text-muted-foreground">
            {resolveSpeechPresentation(props.state, null, m).status}
          </span>
        </div>
        <Button
          type="button"
          size="sm-pill"
          variant="ghost"
          onPointerDown={keepFocus}
          onClick={props.onSkipPostProcessing}
          className="shrink-0"
        >
          {gt({ context: "verb, skips cleaning up the transcript" })`Skip`}
        </Button>
      </VoiceInputPill>
    ) : null;
  // The capsules are translucent; this backs them so text under the notice does not show through.
  return content ? (
    <div className="absolute end-0 bottom-full z-20 mb-2 w-max max-w-[min(22rem,100%)] rounded-full bg-popover shadow-lg">
      {content}
    </div>
  ) : null;
}
