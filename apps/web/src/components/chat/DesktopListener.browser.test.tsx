import "~/index.css";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render, stubGlobal } from "../../../test/render";
import { randomUUID } from "~/lib/utils";
import type { listenOnMac } from "~/speech/listenOnMac";
import { VoiceJournalPanel } from "./DesktopListener";

it("keeps routing when hidden and saves notes privately after switching modes", async () => {
  const owner = randomUUID();
  const send = vi.fn(async () => true);
  const classifySpeech = vi.fn(async () => "task");
  const duplex = "google/gemini-live-duplex-1";
  const checkVoiceRoute = vi.fn(async () => "filters");
  const listVoiceModels = vi.fn(async () => [
    { id: duplex, name: "Gemini Duplex", protocol: "openai_realtime" },
  ]);
  using _bridge = stubGlobal("desktopBridge", {
    getLocalEnvironmentBootstraps: () => [],
    getLocalEnvironmentEnabled: () => true,
    appleSpeech: {
      supportsOpenAiLive: true,
      classifySpeech,
      checkVoiceRoute,
      listVoiceModels,
    },
  });
  const finish = vi.fn(async () => {});
  const capture = vi.fn<typeof listenOnMac>().mockResolvedValue(finish);
  function View() {
    const [active, setActive] = useState(false);
    return (
      <div style={{ position: "fixed", bottom: 20, right: 20 }}>
        <VoiceJournalPanel
          capture={capture}
          grantId="local"
          owner={owner}
          active={active}
          onActive={setActive}
          disabled={false}
          language="en"
          send={send}
        />
      </div>
    );
  }
  await using _screen = await render(<View />);
  const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
  await click("Listen");

  await click("Voice settings");
  await click("Realtime");
  await page.getByRole("combobox", { name: "OpenRouter model" }).click();
  await page.getByRole("option", { name: "Gemini Duplex" }).click();
  await click("Refresh models");
  expect(listVoiceModels).toHaveBeenCalledWith(true);
  await click("Check connection");
  expect(checkVoiceRoute).toHaveBeenCalledWith(duplex);
  await expect.element(page.getByText(/OpenRouter blocks realtime/)).toBeVisible();
  await click("Close");
  await click("Listen");
  await click("Listen & review");
  expect(capture.mock.calls[0]![0].voiceModel).toBe(duplex);
  expect(capture.mock.calls[0]![0].realtime).toBe(true);
  expect(capture.mock.calls[0]![0].scoreTurn).toBeUndefined();
  await expect.element(page.getByText("Notes only")).not.toBeInTheDocument();
  expect(finish).not.toHaveBeenCalled();
  await capture.mock.calls[0]![0].segment("Explain the build.", 1000, false, false);
  expect(send).not.toHaveBeenCalled();
  expect(classifySpeech).not.toHaveBeenCalled();
  await click("Listening");
  await expect.element(page.getByText("Explain the build.")).not.toBeInTheDocument();
  await click("Transcript");
  await expect.element(page.getByText("Review", { exact: true })).toBeVisible();
  await click("Send");
  await expect.element(page.getByText("Sent", { exact: true })).toBeVisible();
  await capture.mock.calls[0]![0].segment("Can you check the tests?", 1500, false, false);
  await expect.element(page.getByText("Review", { exact: true })).toBeVisible();
  await click("Send");
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(finish).not.toHaveBeenCalled();
  await click("Close");
  await click("Stop");
  expect(finish).toHaveBeenCalledOnce();

  await click("Listen");
  await click("Notes only");
  expect(capture.mock.calls[1]![0].realtime).toBe(false);
  expect(capture.mock.calls[1]![0].scoreTurn).toBeUndefined();
  await capture.mock.calls[1]![0].segment("Private thought.", 2000, false, false);
  await click("Stop");
  await click("Listen");
  await click("Transcript");
  await expect.element(page.getByText("Private thought.")).toBeVisible();
  await click("Close");
  await click("Listen");
  await click("Voice settings");
  await click("Local");
  await click("Close");
  await click("Listen");
  await click("Listen & review");
  expect(capture.mock.calls[2]![0].realtime).toBe(false);
  await capture.mock.calls[2]![0].segment("Review this on-device transcript.", 2500, false, false);
  await click("Listening");
  await click("Transcript");
  await expect.element(page.getByText("Review this on-device transcript.")).toBeVisible();
  await click("Close");
  await click("Stop");
  expect(classifySpeech).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(2);
  await click("Listen");
  await click("Voice settings");
  await click("GPT-Live");
  await click("OpenAI");
  await expect
    .element(page.getByRole("combobox", { name: "OpenRouter model" }))
    .not.toBeInTheDocument();
  await click("Close");
  await click("Listen");
  await click("Listen & route");
  expect(capture.mock.calls[3]![0].liveProvider).toBe("openai");
  expect(capture.mock.calls[3]![0].voiceModel).toBeUndefined();
  const live = capture.mock.calls[3]![0].live!;
  const id = randomUUID();
  await live(id, "Explain", 3000, false);
  expect(send).toHaveBeenCalledTimes(2);
  await live(id, "Explain the interface.", 3000, true);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
  await click("Stop");
  await live(randomUUID(), "Late request.", 4000, true);
  expect(classifySpeech).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(3);
  await click("Listen");
  await click("Notes only");
  expect(capture.mock.calls[4]![0].live).toBeUndefined();
  expect(capture.mock.calls[4]![0].liveProvider).toBeUndefined();
  await click("Stop");
  await click("Listen");
  await click("Voice settings");
  await click("OpenRouter");
  await expect.element(page.getByRole("combobox", { name: "OpenRouter model" })).toBeVisible();
  await click("Close");
  await click("Listen");
  await click("Listen & route");
  expect(capture.mock.calls[5]![0].liveProvider).toBeUndefined();
  expect(capture.mock.calls[5]![0].voiceModel).toBe("openai/gpt-live-1.2");
  await click("Stop");
});
