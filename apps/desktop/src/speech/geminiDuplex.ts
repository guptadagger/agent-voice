const interactionsUrl = "https://generativelanguage.googleapis.com/v1beta/interactions";

type GeminiFunction = {
  type: "function";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

type DuplexSetup = {
  systemInstruction: string;
  tools: readonly GeminiFunction[];
};

/** Creates a short-lived, interaction-scoped credential without exposing the API key. */
export async function createGeminiDuplexSession(
  apiKey: string,
  setup: DuplexSetup,
  request: typeof fetch = fetch,
) {
  if (!apiKey.trim()) throw new Error("Gemini API key is missing");

  const headers = { "Content-Type": "application/json", "x-goog-api-key": apiKey };
  const create = await request(interactionsUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: "gemini-live-duplex-1",
      store: false,
      system_instruction: setup.systemInstruction,
      tools: setup.tools,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!create.ok) throw new Error(`Gemini interaction setup failed (${create.status})`);
  const interaction: unknown = await create.json();
  if (
    typeof interaction !== "object" ||
    interaction === null ||
    !("id" in interaction) ||
    typeof interaction.id !== "string" ||
    !interaction.id
  ) {
    throw new Error("Gemini interaction setup returned no interaction ID");
  }

  const tokenResponse = await request(
    `${interactionsUrl}/${encodeURIComponent(interaction.id)}/auth_tokens`,
    {
      method: "POST",
      headers,
      body: "{}",
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!tokenResponse.ok) throw new Error(`Gemini token setup failed (${tokenResponse.status})`);
  const token: unknown = await tokenResponse.json();
  if (
    typeof token !== "object" ||
    token === null ||
    !("auth_token" in token) ||
    typeof token.auth_token !== "string" ||
    !token.auth_token.startsWith("auth_tokens/")
  ) {
    throw new Error("Gemini token setup returned no interaction token");
  }
  return { interactionId: interaction.id, authToken: token.auth_token };
}
