import * as Config from "effect/Config";
import * as Redacted from "effect/Redacted";
import {
  DesktopAppleSpeechResultSchema,
  DesktopAppleSpeechTranscribeInputSchema,
} from "@t3tools/contracts/ipc";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as AppleSpeech from "../../speech/AppleSpeech.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { intentPrompt } from "../../speech/intent.ts";
import * as VoiceModels from "../../speech/voiceModels.ts";
import { live } from "../../speech/live.ts";
import { realtime } from "../../speech/realtime.ts";
import { createGeminiDuplexSession } from "../../speech/geminiDuplex.ts";

const liveKeychain = Effect.fn("liveKeychain")(
  function* (service: string, account: string) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(
        "/usr/bin/security",
        ["find-generic-password", "-s", service, "-a", account, "-w"],
        { stderr: "ignore" },
      ),
    );
    const key = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString);
    return Number(yield* child.exitCode) === 0 ? key.trim() : "";
  },
  Effect.scoped,
  Effect.orElseSucceed(() => ""),
);

const voiceKey = Effect.gen(function* () {
  // Older Dev builds asked users to save the voice key under this label.
  const configured = yield* Config.Redacted("OPENROUTER_API_KEY").pipe(
    Config.withDefault(Redacted.make("")),
  );
  const saved =
    Redacted.value(configured).trim() || (yield* liveKeychain("T3 Code Dev OpenAI", "openai"));
  return saved.startsWith("sk-or-") ? saved : yield* liveKeychain("T3 Code Dev Jev", "openrouter");
});

const openAiVoiceKey = Effect.gen(function* () {
  const configured = yield* Config.Redacted("OPENAI_API_KEY").pipe(
    Config.withDefault(Redacted.make("")),
  );
  return (
    Redacted.value(configured).trim() ||
    (yield* liveKeychain("T3 Code Dev GPT-Live", "openai")) ||
    (yield* liveKeychain("T3 Code Dev OpenAI", "openai"))
  );
});

const voiceModel = Schema.String.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[a-z0-9._-]+\/[a-z0-9._:-]+$/i),
);
export const geminiDuplexSession = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GEMINI_DUPLEX_SESSION_CHANNEL,
  payload: Schema.Struct({
    systemInstruction: Schema.String.check(Schema.isMaxLength(16000)),
    tools: Schema.Array(
      Schema.Struct({
        type: Schema.Literal("function"),
        name: Schema.String.check(Schema.isMaxLength(128)),
        description: Schema.String.check(Schema.isMaxLength(2000)),
        parameters: Schema.Record(Schema.String, Schema.Unknown),
      }),
    ).check(Schema.isMaxLength(16)),
  }),
  result: Schema.Union([
    Schema.Struct({ interactionId: Schema.String, authToken: Schema.String }),
    Schema.Struct({ error: Schema.String }),
  ]),
  handler: Effect.fn("desktop.ipc.geminiDuplexSession")(function* (setup) {
    const key = yield* Config.Redacted("GEMINI_API_KEY").pipe(
      Config.withDefault(Redacted.make("")),
    );
    if (!Redacted.value(key).trim()) return { error: "GEMINI_API_KEY is not set" };
    return yield* Effect.promise(() =>
      createGeminiDuplexSession(Redacted.value(key), setup).catch((error: unknown) => ({
        error: error instanceof Error ? error.message : "Gemini session setup failed",
      })),
    );
  }),
});
export const listVoiceModels = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.VOICE_MODELS_CHANNEL,
  payload: Schema.Boolean,
  result: Schema.NullOr(
    Schema.Array(
      Schema.Struct({ id: Schema.String, name: Schema.String, protocol: Schema.String }),
    ),
  ),
  handler: Effect.fn("desktop.ipc.voiceModels")(function* (refresh) {
    const env = yield* DesktopEnvironment.DesktopEnvironment;
    if (env.platform !== "darwin") return null;
    const key = yield* voiceKey;
    return yield* Effect.promise(() => VoiceModels.voiceModels(key, refresh));
  }),
});
export const checkVoiceRoute = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CHECK_VOICE_ROUTE_CHANNEL,
  payload: voiceModel,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.checkVoiceRoute")(function* (model) {
    const env = yield* DesktopEnvironment.DesktopEnvironment;
    if (env.platform !== "darwin") return "unavailable";
    const key = yield* voiceKey;
    return yield* Effect.promise(() => VoiceModels.checkVoiceRoute(key, model));
  }),
});
export const liveVoice = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LIVE_VOICE_CHANNEL,
  payload: Schema.Struct({
    id: Schema.String.check(Schema.isMaxLength(64)),
    provider: Schema.optional(Schema.Literals(["openai", "openrouter"])),
    model: Schema.optional(voiceModel),
    action: Schema.Literals(["open", "audio", "close"]),
    pcm: Schema.Uint8Array,
  }),
  result: Schema.NullOr(
    Schema.Union([
      Schema.Literal("missing-key"),
      Schema.Array(
        Schema.Struct({
          kind: Schema.Literals(["text", "delegate"]),
          value: Schema.String,
          ms: Schema.Number,
        }),
      ),
    ]),
  ),
  handler: Effect.fn("desktop.ipc.appleSpeech.live")(function* (command) {
    const env = yield* DesktopEnvironment.DesktopEnvironment;
    if (env.platform !== "darwin") return null;
    const key =
      command.action === "open"
        ? yield* command.provider === "openai" ? openAiVoiceKey : voiceKey
        : "";
    return yield* Effect.promise(() => live(command, key).catch(() => null));
  }),
});

export const realtimeTurn = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.REALTIME_TURN_CHANNEL,
  payload: Schema.Struct({
    id: Schema.String.check(Schema.isMaxLength(64)),
    model: Schema.optional(voiceModel),
    action: Schema.Literals(["open", "audio", "close"]),
    pcm: Schema.Uint8Array,
  }),
  result: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        kind: Schema.Literals(["start", "end"]),
        ms: Schema.Number,
      }),
    ),
  ),
  handler: Effect.fn("desktop.ipc.appleSpeech.realtime")(function* (command) {
    const env = yield* DesktopEnvironment.DesktopEnvironment;
    if (env.platform !== "darwin") return null;
    const key = command.action === "open" ? yield* voiceKey : "";
    return yield* Effect.promise(() => realtime(command, key).catch(() => null));
  }),
});

export const speechIntent = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SPEECH_INTENT_CHANNEL,
  payload: Schema.String.check(Schema.isMaxLength(16000)),
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.speechIntent")(function* (input) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const env = yield* DesktopEnvironment.DesktopEnvironment;
    if (env.isPackaged || env.platform !== "darwin") return null;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const process = yield* spawner.spawn(
          ChildProcess.make(
            "codex",
            [
              "exec",
              "--ignore-user-config",
              "--ephemeral",
              "--skip-git-repo-check",
              "--sandbox",
              "read-only",
              "--color",
              "never",
              "-c",
              'model_reasoning_effort="low"',
              "-",
            ],
            {
              cwd: "/",
              stdin: Stream.make(new TextEncoder().encode(intentPrompt(input))),
              stderr: "ignore",
            },
          ),
        );
        const output = yield* process.stdout.pipe(Stream.decodeText(), Stream.mkString);
        return Number(yield* process.exitCode) === 0 ? output.trim() : null;
      }),
    ).pipe(
      Effect.timeout("45 seconds"),
      Effect.orElseSucceed(() => null),
    );
  }),
});

// Optional local Smart Turn installation in the fork's development build.
// Only raw PCM crosses stdin. No recordings are written to disk.
export const appleSpeechTurn = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.APPLE_SPEECH_TURN_CHANNEL,
  payload: Schema.Uint8Array,
  result: Schema.NullOr(Schema.Number),
  handler: Effect.fn("desktop.ipc.appleSpeech.scoreTurn")(function* (pcm) {
    const env = yield* DesktopEnvironment.DesktopEnvironment;
    if (env.isPackaged || !pcm.length || pcm.length > 128000 * 4 || pcm.length % 4) return null;
    const dir = env.path.join(env.rootDir, "native", "apple-speech");
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(
            env.path.join(dir, "build", "turn-env", "bin", "python"),
            ["-I", env.path.join(dir, "smart_turn.py")],
            { stdin: Stream.make(pcm), stderr: "ignore" },
          ),
        );
        const output = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString);
        const score = Number(output);
        if (Number(yield* child.exitCode) !== 0 || !output.trim() || !(score >= 0 && score <= 1))
          return null;
        return score;
      }),
    ).pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => null),
    );
  }),
});

export const appleSpeechAvailable = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.APPLE_SPEECH_AVAILABLE_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(Schema.String),
  handler: Effect.fn("desktop.ipc.appleSpeech.available")(function* () {
    return yield* (yield* AppleSpeech.AppleSpeech).supportedLocales;
  }),
});

export const appleSpeechPrepare = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.APPLE_SPEECH_PREPARE_CHANNEL,
  payload: Schema.String.check(Schema.isMaxLength(64)),
  result: DesktopAppleSpeechResultSchema,
  handler: Effect.fn("desktop.ipc.appleSpeech.prepare")(function* (locale) {
    return yield* (yield* AppleSpeech.AppleSpeech).prepare(locale);
  }),
});

export const appleSpeechTranscribe = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.APPLE_SPEECH_TRANSCRIBE_CHANNEL,
  payload: DesktopAppleSpeechTranscribeInputSchema,
  result: DesktopAppleSpeechResultSchema,
  handler: Effect.fn("desktop.ipc.appleSpeech.transcribe")(function* ({ locale, pcm }) {
    return yield* (yield* AppleSpeech.AppleSpeech).transcribe(locale, pcm);
  }),
});
