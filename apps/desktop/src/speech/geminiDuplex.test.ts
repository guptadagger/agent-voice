import { describe, expect, it, vi } from "vite-plus/test";
import { createGeminiDuplexSession } from "./geminiDuplex.ts";

describe("Gemini Duplex session setup", () => {
  it("keeps the API key on the server and returns an interaction-scoped token", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ id: "session/one" }))
      .mockResolvedValueOnce(Response.json({ auth_token: "auth_tokens/short-lived" }));
    const result = await createGeminiDuplexSession(
      "test-key",
      { systemInstruction: "Test", tools: [] },
      request,
    );

    expect(result).toEqual({ interactionId: "session/one", authToken: "auth_tokens/short-lived" });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0]?.[1]?.headers).toEqual({
      "Content-Type": "application/json",
      "x-goog-api-key": "test-key",
    });
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toMatchObject({
      model: "gemini-live-duplex-1",
      store: false,
    });
    expect(request.mock.calls[1]?.[0]).toBe(
      "https://generativelanguage.googleapis.com/v1beta/interactions/session%2Fone/auth_tokens",
    );
  });

  it("does not expose provider errors or accept a malformed token", async () => {
    const rejected = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("test-key in provider response", { status: 403 }));
    await expect(
      createGeminiDuplexSession("test-key", { systemInstruction: "", tools: [] }, rejected),
    ).rejects.toThrow("Gemini interaction setup failed (403)");

    const malformed = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ id: "session" }))
      .mockResolvedValueOnce(Response.json({ auth_token: "test-key" }));
    await expect(
      createGeminiDuplexSession("test-key", { systemInstruction: "", tools: [] }, malformed),
    ).rejects.toThrow("Gemini token setup returned no interaction token");
  });
});
