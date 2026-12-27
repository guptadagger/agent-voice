import { isElectron } from "../../env";
import { RECENT_THREAD_LIMIT } from "./recentThreadVisits.logic";

const storageKey = "t3voice:recent-threads:v1";

function savedVisits(): readonly string[] {
  if (!isElectron) return [];
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((key): key is string => typeof key === "string").slice(0, RECENT_THREAD_LIMIT)
      : [];
  } catch {
    return [];
  }
}

let visits = savedVisits();

export function readThreadVisits(): readonly string[] {
  return visits;
}

export function recordThreadVisit(threadKey: string): void {
  visits = [threadKey, ...visits.filter((key) => key !== threadKey)];
  if (isElectron) {
    try {
      localStorage.setItem(storageKey, JSON.stringify(visits.slice(0, RECENT_THREAD_LIMIT)));
    } catch {
      // Keep the in-memory switcher usable when storage is unavailable.
    }
  }
}

let switcherOpen = false;
const switcherOpenListeners = new Set<() => void>();

export function isRecentThreadSwitcherOpen(): boolean {
  return switcherOpen;
}

export function setRecentThreadSwitcherOpen(open: boolean): void {
  if (open === switcherOpen) return;
  switcherOpen = open;
  for (const listener of switcherOpenListeners) listener();
}

export function subscribeToRecentThreadSwitcherOpen(listener: () => void): () => void {
  switcherOpenListeners.add(listener);
  return () => switcherOpenListeners.delete(listener);
}
