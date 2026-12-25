/**
 * Pure-TypeScript supervisor for computer-use safety.
 * Implements a fail-closed supervisor pattern to prevent runaway desktop automation.
 */

export const HEARTBEAT_FRESH_MS = 2000;
export const HOST_HEARTBEAT_INTERVAL_MS = 500;

export class ComputerSupervisor {
  #suspended = false;
  #killSwitchLive = false;
  #lastHeartbeatMs = 0;
  #heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  constructor(options?: { killSwitchLive?: boolean }) {
    this.#killSwitchLive = options?.killSwitchLive ?? false;
  }

  get inputAllowed(): boolean {
    // If the kill switch is not live, we fail closed.
    if (!this.#killSwitchLive) return false;
    // If the heartbeat is stale, we fail closed.
    if (Date.now() - this.#lastHeartbeatMs >= HEARTBEAT_FRESH_MS) return false;
    // If suspended by user, we fail closed.
    if (this.#suspended) return false;
    return true;
  }

  get isSuspended(): boolean {
    return this.#suspended;
  }

  get isKillSwitchLive(): boolean {
    return this.#killSwitchLive;
  }

  get lastHeartbeatMs(): number {
    return this.#lastHeartbeatMs;
  }

  setKillSwitchLive(live: boolean) {
    this.#killSwitchLive = live;
    if (!live) this.#clearTimer();
  }

  /**
   * Host-owned liveness timer bound to `/computer on` (or config enablement).
   * Calls `heartbeat()` periodically while active and unrefs the timer so it
   * never keeps the process alive on exit.
   */
  startHostHeartbeat(intervalMs = HOST_HEARTBEAT_INTERVAL_MS) {
    this.#clearTimer();
    this.#killSwitchLive = true;
    this.#suspended = false;
    this.heartbeat();
    const safeInterval = Math.max(50, Math.min(intervalMs, Math.floor(HEARTBEAT_FRESH_MS / 2)));
    this.#heartbeatTimer = setInterval(() => {
      if (this.#killSwitchLive && !this.#suspended) {
        this.heartbeat();
      }
    }, safeInterval);
    this.#heartbeatTimer.unref?.();
  }

  stopHostHeartbeat() {
    this.#clearTimer();
    this.#killSwitchLive = false;
  }

  triggerStop() {
    this.#suspended = true;
    this.#clearTimer();
  }

  reset() {
    // Only human interaction should call this.
    this.#suspended = false;
    this.heartbeat(); // refresh heartbeat on reset
  }

  heartbeat() {
    this.#lastHeartbeatMs = Date.now();
  }

  #clearTimer() {
    if (this.#heartbeatTimer !== undefined) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = undefined;
    }
  }
}

// Global singleton instance for the process
export const computerSupervisor = new ComputerSupervisor();
