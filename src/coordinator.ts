import { NotSentError, RequestTimeoutError, beforeDeadline, type Z2MClient } from "./client.js";

/** How long Zigbee2MQTT gets to answer one check. */
export const CHECK_TIMEOUT_MS = 60_000;

/** How long an answer that came after every call gave up is kept for the next call. */
export const KEEP_MS = 5 * 60_000;

const ASK_AGAIN_SECONDS = 10;

type Outcome = { ok: true; data: unknown } | { ok: false; error: unknown };

interface Running {
  startedAt: number;
  outcome: Promise<Outcome>;
  /** Calls waiting on this check right now. */
  waiting: number;
}

/**
 * Zigbee2MQTT answers coordinator_check by reading a full backup from the
 * adapter, which a slow coordinator can take longer over than Home Assistant
 * waits for a tool. So one check runs at a time, a call waits for it only up
 * to its own limit, and an answer that comes after every call gave up is kept
 * for the next call instead of asking the adapter again.
 */
export class CoordinatorChecker {
  private running?: Running;
  private kept?: { at: number; data: unknown };

  constructor(private readonly client: Z2MClient) {}

  async check(waitMs: number): Promise<unknown> {
    const calledAt = Date.now();
    const deadline = calledAt + waitMs;
    const limit = `${waitMs / 1000}-second limit (wait_seconds)`;

    if (!this.running) {
      const kept = this.kept;
      this.kept = undefined;
      if (kept && calledAt - kept.at < KEEP_MS) {
        return {
          ...(kept.data as object),
          checked_at: new Date(kept.at).toISOString(),
          age_seconds: Math.round((calledAt - kept.at) / 1000),
        };
      }
      await beforeDeadline(
        deadline,
        () => this.client.connect(),
        () =>
          new NotSentError(
            `The coordinator check was not sent within the call's ${limit}: the connection to the MQTT broker ` +
              "is still being set up, and carries on. Call again shortly.",
          ),
      );
      // Another call may have started one while this one waited for the connection.
      if (!this.running) this.running = this.start();
    }

    const run = this.running;
    run.waiting++;
    let outcome: Outcome | undefined;
    try {
      outcome = await within(run.outcome, deadline - Date.now());
      // The check's own timeout can fall due with this call's, and ends it moments later.
      if (!outcome && Date.now() - run.startedAt >= CHECK_TIMEOUT_MS) outcome = await within(run.outcome, 1_000);
    } finally {
      run.waiting--;
    }

    if (!outcome) {
      return {
        running: true,
        started_seconds_ago: Math.round((Date.now() - run.startedAt) / 1000),
        ask_again_in_seconds: ASK_AGAIN_SECONDS,
        note:
          `The coordinator has not answered within the call's ${limit}. Zigbee2MQTT checks by reading a ` +
          "backup from the adapter, which takes longer while the adapter is busy or struggling. The check " +
          `carries on for up to ${CHECK_TIMEOUT_MS / 1000} seconds; call again in about ${ASK_AGAIN_SECONDS} ` +
          "seconds for its answer, which does not start another check.",
      };
    }
    if (outcome.ok) return outcome.data;
    if (outcome.error instanceof RequestTimeoutError) {
      throw new Error(
        `The coordinator did not answer the check within ${CHECK_TIMEOUT_MS / 1000} seconds. The adapter may ` +
          "be overloaded or failing; z2m_get_logs may show why. Calling again starts a new check.",
      );
    }
    throw outcome.error;
  }

  private start(): Running {
    const outcome = this.client.request("coordinator_check", {}, CHECK_TIMEOUT_MS).then(
      (data): Outcome => ({ ok: true, data }),
      (error: unknown): Outcome => ({ ok: false, error }),
    );
    const run: Running = { startedAt: Date.now(), outcome, waiting: 0 };
    // Registered before any call waits on the outcome, so it runs first: a
    // waiting call that gets the answer means it is not kept.
    void outcome.then((settled) => {
      this.running = undefined;
      if (settled.ok && run.waiting === 0) this.kept = { at: Date.now(), data: settled.data };
    });
    return run;
  }
}

/** The outcome if it settles within `ms`, else undefined. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  if (ms <= 0) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

const checkers = new WeakMap<Z2MClient, CoordinatorChecker>();

/** The checker for this MQTT client, shared by every call and every MCP client in the process. */
export function coordinatorChecker(client: Z2MClient): CoordinatorChecker {
  let checker = checkers.get(client);
  if (!checker) {
    checker = new CoordinatorChecker(client);
    checkers.set(client, checker);
  }
  return checker;
}
