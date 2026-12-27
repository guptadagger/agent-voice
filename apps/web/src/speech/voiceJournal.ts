import { msg } from "gt-react";
import { mSource as m } from "gt-react";
import { randomUUID } from "~/lib/utils";
import { decide, playbackCommand, type Entry, type openJournal } from "./passiveListener";

export function createVoiceJournal(
  store: Awaited<ReturnType<typeof openJournal>>,
  options: {
    owner: string;
    interpreter?: {
      model?: () => "Jev" | "Codex";
      classify: (input: string) => Promise<string | null>;
      read: (summary: boolean, allowed: () => boolean) => Promise<boolean> | boolean;
      context: () => string;
    };
    send: (entry: Entry) => Promise<boolean>;
    changed: (entries: Entry[]) => void;
    error: (message: string) => void;
  },
) {
  const rows = store.entries;

  let pending = Promise.resolve();
  const refresh = () => options.changed([...rows]);
  async function save(...entries: Entry[]) {
    await store.save(entries);
    refresh();
  }
  async function dispatch(row: Entry, allowed: () => boolean) {
    if (row.status === "sent" || row.status === "sending" || row.status === "check thread") return;
    row.status = "sending";
    await save(row);
    if (!allowed()) {
      row.status = "review";
      await save(row);
      return;
    }
    try {
      row.status = (await options.send(row)) ? "sent" : "review";
      if (row.status === "review")
        row.reason = m(
          msg("The thread could not accept this message. Check the composer and retry."),
        );
    } catch {
      row.status = "check thread";
    }
    await save(row);
  }
  async function interpret(row: Entry, incomplete: boolean, allowed: () => boolean) {
    const interpreter = options.interpreter;
    if (!interpreter || !allowed() || row.status !== "saved") return;
    const previous = rows[rows.indexOf(row) - 1];
    const continuation =
      previous?.session === row.session && previous.status === "thinking" ? previous : null;
    if (continuation) {
      row.sources = [...continuation.sources, row.id];
      row.request = continuation.request + " " + row.text;
    }
    const ideas = rows.filter((entry) => entry.status === "idea");
    const summary =
      /^(?:please )?summari[sz]e (?:its|the|your) (?:last )?(?:answer|reply|response)[.!?]*$/iu.test(
        row.request,
      );
    let tail: Entry | undefined;
    if (summary || playbackCommand(row.request)) {
      row.status = (await interpreter.read(summary, allowed)) ? "read" : "review";
      if (row.status === "review")
        options.error(m(msg("No completed response or playback unavailable.")));
    } else {
      const leadingRequest =
        row.request.match(/^task\b.+?\bend task\b[.!?,]?(?=\s+\S)/iu)?.[0] ??
        row.request.match(/^(?!task\b).+?[.!?](?=\s+\S)/iu)?.[0];
      const started = performance.now();
      row.model = interpreter.model?.() ?? "Codex";
      const prior = rows.slice(0, rows.indexOf(row));
      const recent = prior
        .slice(-4)
        .filter(
          (r) =>
            r.session === row.session &&
            r.model === row.model &&
            r !== continuation &&
            r.status !== "continued",
        );
      let label = await interpreter
        .classify(
          JSON.stringify({
            current: row.request,
            leadingRequest,
            pendingIdeas: ideas.slice(-2).map((r) => r.request.slice(-1000)),
            ...(row.model === "Jev"
              ? { recent: recent.map((r) => r.request.slice(-500)) }
              : { recentThread: interpreter.context().slice(-2400) }),
            lastSubmitted: rows.findLast((r) => r.status === "sent")?.request.slice(-1200),
          }),
        )
        .catch(() => null);
      if (!allowed()) return;
      row.decisionMs = Math.round(performance.now() - started);
      if (!label || label.startsWith("jev-")) {
        row.status = "review";
        row.reason =
          label === "jev-key"
            ? m(msg("Check the OpenRouter key for Jev in Mac Keychain or OPENROUTER_API_KEY."))
            : label === "jev-credit"
              ? m(msg("OpenRouter needs credits for Jev."))
              : label === "jev-uncertain"
                ? m(msg("Jev was unsure. Nothing was sent."))
                : label === "jev-invalid"
                  ? m(msg("Jev returned an invalid decision. Nothing was sent."))
                  : label?.startsWith("jev-http-")
                    ? m(msg("OpenRouter rejected the Jev request."))
                    : m(msg("Decision model unavailable. Saved for review."));
        if (label !== "jev-uncertain") options.error(row.reason);
        if (continuation) continuation.status = "continued";
        await save(row, ...(continuation ? [continuation] : []));
        return;
      }
      const targets: Entry[] = [];
      if (row.model === "Jev") {
        const command = row.request
          .trim()
          .match(
            /^(?:please )?send(?: (that|it|the last two|the last 2|both))?(?: to codex)?(?: now)?[.!]*$/iu,
          );
        if (label === "hold") {
          row.reason = m(msg("Jev heard a cancellation or example. Nothing was sent."));
          label = "note";
        } else if (label === "previous" || label === "pair") {
          const count = label === "pair" ? 2 : 1;
          const selected = prior.slice(-count);
          const requestedCount = /two|2|both/iu.test(command?.[1] ?? "") ? 2 : 1;
          if (
            command &&
            requestedCount === count &&
            selected.length === count &&
            selected.every(
              (r) =>
                recent.includes(r) &&
                (r.status === "idea" || r.status === "note") &&
                !r.reason &&
                r.request.length <= 500 &&
                decide("task", r.request, false, []) === "sending" &&
                !/^\s*(?:please )?send\b/iu.test(r.request) &&
                !/\b(?:cancel|do not|don't|don’t|quoted?|example|never mind)\b/iu.test(r.request),
            )
          ) {
            targets.push(...selected);
            row.request = selected.map((r) => r.request).join("\n");
            row.sources = [...selected.flatMap((r) => r.sources), row.id];
            label = "task";
          } else {
            row.reason = m(
              msg(
                "Send needs an unsent note or idea immediately before it. For a held message, use its Send button.",
              ),
            );
            label = "clarify";
          }
        } else if (command || (label === "correction" && !prior.some((r) => r.status === "sent")))
          label = "clarify";
      }
      if (
        label === "prefix" &&
        leadingRequest &&
        decide("task", row.request, false, ideas) === "sending"
      ) {
        const text = row.request.slice(leadingRequest.length).trim();
        const id = randomUUID();
        tail = { ...row, id, at: row.at + 1, text, request: text, sources: [...row.sources, id] };
        rows.splice(rows.indexOf(row) + 1, 0, tail);
        row.request = leadingRequest;
        await save(row, tail);
      }
      const decision = tail ? "sending" : decide(label, row.request, incomplete, ideas);
      if (
        (label === "run" || label === "revise") &&
        ideas.length === 1 &&
        (decision === "sending" || decision === "idea")
      ) {
        const idea = ideas[0]!;
        row.sources = [...idea.sources, ...row.sources];
        row.request = idea.request + "\n" + row.request;
        idea.status = "revised";
        await save(idea, row);
      }
      // Give a spoken continuation or cancellation that arrived during classification priority.
      const next = rows[rows.indexOf(row) + 1];
      if (
        decision === "sending" &&
        !tail &&
        next?.session === row.session &&
        next.status === "saved" &&
        !row.live &&
        !/\bend task[.!?]*$/iu.test(row.request)
      ) {
        row.status = "thinking";
        row.reason = m(msg("Checking the next transcript segment."));
      } else if (decision === "sending") {
        await dispatch(row, allowed);
        if (targets.length && (row as Entry).status === "sent") {
          for (const target of targets) target.status = "continued";
          await save(...targets);
        }
      } else {
        row.status = decision;
        if (decision === "review" && !row.reason)
          row.reason =
            label === "clarify"
              ? m(
                  msg(
                    "The request or its target was unclear. Rephrase it or send this text manually.",
                  ),
                )
              : m(
                  msg(
                    "Could not safely match this instruction to a request. Check the text before sending.",
                  ),
                );
        if (decision === "thinking")
          row.reason =
            label === "wait"
              ? m(msg("The model marked this thought unfinished."))
              : m(msg("The audio ended mid-speech or the turn detector flagged it as incomplete."));
      }
    }
    if (continuation) continuation.status = "continued";
    await save(row, ...(continuation ? [continuation] : []));
    if (tail) await interpret(tail, incomplete, allowed);
  }
  return {
    hasUnsentTranscript(session: string) {
      return rows.some(
        (row) =>
          row.session === session &&
          (row.status === "saved" || row.status === "thinking" || row.status === "review"),
      );
    },
    async live(
      session: string,
      id: string,
      text: string,
      at: number,
      delegate: boolean,
      allowed: () => boolean,
    ) {
      let row = rows.find((r) => r.id === id);
      if (row && (row.session !== session || row.status !== "saved")) return;
      if (!row) {
        row = {
          id,
          session,
          at,
          text,
          owner: options.owner,
          status: "saved",
          sources: [id],
          request: text,
        };
        rows.push(row);
      } else {
        row.text = text;
        row.request = text;
      }
      await save(row);
      if (delegate && allowed()) {
        row.live = true;
        const entry = row;
        pending = pending
          .then(() => dispatch(entry, allowed))
          .catch(() => options.error(m(msg("Could not update the journal. Check disk space."))));
      }
    },
    async append(
      session: string,
      text: string,
      at: number,
      incomplete: boolean,
      echo: boolean,
      allowed: () => boolean,
      reviewOnly = false,
    ) {
      const id = randomUUID();
      const row: Entry = {
        id,
        session,
        at,
        text,
        owner: options.owner,
        status: echo ? "note" : reviewOnly ? "review" : "saved",
        sources: [id],
        request: text,
      };
      rows.push(row);
      await save(row);
      if (echo || reviewOnly || !allowed()) return;
      pending = pending
        .then(() => interpret(row, incomplete, allowed))
        .catch(() => options.error(m(msg("Could not update the journal. Check disk space."))));
    },
    run(row: Entry, allowed: () => boolean, listening = false) {
      if (
        listening &&
        row.status !== "review" &&
        (row.status !== "thinking" || rows.at(-1) !== row)
      )
        return Promise.resolve();
      return dispatch(row, allowed);
    },
    async clear() {
      await store.save(rows, true);
      rows.length = 0;
      refresh();
    },
    drain: () => pending,
  };
}
