/** Prefer this desktop's history. Older builds only recorded visits on the server. */
export function startupThreadKey(
  visits: readonly string[],
  candidates: readonly { key: string; openedAt: number }[],
) {
  const available = new Set(candidates.map((candidate) => candidate.key));
  if (visits.length) return visits.find((key) => available.has(key)) ?? null;
  let newest = 0;
  let key: string | null = null;
  for (const candidate of candidates) {
    if (candidate.openedAt > newest) {
      newest = candidate.openedAt;
      key = candidate.key;
    }
  }
  return key;
}

export const RECENT_THREAD_LIMIT = 10;

interface RecentThreadFillCandidate {
  readonly key: string;
  readonly recentUse: number;
}

/** Visits come first and are never cut; fill candidates top the list up to the limit. */
export function recentThreadList(
  visits: readonly string[],
  visibleKeys: ReadonlySet<string>,
  fill: readonly RecentThreadFillCandidate[] | (() => readonly RecentThreadFillCandidate[]),
): { readonly keys: readonly string[]; readonly ownCount: number } {
  const keys = visits.filter((key) => visibleKeys.has(key));
  const ownCount = keys.length;
  if (ownCount >= RECENT_THREAD_LIMIT) return { keys, ownCount };
  const candidates = typeof fill === "function" ? fill() : fill;
  const seen = new Set(keys);
  for (const candidate of candidates.toSorted((a, b) => b.recentUse - a.recentUse)) {
    if (keys.length >= RECENT_THREAD_LIMIT) break;
    if (seen.has(candidate.key) || !visibleKeys.has(candidate.key)) continue;
    seen.add(candidate.key);
    keys.push(candidate.key);
  }
  return { keys, ownCount };
}
