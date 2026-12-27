import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { it } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { liveVoice } from "../ipc/methods/appleSpeech.ts";
import { connectLive, live } from "./live.ts";

it("reports a missing key before connecting", async () => {
  expect(await live({ id: "test", action: "open", pcm: new Uint8Array() }, "")).toBe("missing-key");
});

it("never forwards a direct OpenAI key to OpenRouter", async () => {
  expect(await live({ id: "test", action: "open", pcm: new Uint8Array() }, "sk-proj-example")).toBe(
    "missing-key",
  );
});

it.each(["openai/gpt-live-1.2", "gpt-live-1.2"])(
  "uses client delegation and drains transcripts for %s",
  async (model) => {
    const sent: string[] = [];
    const socket = {
      readyState: 1,
      bufferedAmount: 0,
      send: (s: string) => sent.push(s),
      close: () => {},
    } as unknown as WebSocket;
    const session = connectLive(socket, () => {}, model);
    const event = (data: unknown) =>
      socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) }));
    socket.onopen?.(new Event("open"));
    expect(JSON.parse(sent[0]!)).toMatchObject({
      type: "session.start",
      session: { model: "gpt-live-1.2", delegation: { type: "client" } },
    });
    event({ type: "session.started", session: { delegation: { type: "client" } } });
    expect(await session.ready).toBe(true);
    event({ type: "session.output_audio.delta", delta: "ignored" });
    event({ type: "session.input_transcript.delta", delta: "Hello", end_ms: 5 });
    for (let n = 0; n < 2; n++)
      event({
        type: "session.delegation.created",
        offset_ms: 10,
        delegation: { target: "client", id: "one" },
      });
    expect(session.audio(new Uint8Array(2))).toEqual([
      { kind: "text", value: "Hello", ms: 5 },
      { kind: "delegate", value: "one", ms: 10 },
    ]);
    const closed = session.close();
    event({ type: "session.input_transcript.delta", delta: "tail", end_ms: 20 });
    event({ type: "session.closed" });
    expect(await closed).toEqual([{ kind: "text", value: "tail", ms: 20 }]);
  },
);

function mockSocket() {
  const sent: string[] = [];
  const socket = {
    readyState: 1,
    bufferedAmount: 0,
    send: (value: string) => {
      sent.push(value);
      if (JSON.parse(value).type === "session.close") {
        queueMicrotask(() => event({ type: "session.closed" }));
      }
    },
    close: vi.fn(),
  } as unknown as WebSocket;
  const event = (data: unknown) =>
    socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) }));
  const construct = function () {
    queueMicrotask(() => {
      socket.onopen?.(new Event("open"));
      event({ type: "session.started", session: { delegation: { type: "client" } } });
    });
    return socket;
  };
  return { socket, sent, event, construct };
}

it.each([
  {
    provider: undefined,
    url: "wss://openrouter.ai/api/alpha/realtime?model=openai%2Fgpt-live-1.1",
    model: "gpt-live-1.1",
    key: "sk-or-test",
  },
  {
    provider: "openrouter" as const,
    url: "wss://openrouter.ai/api/alpha/realtime?model=openai%2Fgpt-live-1.1",
    model: "gpt-live-1.1",
    key: "sk-or-test",
  },
  {
    provider: "openai" as const,
    url: "wss://api.openai.com/v1/live/sessions",
    model: "gpt-live-1.2",
    key: "sk-proj-test",
  },
])(
  "routes $provider with its own model and bearer header",
  async ({ provider, url, model, key }) => {
    const fake = mockSocket();
    using socketConstructor = vi.spyOn(globalThis, "WebSocket").mockImplementation(fake.construct);
    const command = {
      id: "route",
      action: "open" as const,
      pcm: new Uint8Array(),
      provider,
      model: "openai/gpt-live-1.1",
    };
    try {
      expect(await live(command, key)).toEqual([]);
      expect(socketConstructor).toHaveBeenCalledExactlyOnceWith(url, {
        headers: { Authorization: `Bearer ${key}` },
      });
      expect(JSON.parse(fake.sent[0]!)).toMatchObject({
        type: "session.start",
        session: {
          model,
          audio: { format: { type: "audio/pcm", rate: 24000 }, output: { voice: "marin" } },
          delegation: { type: "client" },
        },
      });
      expect(
        await live({ id: command.id, action: "audio", pcm: new Uint8Array([1, 2]) }, ""),
      ).toEqual([]);
      expect(JSON.parse(fake.sent[1]!)).toEqual({
        type: "session.input_audio.append",
        audio: "AQI=",
      });
    } finally {
      await live({ id: command.id, action: "close", pcm: new Uint8Array() }, "");
    }
    expect(JSON.parse(fake.sent.at(-1)!)).toEqual({ type: "session.close" });
    expect(fake.socket.close).toHaveBeenCalledOnce();
  },
);

it.each([
  { provider: "openai" as const, key: "" },
  { provider: "openai" as const, key: "sk-or-test" },
  { provider: "openai" as const, key: "not-an-api-key" },
  { provider: "openrouter" as const, key: "sk-proj-test" },
])(
  "does not connect $provider with an absent or wrong-provider credential",
  async ({ provider, key }) => {
    using socketConstructor = vi.spyOn(globalThis, "WebSocket");
    expect(
      await live({ id: "isolation", action: "open", pcm: new Uint8Array(), provider }, key),
    ).toBe("missing-key");
    expect(socketConstructor).not.toHaveBeenCalled();
  },
);

function ipcVoice(env: Record<string, string>, saved: Record<string, string> = {}) {
  const reads: string[] = [];
  const spawner = ChildProcessSpawner.make((command) => {
    expect(command._tag).toBe("StandardCommand");
    const args = command._tag === "StandardCommand" ? command.args : [];
    const label = `${args[2]}/${args[4]}`;
    reads.push(label);
    const key = saved[label] ?? "";
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        stdout: Stream.make(new TextEncoder().encode(key)),
        stderr: Stream.empty,
        all: Stream.empty,
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(key ? 0 : 1)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(key ? 0 : 1),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      }),
    );
  });
  const environment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/dist-electron",
    homeDirectory: "/voice-test",
    platform: "darwin",
    processArch: "arm64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/repo/resources",
    runningUnderArm64Translation: false,
  }).pipe(Layer.provide([Path.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))]));
  const invoke = (command: Parameters<typeof live>[0]) =>
    liveVoice
      .handler(command)
      .pipe(
        Effect.provide([
          ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
          environment,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ]),
      );
  return { invoke, reads };
}

it.effect.each([
  {
    provider: "openai" as const,
    env: { OPENAI_API_KEY: " sk-proj-env ", OPENROUTER_API_KEY: "sk-or-env" },
    saved: {},
    expected: "sk-proj-env",
    reads: [],
  },
  {
    provider: "openai" as const,
    env: { OPENAI_API_KEY: " ", OPENROUTER_API_KEY: "sk-or-env" },
    saved: {
      "T3 Code Dev OpenAI/openai": "sk-svcacct-saved",
      "T3 Code Dev Jev/openrouter": "sk-or-saved",
    },
    expected: "sk-svcacct-saved",
    reads: ["T3 Code Dev GPT-Live/openai", "T3 Code Dev OpenAI/openai"],
  },
  {
    provider: undefined,
    env: { OPENAI_API_KEY: "sk-proj-env", OPENROUTER_API_KEY: "sk-or-env" },
    saved: {},
    expected: "sk-or-env",
    reads: [],
  },
])(
  "preserves $provider through IPC and isolates credentials ($expected)",
  ({ provider, env, saved, expected, reads }) =>
    Effect.gen(function* () {
      const fake = mockSocket();
      using socketConstructor = vi
        .spyOn(globalThis, "WebSocket")
        .mockImplementation(fake.construct);
      const ipc = ipcVoice(env, saved);
      const command = {
        id: "ipc-direct",
        provider,
        action: "open" as const,
        pcm: new Uint8Array(),
      };
      try {
        expect(yield* ipc.invoke(command)).toEqual([]);
        expect(socketConstructor).toHaveBeenCalledExactlyOnceWith(
          provider === "openai"
            ? "wss://api.openai.com/v1/live/sessions"
            : "wss://openrouter.ai/api/alpha/realtime?model=openai%2Fgpt-live-1.2",
          { headers: { Authorization: `Bearer ${expected}` } },
        );
        expect(ipc.reads).toEqual(reads);
      } finally {
        yield* ipc.invoke({ ...command, action: "close" });
      }
      expect(ipc.reads).toEqual(reads);
    }),
);

it.effect.each([
  {
    env: { OPENROUTER_API_KEY: "sk-or-env" },
    saved: { "T3 Code Dev Jev/openrouter": "sk-or-saved" },
    reads: ["T3 Code Dev GPT-Live/openai", "T3 Code Dev OpenAI/openai"],
  },
  {
    env: { OPENROUTER_API_KEY: "sk-or-env" },
    saved: { "T3 Code Dev OpenAI/openai": "sk-or-legacy" },
    reads: ["T3 Code Dev GPT-Live/openai", "T3 Code Dev OpenAI/openai"],
  },
  {
    env: { OPENAI_API_KEY: "sk-or-wrong", OPENROUTER_API_KEY: "sk-or-env" },
    saved: { "T3 Code Dev OpenAI/openai": "sk-proj-saved" },
    reads: [],
  },
])(
  "returns missing-key rather than borrowing or falling back to OpenRouter",
  ({ env, saved, reads }) =>
    Effect.gen(function* () {
      using socketConstructor = vi.spyOn(globalThis, "WebSocket");
      const ipc = ipcVoice(env, saved);
      expect(
        yield* ipc.invoke({
          id: "ipc-isolation",
          provider: "openai",
          action: "open",
          pcm: new Uint8Array(),
        }),
      ).toBe("missing-key");
      expect(socketConstructor).not.toHaveBeenCalled();
      expect(ipc.reads).toEqual(reads);
    }),
);
