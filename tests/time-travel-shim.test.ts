import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { chromium } from "@playwright/test";
import { installTimeTravel } from "../vitest.time-travel.js";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

describe("time-travel shim — moves today and nothing else (#1171)", () => {
  let real: {
    setImmediate: typeof setImmediate;
    setTimeout: typeof setTimeout;
    setInterval: typeof setInterval;
    queueMicrotask: typeof queueMicrotask;
    performanceNow: typeof performance.now;
  };
  const outerDate = globalThis.Date;

  beforeEach(() => {
    vi.useRealTimers();
    real = {
      setImmediate: globalThis.setImmediate,
      setTimeout: globalThis.setTimeout,
      setInterval: globalThis.setInterval,
      queueMicrotask: globalThis.queueMicrotask,
      performanceNow: performance.now,
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.Date = outerDate;
  });

  it("shifts Date.now() by the requested days", () => {
    installTimeTravel(90);
    const shiftDays = (Date.now() - vi.getRealSystemTime()) / MS_PER_DAY;
    expect(shiftDays).toBeGreaterThan(89.99);
    expect(shiftDays).toBeLessThan(90.01);
    // Two reads can fall either side of a millisecond, so the instance is held between two readings.
    const before = Date.now();
    const made = new Date().getTime();
    expect(made).toBeGreaterThanOrEqual(before);
    expect(made).toBeLessThanOrEqual(Date.now());
  });

  it("keeps the shifted clock moving with real time", async () => {
    installTimeTravel(90);
    const before = Date.now();
    await new Promise((r) => real.setTimeout(r, 120));
    expect(Date.now() - before).toBeGreaterThanOrEqual(60);
  });

  // #2519: a clock that moved in 20 ms steps lost every step a busy process missed, so a 3 s budget
  // read from `Date` ended 50 ms or more after the 3 s timer beside it.
  it("loses no time while the process is busy", () => {
    installTimeTravel(90);
    const date = Date.now();
    const start = real.performanceNow.call(performance);
    while (real.performanceNow.call(performance) - start < 300);
    expect(Date.now() - date).toBeGreaterThanOrEqual(299);
  });

  it("is still an ordinary Date: arguments, instanceof, spies and fake timers work on it", () => {
    installTimeTravel(90);
    expect(new Date(0).toISOString()).toBe("1970-01-01T00:00:00.000Z");
    expect(new Date()).toBeInstanceOf(Date);
    expect(new Date(Date()).getFullYear()).toBe(new Date().getFullYear());
    const spy = vi.spyOn(Date, "now").mockReturnValue(7);
    expect(Date.now()).toBe(7);
    spy.mockRestore();
    const shifted = () => (Date.now() - vi.getRealSystemTime()) / MS_PER_DAY;
    expect(shifted()).toBeGreaterThan(89.99);
    vi.useFakeTimers({ now: 5 });
    expect(Date.now()).toBe(5);
    vi.useRealTimers();
    expect(shifted(), "a test's own fake clock hands the shifted one back").toBeGreaterThan(89.99);
  });

  it("leaves every scheduler real", () => {
    installTimeTravel(90);
    expect(globalThis.setImmediate).toBe(real.setImmediate);
    expect(globalThis.setTimeout).toBe(real.setTimeout);
    expect(globalThis.setInterval).toBe(real.setInterval);
    expect(globalThis.queueMicrotask).toBe(real.queueMicrotask);
    expect(performance.now).toBe(real.performanceNow);
  });

  it("lets a browser launched under it answer page.evaluate", async () => {
    installTimeTravel(90);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent("<p>x</p>");
      const outcome = await Promise.race([
        page.evaluate(() => 1 + 1).then((v) => `answered ${v}`),
        new Promise<string>((r) => real.setTimeout(() => r("no answer in 15s"), 15_000)),
      ]);
      expect(outcome).toBe("answered 2");
    } finally {
      await browser.close();
    }
  }, 60_000);
});
