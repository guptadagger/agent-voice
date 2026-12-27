import { MissingLiveKey, liveSegments, type LiveUpdate } from "./liveSegments";
import { realtimeSegments } from "./realtimeSegments";
import { msg } from "gt-react";
import { mSource as m } from "gt-react";
import { chooseRecordingMicrophone } from "./browserMicrophones";
import { createBrowserPcmCapture } from "./browserPcmCapture";
import { readAppleSpeechLocales, resolveAppleSpeechLocale } from "./appleSpeech";
import { segmentAudio } from "./passiveListener";
import { bindAudioGrant } from "./voiceConsent";
import { readAloudController } from "./readAloud";
import * as Schema from "effect/Schema";

const isMissingLiveKey = Schema.is(MissingLiveKey);

export async function listenOnMac(options: {
  realtime?: boolean;
  voiceModel?: string;
  liveProvider?: "openai";
  live?: LiveUpdate;
  scoreTurn: ((pcm: Uint8Array) => Promise<number | null>) | undefined;
  grantId: string | null;
  language: string;
  signal: AbortSignal;
  level: (level: number) => void;
  fail: (message: string) => void;
  segment: (text: string, at: number, incomplete: boolean, playback: boolean) => Promise<void>;
}) {
  const apple = window.desktopBridge?.appleSpeech;
  if (!apple) throw new Error(m(msg("Apple Speech unavailable")));
  const signal = options.signal;
  const directLive = !!options.live && options.liveProvider === "openai";
  // The disclosed OpenAI route is authorized by the start gesture for this session.
  const consent = directLive
    ? () => !signal.aborted
    : options.grantId
      ? bindAudioGrant(options.grantId)
      : () => false;
  const locale = options.live
    ? navigator.language
    : (resolveAppleSpeechLocale(
        readAppleSpeechLocales(),
        options.language,
        window.desktopBridge?.getPreferredSystemLanguages?.() ?? [],
      ) ?? navigator.language);
  const prepared = options.live
    ? { ok: true as const, value: locale }
    : await apple.prepare(locale);
  signal.throwIfAborted();
  if (!prepared.ok || !consent()) throw new Error(m(msg("Check Apple Speech in Settings → Voice")));
  let pending = Promise.resolve();
  let playbackUntil = 0;
  let playback = false;
  let backlog = 0;
  const emit = (pcm: Uint8Array, continuing: boolean) => {
    const at = Date.now() - Math.round(pcm.byteLength / 64);
    const echo = playback;
    playback = Date.now() < playbackUntil;
    backlog++;
    if (backlog === 10)
      options.fail(m(msg("Transcription fell behind. Stopped to preserve the remaining audio.")));
    pending = pending
      .then(async () => {
        if (!consent()) return;
        const result = await apple.transcribe({ locale: prepared.value, pcm });
        if (!result.ok)
          throw new Error(m(msg("Apple Speech failed on a segment. Check the transcript.")));
        const text = result.value.trim();
        if (!text || !consent()) return;
        const score =
          continuing || echo
            ? null
            : await options.scoreTurn?.(pcm.slice(-512000)).catch(() => null);
        if (consent())
          await options.segment(text, at, continuing || (score != null && score < 0.8), echo);
      })
      .catch((error: unknown) =>
        options.fail(error instanceof Error ? error.message : m(msg("Transcription failed"))),
      )
      .finally(() => {
        backlog--;
      });
  };
  let segments: ReturnType<typeof segmentAudio> | Awaited<ReturnType<typeof realtimeSegments>>;
  if (options.live) {
    const unavailable = directLive
      ? m(
          msg(
            "GPT-Live could not connect to OpenAI. Check your API key, billing, and model access.",
          ),
        )
      : m(
          msg(
            "GPT-Live could not connect through OpenRouter. Use Check connection in Voice settings.",
          ),
        );
    if (directLive && !apple.supportsOpenAiLive) throw new Error(unavailable);
    if (!apple.liveVoice) throw new Error(unavailable);
    segments = await liveSegments(
      (command) =>
        apple.liveVoice!({
          ...command,
          ...(directLive && command.action === "open" ? { provider: "openai" as const } : {}),
          ...(options.voiceModel && command.action === "open" ? { model: options.voiceModel } : {}),
        }),
      options.live,
      () => options.fail(unavailable),
      () => consent() && !signal.aborted,
    ).catch((error) => {
      if (isMissingLiveKey(error)) {
        if (directLive)
          throw new Error(
            m(msg("Set OPENAI_API_KEY for the desktop app to use GPT-Live directly.")),
          );
        throw new Error(
          m(
            msg(
              "GPT-Live needs an OpenRouter API key. Check the voice key in Mac Keychain or select Local to use your Codex login.",
            ),
          ),
        );
      }
      throw new Error(unavailable);
    });
  } else if (options.realtime) {
    const unavailable = m(
      msg("Realtime unavailable. Use Check connection in Voice settings or select Local."),
    );
    if (!apple.realtimeTurn) throw new Error(unavailable);
    segments = await realtimeSegments(
      (command) =>
        apple.realtimeTurn!({
          ...command,
          ...(options.voiceModel && command.action === "open" ? { model: options.voiceModel } : {}),
        }),
      emit,
      () => options.fail(unavailable),
      () => consent() && !signal.aborted,
    ).catch(() => {
      throw new Error(unavailable);
    });
  } else segments = segmentAudio(emit);
  const capture = createBrowserPcmCapture(
    {
      realtime: options.realtime === true,
      getMicrophoneId: chooseRecordingMicrophone,
      onLevel: options.level,
      onError: (failure) => options.fail(failure.message),
    },
    async () => ({
      locale: prepared.value,
      transcribe: async () => "",
      streaming: {
        feed(chunk) {
          if (!consent()) {
            options.fail(m(msg("Voice permission changed")));
            return;
          }
          if (
            window.speechSynthesis.speaking ||
            readAloudController.getSnapshot().status === "playing"
          )
            playbackUntil = Date.now() + 1200;
          if (Date.now() < playbackUntil) playback = true;
          segments.feed(
            options.live && Date.now() < playbackUntil ? new Float32Array(chunk.length) : chunk,
          );
        },
        finish: async () => "",
      },
    }),
  );
  try {
    await capture.transcriber.prepare({ signal });
    await capture.recorder.prepareToRecordAsync();
    signal.throwIfAborted();
    capture.recorder.record();
  } catch (error) {
    capture.cancelRecording();
    await segments.finish();
    throw error;
  }
  return async () => {
    try {
      await capture.recorder.stop();
    } finally {
      await segments.finish();
      await pending;
    }
  };
}
