const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** The engine's own `Date`, whatever stands in for it on `globalThis` now. */
const RealDate = Date.prototype.constructor as DateConstructor;
const realNow = RealDate.now;

/**
 * Put `Date` a fixed distance ahead of the real clock, and touch nothing else.
 *
 * Every read is the real time plus the shift. Vitest's own fake `Date` with
 * `shouldAdvanceTime` was here before (#2519): it moves 20 ms per interval that
 * fires, so it fell behind whenever the process was busy, 40 ms in 3 s on an
 * idle machine and more on a CI runner. Code that measures a budget with `Date`
 * beside a real timer then saw the timer end early.
 */
export function installTimeTravel(days: number): Date {
  const shift = days * MS_PER_DAY;
  const now = () => realNow.call(RealDate) + shift;
  globalThis.Date = new Proxy(RealDate, {
    construct: (target, args, newTarget) =>
      Reflect.construct(target, args.length === 0 ? [now()] : args, newTarget) as object,
    apply: () => new RealDate(now()).toString(),
    // A test that spies on `Date.now` gets its spy.
    get: (target, key, receiver) =>
      key === "now" && target.now === realNow
        ? now
        : (Reflect.get(target, key, receiver) as unknown),
  });
  return new Date();
}
