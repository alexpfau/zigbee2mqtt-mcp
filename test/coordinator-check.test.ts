import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { NotSentError, Z2MClient } from "../src/client.js";
import { createLogger } from "../src/config.js";
import { selectTools } from "../src/tools.js";
import { FakeBroker, config } from "./helpers.js";

/**
 * z2m_coordinator_check against the real client on an in-memory broker, on a
 * mocked clock. Home Assistant gives up on a tool after 30 seconds, and
 * Zigbee2MQTT answers by reading a backup from the adapter, which a slow
 * coordinator can take a minute over.
 */

const coordinatorCheck = selectTools("off").find((t) => t.name === "z2m_coordinator_check")!;
const REQUEST = "zigbee2mqtt/bridge/request/coordinator_check";
const RESPONSE = "zigbee2mqtt/bridge/response/coordinator_check";

const MISSING = { missing_routers: [{ ieee_address: "0x1", friendly_name: "R1" }] };

/** How the stand-in for Zigbee2MQTT answers each check, in order: after `after` ms, or never. */
type Answer = { after: number; error?: string } | "silent";

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function advance(ms: number) {
  for (let left = ms; left > 0; left -= 25) {
    mock.timers.tick(Math.min(25, left));
    await flush();
  }
}

function track<T>(promise: Promise<T>) {
  const state: { done: boolean; value?: T; error?: unknown } = { done: false };
  promise.then(
    (value) => Object.assign(state, { done: true, value }),
    (error) => Object.assign(state, { done: true, error }),
  );
  return state;
}

async function setup({ answers = [], hold = false }: { answers?: Answer[]; hold?: boolean } = {}) {
  const broker = new FakeBroker();
  broker.retained.set("zigbee2mqtt/bridge/info", { version: "2.6.3" });
  broker.retained.set("zigbee2mqtt/bridge/devices", [
    { ieee_address: "0x0", type: "Coordinator", friendly_name: "Coordinator" },
  ]);
  broker.hold = hold;
  /** Checks asked for, by time. */
  const asked: number[] = [];
  broker.onMessage = (topic, payload) => {
    if (topic !== REQUEST) return;
    const { transaction } = payload as { transaction: string };
    const answer = answers[asked.length] ?? { after: 1_000 };
    asked.push(Date.now());
    if (answer === "silent") return;
    setTimeout(() => {
      broker.publish(
        RESPONSE,
        answer.error
          ? { status: "error", error: answer.error, data: {}, transaction }
          : { status: "ok", data: MISSING, transaction },
      );
    }, answer.after);
  };
  const client = new Z2MClient(config({ connectTimeoutMs: 60_000 }), createLogger("silent"), { dial: broker.dial });
  if (!hold) {
    const connecting = track(client.connect());
    await advance(300);
    if (!connecting.done) throw new Error("the client did not connect");
  }
  const call = async (args: Record<string, unknown> = {}) => {
    const state = track(coordinatorCheck.handler(args, { client, config: config() }) as Promise<any>);
    await flush();
    return state;
  };
  return { broker, asked, call };
}

beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 }));
afterEach(() => mock.timers.reset());

describe("z2m_coordinator_check time limit", () => {
  it("returns the coordinator's answer as it comes", async () => {
    const { call } = await setup();
    const state = await call();
    await advance(1_000);
    assert.deepEqual(state.value, MISSING);
  });

  it("answers by its 20-second limit while the coordinator stays silent, saying the check carries on", async () => {
    const { call } = await setup({ answers: ["silent"] });
    const state = await call();
    await advance(19_975);
    assert.equal(state.done, false, "gave up before the limit");
    await advance(25);
    assert.equal(state.done, true, "still waiting at the limit");
    assert.equal(state.value.running, true);
    assert.equal(state.value.started_seconds_ago, 20);
    assert.equal(state.value.ask_again_in_seconds, 10);
    assert.match(state.value.note, /20-second limit \(wait_seconds\).*carries on.*does not start another check/);
  });

  it("joins a check that is running instead of asking the adapter again", async () => {
    const { asked, call } = await setup({ answers: [{ after: 30_000 }] });
    const first = await call();
    await advance(20_000);
    assert.equal(first.value.running, true);
    const second = await call();
    await advance(10_000);
    assert.equal(asked.length, 1, "asked the adapter for a second backup");
    assert.deepEqual(second.value, MISSING);
  });

  it("keeps an answer that came after every call gave up, for the next call only", async () => {
    const { asked, call } = await setup({ answers: [{ after: 25_000 }, { after: 1_000 }] });
    await call();
    await advance(30_000);

    const next = await call();
    assert.equal(next.done, true, "waited instead of returning the kept answer");
    assert.deepEqual(next.value.missing_routers, MISSING.missing_routers);
    assert.equal(next.value.checked_at, new Date(1_000_300 + 25_000).toISOString());
    assert.equal(next.value.age_seconds, 5);
    assert.equal(asked.length, 1, "asked again despite a kept answer");

    const after = await call();
    await advance(1_000);
    assert.equal(asked.length, 2, "returned the kept answer twice");
    assert.deepEqual(after.value, MISSING);
  });

  it("asks again once a kept answer is five minutes old", async () => {
    const { asked, call } = await setup({ answers: [{ after: 25_000 }, { after: 1_000 }] });
    await call();
    await advance(25_000);
    await advance(5 * 60_000 - 25);
    const fresh = await call();
    assert.equal(fresh.done, true, "dropped a kept answer before it was five minutes old");
    assert.equal(fresh.value.age_seconds, 300);

    const { asked: asked2, call: call2 } = await setup({ answers: [{ after: 25_000 }, { after: 1_000 }] });
    await call2();
    await advance(25_000);
    await advance(5 * 60_000);
    const stale = await call2();
    await advance(1_000);
    assert.equal(asked2.length, 2, "returned an answer five minutes old");
    assert.deepEqual(stale.value, MISSING);
    assert.equal(asked.length, 1);
  });

  it("does not keep an answer a waiting call already returned", async () => {
    const { asked, call } = await setup({ answers: [{ after: 1_000 }, { after: 1_000 }] });
    const first = await call();
    await advance(1_000);
    assert.deepEqual(first.value, MISSING);
    const second = await call();
    assert.equal(second.done, false, "returned the first call's answer again");
    await advance(1_000);
    assert.equal(asked.length, 2);
  });

  it("passes Zigbee2MQTT's error through and keeps nothing", async () => {
    const message = "Coordinator does not coordinator check because it doesn't support backups";
    const { asked, call } = await setup({ answers: [{ after: 25_000, error: message }, { after: 100, error: message }] });
    await call();
    await advance(25_000);
    const next = await call();
    await advance(100);
    assert.equal(asked.length, 2, "kept an error instead of asking again");
    assert.match(String(next.error), /doesn't support backups/);
  });

  it("gives up on a check after a minute, says so, and starts a new one on the next call", async () => {
    const { asked, call } = await setup({ answers: ["silent", { after: 1_000 }] });
    const waiting = await call({ wait_seconds: 60 });
    await advance(59_975);
    assert.equal(waiting.done, false);
    await advance(25);
    assert.match(String(waiting.error), /did not answer the check within 60 seconds.*starts a new check/);

    const next = await call();
    await advance(1_000);
    assert.equal(asked.length, 2);
    assert.deepEqual(next.value, MISSING);
  });

  it("tells a call that joined late when the check gives up", async () => {
    const { call } = await setup({ answers: ["silent"] });
    await call();
    await advance(45_000);
    const late = await call();
    await advance(15_000);
    assert.equal(late.done, true, "waited past the check's end");
    assert.match(String(late.error), /did not answer the check within 60 seconds/);
  });

  it("keeps nothing from a check that gave up after every call stopped waiting", async () => {
    const { asked, call } = await setup({ answers: ["silent", { after: 1_000 }] });
    await call();
    await advance(60_000);
    const next = await call();
    assert.equal(next.done, false);
    await advance(1_000);
    assert.equal(asked.length, 2);
    assert.deepEqual(next.value, MISSING);
  });

  it("waits longer when asked to with wait_seconds", async () => {
    const { call } = await setup({ answers: [{ after: 40_000 }] });
    const state = await call({ wait_seconds: 45 });
    await advance(40_000);
    assert.deepEqual(state.value, MISSING);
  });

  it("fails at the limit while still connecting, sends nothing, and leaves the connection to finish", async () => {
    const { broker, asked, call } = await setup({ hold: true });
    const state = await call();
    await advance(20_000);
    assert.equal(state.done, true, "waited past the limit for the connection");
    assert.ok(state.error instanceof NotSentError, String(state.error));
    assert.match(String(state.error), /not sent within the call's 20-second limit.*Call again shortly/);
    const connection = broker.connections[0]!;
    assert.equal(connection.ended, false, "the time limit dropped the connection");

    broker.release();
    await advance(300);
    assert.equal(asked.length, 0, "sent the check after its call gave up");
    const next = await call();
    await advance(1_000);
    assert.deepEqual(next.value, MISSING);
    assert.equal(broker.connections.length, 1);
  });

  it("sends one check for calls that waited for the same connection", async () => {
    const { broker, asked, call } = await setup({ hold: true });
    const first = await call();
    const second = await call();
    broker.release();
    await advance(1_300);
    assert.equal(asked.length, 1, "each call that waited for the connection sent its own check");
    assert.deepEqual(first.value, MISSING);
    assert.deepEqual(second.value, MISSING);
  });
});
