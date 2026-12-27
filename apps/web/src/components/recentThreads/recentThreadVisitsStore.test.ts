import { afterEach, expect, it, vi } from "vite-plus/test";

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
});

it("restores the last ten desktop visits in order after a restart", async () => {
  vi.stubGlobal("window", { desktopBridge: {} });
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: data.get.bind(data), setItem: data.set.bind(data) });
  const store = await import("./recentThreadVisitsStore");
  for (let i = 0; i < 12; i++) store.recordThreadVisit("mac:" + i);
  store.recordThreadVisit("mac:6");
  vi.resetModules();
  const restarted = await import("./recentThreadVisitsStore");
  expect(restarted.readThreadVisits()).toEqual(store.readThreadVisits().slice(0, 10));
  expect(restarted.readThreadVisits()[0]).toBe("mac:6");
});

it("leaves browser visits in memory", async () => {
  vi.stubGlobal("window", {});
  const setItem = vi.fn();
  vi.stubGlobal("localStorage", { getItem: () => '["mac:1"]', setItem });
  const store = await import("./recentThreadVisitsStore");
  expect(store.readThreadVisits()).toEqual([]);
  store.recordThreadVisit("mac:2");
  expect(setItem).not.toHaveBeenCalled();
});
