// oxlint-disable effecttsgo/global-console -- Standalone command prints the result and setup errors directly.
import { OpenRouter } from "@openrouter/sdk";

const apiKey = process.env.OPENROUTER_API_KEY?.trim();
const model = process.argv[2] ?? "openai/gpt-4.1-mini";
if (!apiKey) {
  console.error("Set OPENROUTER_API_KEY. Create a key at https://openrouter.ai/keys");
  process.exitCode = 1;
} else {
  try {
    const client = new OpenRouter({ apiKey, timeoutMs: 20000 });
    const result = await client.responses.send({
      responsesRequest: {
        model,
        input: "What is 19 plus 23? Reply with the number alone.",
        stream: false,
      },
    });
    const message = result.output?.find((item) => item.type === "message");
    const text = message?.content.find((part) => part.type === "output_text")?.text?.trim();
    if (result.status !== "completed" || !text) {
      console.error("OpenRouter returned no completed text response.", result.status);
      process.exitCode = 1;
    } else {
      console.log(model, text);
    }
  } catch (error) {
    // Never dump SDK exceptions, request headers or the environment.
    const status = error instanceof Error && "statusCode" in error ? Number(error.statusCode) : 0;
    const messages: Record<number, string> = {
      401: "Check OPENROUTER_API_KEY.",
      402: "Check credits and key budget.",
      403: "Check model access and workspace policies.",
      404: "Check the model slug and provider availability.",
      429: "Rate limited. Retry later.",
    };
    console.error(
      "OpenRouter request failed.",
      status || "",
      messages[status] ?? "Check connectivity and model availability.",
    );
    process.exitCode = 1;
  }
}
