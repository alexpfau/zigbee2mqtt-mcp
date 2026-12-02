import { NotSentError, RequestTimeoutError, beforeDeadline, type Z2MClient } from "./client.js";

/**
 * How long one check may run. Timing out stops only this server's wait, not
 * the adapter's backup, so this is set well past a slow backup: until then no
 * second check starts.
 */
export const CHECK_TIMEOUT_MS = 3 * 60_000;

/** How long an outcome that came after every call gave up is kept for the next call. */
export const KEEP_MS = 5 * 60_000;

const ASK_AGAIN_SECONDS = 10;

type Outcome = { ok: true; data: unknown } | { ok: false; error: unknown };

interface Running {
  startedAt: number;
  outcome: Promise<Outcome>;
}

/**
 * Zigbee2MQTT answers coordinator_check by reading a full backup from the
 * adapter, which a slow coordinator can take longer over than Home Assistant
 * waits for a tool. So one check runs at a time, a call waits for it only up
 * to its own limit, and an outcome that comes after every call gave up is
 * kept for the next call instead of asking the adapter again.
 */
export class CoordinatorChecker {
  private running?: Running;
  private kept?: { at: number; outcome: Outcome };
  /** Stops listening for the late answer of a check that timed out. */
  private stopListening?: () => void;

  constructor(private readonly client: Z2MClient) {}

  async check(waitMs: number): Promise<unknown> {
    const deadline = Date.now() + waitMs;
    const limit = `${waitMs / 1000}-second limit (wait_seconds)`;

    const kept = this.takeKept();
    if (kept) return kept;
    // Taken before connecting, so a call that joins a running check gets its
    // outcome even if it comes in while the connection is set up.
    let run = this.running;
    // Also for a call that joins: connect() is what brings back a connection
    // that stopped retrying, and the answer needs one.
    await this.connect(deadline, limit);
    if (!run) {
      // A timed-out check's late answer may have come in while this call waited for the connection.
      const late = this.takeKept();
      if (late) return late;
      // Another call may have started one meanwhile.
      run = this.running ?? this.start();
    }

    let outcome = await within(run.outcome, deadline - Date.now());
    // The check's own timeout can fall due with this call's, and ends it moments later.
    if (!outcome && Date.now() - run.startedAt >= CHECK_TIMEOUT_MS) outcome = await within(run.outcome, 1_000);
    // This call reports it, so it is no longer kept for the next.
    if (outcome && this.kept?.outcome === outcome) this.kept = undefined;

    if (!outcome) {
      return {
        running: true,
        started_seconds_ago: Math.round((Date.now() - run.startedAt) / 1000),
        ask_again_in_seconds: ASK_AGAIN_SECONDS,
        note:
          `The coordinator has not answered within the call's ${limit}. Zigbee2MQTT checks by reading a ` +
          "backup from the adapter, which takes longer while the adapter is busy or struggling. The check " +
          `carries on for up to ${CHECK_TIMEOUT_MS / 60_000} minutes; call again in about ${ASK_AGAIN_SECONDS} ` +
          "seconds for its answer, which does not start another check.",
      };
    }
    if (outcome.ok) return outcome.data;
    throw failure(outcome.error);
  }

  private connect(deadline: number, limit: string): Promise<void> {
    return beforeDeadline(deadline, () => this.client.connect(), () => notConnected(limit));
  }

  /** The kept outcome as this call's answer, once, if it is recent enough. */
  private takeKept(): unknown {
    const kept = this.kept;
    this.kept = undefined;
    const now = Date.now();
    if (!kept || now - kept.at >= KEEP_MS) return undefined;
    const age = Math.round((now - kept.at) / 1000);
    if (!kept.outcome.ok) throw failure(kept.outcome.error, age);
    return { ...(kept.outcome.data as object), checked_at: new Date(kept.at).toISOString(), age_seconds: age };
  }

  private start(): Running {
    this.stopListening?.();
    const outcome = this.client.request("coordinator_check", {}, CHECK_TIMEOUT_MS).then(
      (data): Outcome => ({ ok: true, data }),
      (error: unknown): Outcome => ({ ok: false, error }),
    );
    const run: Running = { startedAt: Date.now(), outcome };
    // Registered before any call waits on the outcome, so it runs first, and a
    // call that reports the outcome finds it kept and clears it.
    void outcome.then((settled) => {
      this.running = undefined;
      this.kept = { at: Date.now(), outcome: settled };
      if (!settled.ok && settled.error instanceof RequestTimeoutError) this.listenLate(settled.error.transaction);
    });
    this.running = run;
    return run;
  }

  /**
   * Timing out ends only this server's wait: the adapter may still finish its
   * backup. Its answer is kept when it comes, unless a newer check has started
   * by then, which also stops listening for it.
   */
  private listenLate(transaction: string): void {
    const stop = this.client.onResponse("coordinator_check", (response) => {
      if (response.transaction !== transaction) return;
      stop();
      this.stopListening = undefined;
      const outcome: Outcome =
        response.status === "ok"
          ? { ok: true, data: response.data }
          : { ok: false, error: new Error(response.error ?? "Zigbee2MQTT returned an error for coordinator_check") };
      this.kept = { at: Date.now(), outcome };
    });
    this.stopListening = stop;
  }
}

function notConnected(limit: string): NotSentError {
  return new NotSentError(
    `The connection to the MQTT broker was not up within the call's ${limit}, so no coordinator check was ` +
      "sent or awaited. Setting up the connection carries on. Call again shortly.",
  );
}

/** The error a call reports for a check that failed, `age` seconds ago if it was kept. */
function failure(error: unknown, age?: number): Error {
  const reason =
    error instanceof RequestTimeoutError
      ? `The coordinator did not answer the check within ${CHECK_TIMEOUT_MS / 60_000} minutes, so this ` +
        "server stopped waiting. The adapter may be overloaded or failing; z2m_get_logs may show why. If it " +
        "still answers before the next call, that call returns the answer. Otherwise calling again starts " +
        "a new check."
      : `${error instanceof Error ? error.message : String(error)}`.replace(/(?<![.!?])$/, ".") +
        " Calling again starts a new check.";
  const when = age === undefined ? "" : `The coordinator check that ended ${age} seconds ago failed: `;
  return new Error(`${when}${reason}`);
}

/** The outcome if it settles within `ms`, else undefined. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  if (ms <= 0) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const elapsed = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ms)));
    return await Promise.race([promise, elapsed]);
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
