export interface FakeClock {
  /** Moves the clock forward (default: 1 ms). */
  advance(ms?: number): void;
}

/**
 * Replaces `Date.now()` with a clock that only moves when told to.
 *
 * Dependency versions are currently derived from `Date.now()`, so two writes in
 * the same millisecond can produce the same version. Tests of normal behaviour
 * call `advance()` between writes; tests that reproduce the same-millisecond
 * problem deliberately don't. The spy is restored after each test by
 * `restoreMocks` in jest.config.js.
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
