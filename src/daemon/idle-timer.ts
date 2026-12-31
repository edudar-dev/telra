export const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
/** Node fires a timer with a longer delay almost at once. */
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/** The idle period in milliseconds, where 0 never exits. */
export function resolveIdleTimeoutMs(value?: number, envValue?: string): number {
  const requested = value ?? (envValue?.trim() ? Number(envValue) : undefined);
  // An unusable value keeps the default, as the other TELRA_* numbers do.
  if (requested === undefined || !Number.isFinite(requested) || requested < 0) {
    return DEFAULT_IDLE_TIMEOUT_MS;
  }
  return Math.min(requested, MAX_TIMER_DELAY_MS);
}

export interface IdleTimerOptions {
  timeoutMs: number;
  /** Whether something other than a request still needs the process. */
  isHeld: () => boolean;
  onIdle: () => void;
}

/** Calls `onIdle` once, after a whole period with no request and nothing held. */
export class IdleTimer {
  private readonly options: IdleTimerOptions;
  private requestsInProgress = 0;
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;

  constructor(options: IdleTimerOptions) {
    this.options = options;
  }

  get openRequests(): number {
    return this.requestsInProgress;
  }

  start(): void {
    this.stopped = false;
    this.restartPeriod();
  }

  stop(): void {
    this.stopped = true;
    this.cancelPeriod();
  }

  /** Holds the timer until the returned function is called; the period restarts there. */
  beginRequest(): () => void {
    this.requestsInProgress += 1;
    this.cancelPeriod();
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      this.requestsInProgress -= 1;
      this.restartPeriod();
    };
  }

  /** Starts the period over, for activity that made no request. */
  restartPeriod(): void {
    this.cancelPeriod();
    const { timeoutMs } = this.options;
    if (this.stopped || timeoutMs === 0 || this.requestsInProgress > 0) return;
    this.timer = setTimeout(() => this.expire(), timeoutMs);
    this.timer.unref();
  }

  private cancelPeriod(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private expire(): void {
    if (this.options.isHeld()) {
      this.restartPeriod();
      return;
    }
    this.stop();
    this.options.onIdle();
  }
}
