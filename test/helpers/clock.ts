export interface FakeClock {
  /** Moves the clock forward (default: 1 ms). */
  advance(ms?: number): void;
}

/**
 * Replaces `Date.now()` with a clock that only moves when told to.
 *
 * - Keyv computes entry expiry from `Date.now()`, so TTL tests advance the clock
 *   instead of sleeping.
 * - Without `advance()`, every write in a test happens within one millisecond.
 *   This guards against dependency versions that repeat within a millisecond
 *   (e.g. `Date.now()`), which would make invalidations silently fail.
 *
 * The spy is restored after each test by `restoreMocks` in jest.config.js.
 */
export function useFakeClock(start = 1_700_000_000_000): FakeClock {
  let now = start;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  return {
    advance: (ms = 1) => {
      now += ms;
    },
  };
}
