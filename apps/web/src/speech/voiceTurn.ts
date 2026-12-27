// Repeated commands can arrive in one streaming revision. Keep punctuation
// belonging to the request, and discard the entire command suffix.
const sendNow = /(?:^|[\s,;:–—-])send\s+now(?:[.!?,…\s]+send(?:\s+now)?)*[.!?,…\s]*$/iu;
// A bare "send" needs a sentence or clause boundary. Radio codes can be
// rendered as words, digits, or a time.
const sendCue =
  /(?:(?:^|[,;:–—-]+\s*|(?<=[.!?])\s+)send|(?:^|[\s,;:–—-]+)(?:over|roger|(?:ten|10)[\s:‐‑–—-]+(?:four|4|04)))[.!?,…\s]*$/iu;

export function endsWithSendNow(text: string) {
  const match = sendNow.exec(text);
  return !!match && !/\b(?:not|don['’]?t|never)[,;:\s]*$/iu.test(text.slice(0, match.index));
}

export function endsWithSendCue(text: string) {
  return endsWithSendNow(text) || sendCue.test(text);
}

export function stripSendCue(text: string) {
  if (endsWithSendNow(text))
    return text
      .replace(sendNow, "")
      .replace(/[,;:–—-]+$/u, "")
      .trimEnd();
  return text.replace(sendCue, "").trimEnd();
}
