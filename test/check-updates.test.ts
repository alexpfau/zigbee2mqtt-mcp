import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { NotSentError, RequestTimeoutError, Z2MClient } from "../src/client.js";
import { createLogger } from "../src/config.js";
import type { RawDevice } from "../src/devices.js";
import { selectTools } from "../src/tools.js";
import { FakeBroker, config } from "./helpers.js";

/**
 * z2m_check_updates against the real client on an in-memory broker, on a
 * mocked clock. Home Assistant gives up on a tool after 30 seconds, so every
 * path that waits must end by the call's limit.
 */

const checkUpdates = selectTools("safe").find((t) => t.name === "z2m_check_updates")!;
const REQUEST = "zigbee2mqtt/bridge/request/device/ota_update/check";
const RESPONSE = "zigbee2mqtt/bridge/response/device/ota_update/check";

const routers = (count: number): RawDevice[] =>
  Array.from({ length: count }, (_, i) => ({ ieee_address: `0x${i + 1}`, type: "Router", friendly_name: `R${i + 1}` }));

/** How the stand-in for Zigbee2MQTT answers a device's check: after `after` ms, or never. */
type Answer = { after: number; error?: string } | "silent";

/** Lets promise callbacks run, including those of timers that just fired. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Moves the mocked clock forward in small steps. The client polls every 25 or
 * 100 ms, and each step needs its promise callbacks run before the next.
 */
async function advance(ms: number) {
  for (let left = ms; left > 0; left -= 25) {
    mock.timers.tick(Math.min(25, left));
    await flush();
  }
}

/** Records how a promise settled, so a test can check it without waiting on it. */
function track<T>(promise: Promise<T>) {
  const state: { done: boolean; value?: T; error?: unknown } = { done: false };
  promise.then(
    (value) => Object.assign(state, { done: true, value }),
    (error) => Object.assign(state, { done: true, error }),
  );
  return state;
}

async function setup({
  devices = routers(3),
  answers = {},
  hold = false,
}: { devices?: RawDevice[]; answers?: Record<string, Answer>; hold?: boolean } = {}) {
  const broker = new FakeBroker();
  broker.retained.set("zigbee2mqtt/bridge/info", { version: "2.6.3" });
  broker.retained.set("zigbee2mqtt/bridge/devices", [
    { ieee_address: "0x0", type: "Coordinator", friendly_name: "Coordinator" },
    ...devices,
  ]);
  /** Devices asked, in order, with the transaction each request carried. */
  const asked: { id: string; transaction: string }[] = [];
  broker.onMessage = (topic, payload) => {
    if (topic !== REQUEST) return;
    const { id, transaction } = payload as { id: string; transaction: string };
    asked.push({ id, transaction });
    const answer = answers[id] ?? { after: 1_000 };
    if (answer === "silent") return;
    setTimeout(() => {
      broker.publish(
        RESPONSE,
        answer.error
          ? { status: "error", error: answer.error, data: { id }, transaction }
          : { status: "ok", data: { id, update_available: false }, transaction },
      );
    }, answer.after);
  };

  /** A server on this broker. */
  const server = async (connect: boolean) => {
    // The connection timeout is longer than any call's limit, so only the
    // limit can end a wait for the connection.
    const client = new Z2MClient(config({ connectTimeoutMs: 60_000 }), createLogger("silent"), { dial: broker.dial });
    if (connect) {
      // Tracked, not awaited: on the mocked clock a connection that never
      // completes would leave the test waiting forever instead of failing.
      const connecting = track(client.connect());
      await advance(300);
      if (!connecting.done) throw new Error("the client did not connect");
      if ("error" in connecting) throw connecting.error;
    }
    /** Starts a call and lets it run until it waits on the clock. */
    const call = async (args: Record<string, unknown> = {}) => {
      const state = track(checkUpdates.handler(args, { client, config: config() }) as Promise<any>);
      await flush();
      return state;
    };
    return { client, call };
  };
  broker.hold = hold;
  const { client, call } = await server(!hold);
  return { broker, client, asked, call, otherServer: () => server(true) };
}

beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 }));
afterEach(() => mock.timers.reset());

describe("z2m_check_updates time limit", () => {
  it("answers by its 20-second limit when every device stays silent, and moves past the device it cut", async () => {
    const { asked, call } = await setup({ answers: { R1: "silent", R2: "silent", R3: "silent" } });
    const first = await call();
    await advance(19_975);
    assert.equal(first.done, false, "gave up on a device before the limit");
    await advance(25);
    assert.equal(first.done, true, "still waiting at the limit");
    const out = first.value;
    assert.equal(out.checked, 1);
    assert.equal(out.remaining, 2);
    assert.equal(out.next_offset, 1);
    assert.equal(out.results[0].device, "R1");
    assert.match(out.results[0].error, /20-second limit \(wait_seconds\).*keeps checking.*z2m_health_report/);
    assert.match(out.note, /Stopped to stay within the 20-second limit.*offset 1 for the remaining 2/);

    const second = await call({ offset: out.next_offset });
    await advance(20_000);
    assert.equal(second.value.results[0].device, "R2");
    assert.deepEqual(asked.map((a) => a.id), ["R1", "R2"], "asked a device it had cut off again");
  });

  it("holds a long timeout_ms to the limit", async () => {
    const { call } = await setup({ answers: { R1: { after: 50_000 } } });
    const state = await call({ timeout_ms: 600_000 });
    await advance(20_000);
    assert.equal(state.done, true, "a long timeout_ms let the call outlast its limit");
    assert.match(state.value.results[0].error, /20-second limit/);
  });

  it("holds a single device to the limit and says where its answer will show", async () => {
    const { call } = await setup({ answers: { R2: "silent" } });
    const state = await call({ device: "R2" });
    await advance(20_000);
    assert.equal(state.done, true);
    assert.equal(state.value.checked, 1);
    assert.equal(state.value.remaining, 0);
    assert.equal(state.value.next_offset, undefined);
    assert.match(state.value.results[0].error, /z2m_get_device/);
  });

  it("moves past a device slower than the limit, whose late answer resolves nothing else", async () => {
    const { asked, call } = await setup({ answers: { R1: { after: 25_000 }, R2: { after: 10_000 } } });
    const first = await call();
    await advance(20_000);
    assert.equal(first.value.next_offset, 1);

    // R1's answer arrives at 25 s, while R2's check waits for its own.
    const second = await call({ offset: 1 });
    await advance(10_000);
    assert.equal(second.done, true);
    assert.deepEqual(second.value.results[0], { device: "R2", id: "R2", update_available: false });
    assert.deepEqual(asked.map((a) => a.id), ["R1", "R2"]);
  });

  it("starts no check with less than half the limit left", async () => {
    const { asked, call } = await setup({ answers: { R1: { after: 10_500 } } });
    const state = await call();
    await advance(10_500);
    assert.equal(state.done, true, "waited on a check it should not have started");
    assert.deepEqual(asked.map((a) => a.id), ["R1"]);
    assert.equal(state.value.checked, 1);
    assert.equal(state.value.next_offset, 1);
    assert.match(state.value.note, /Stopped to stay within/);
  });

  it("with a short timeout_ms, keeps starting checks while that much time is left", async () => {
    const { asked, call } = await setup({
      devices: routers(5),
      answers: { R1: { after: 4_000 }, R2: { after: 4_000 }, R3: { after: 4_000 }, R4: { after: 4_000 } },
    });
    const state = await call({ timeout_ms: 5_000 });
    // R4 starts 12 s in with 8 s left; R5 would start 16 s in with only 4 s left.
    await advance(16_000);
    assert.equal(state.done, true);
    assert.deepEqual(asked.map((a) => a.id), ["R1", "R2", "R3", "R4"]);
  });

  it("treats a per-device timeout shorter than the time left as an ordinary timeout, and goes on", async () => {
    const { call } = await setup({ answers: { R1: "silent" } });
    const state = await call({ timeout_ms: 2_000 });
    await advance(4_000);
    assert.equal(state.done, true);
    assert.equal(state.value.checked, 3);
    assert.match(state.value.results[0].error, /Timed out after 2000ms/);
    assert.equal(state.value.results[1].device, "R2");
    assert.equal(state.value.note, undefined);
  });

  it("fails at the limit while the device list is not in, and leaves the connection to finish", async () => {
    const { broker, call } = await setup({ hold: true });
    const state = await call();
    await advance(20_000);
    assert.equal(state.done, true, "waited past the limit for the connection");
    assert.match(String(state.error), /device list was not in within the call's 20-second limit.*Call again/);
    const connection = broker.connections[0]!;
    assert.equal(connection.ended, false, "the time limit dropped the connection");

    broker.release();
    await advance(300);
    const next = await call();
    await advance(5_000);
    assert.equal(next.value.checked, 3);
    assert.equal(broker.connections.length, 1, "dialed again instead of finishing the first connection");
  });

  it("stops at the cutoff when the connection drops between two devices, and goes on once it is back", async () => {
    const { broker, asked, call } = await setup();
    const connection = broker.connections[0]!;
    broker.onMessage = ((original) => (topic: string, payload: any) => {
      original!(topic, payload);
      // The connection drops right after R1's answer.
      if (topic === RESPONSE && payload.data?.id === "R1") queueMicrotask(() => connection.drop());
    })(broker.onMessage);
    const state = await call();
    await advance(10_000);
    assert.equal(state.done, true, "did not stop at the cutoff while waiting for the connection");
    assert.deepEqual(asked.map((a) => a.id), ["R1"]);
    assert.equal(state.value.checked, 1);
    assert.equal(state.value.next_offset, 1);
    assert.match(state.value.note, /Stopped to stay within/);
    assert.equal(connection.ended, false, "the time limit dropped the connection");

    connection.restore();
    const next = await call({ offset: 1 });
    await advance(5_000);
    assert.deepEqual(next.value.results.map((r: any) => r.device), ["R2", "R3"]);
  });

  it("waits longer when asked to with wait_seconds", async () => {
    const { call } = await setup({ answers: { R1: { after: 50_000 } } });
    const state = await call({ device: "R1", wait_seconds: 120 });
    await advance(50_000);
    assert.equal(state.done, true);
    assert.deepEqual(state.value.results[0], { device: "R1", id: "R1", update_available: false });
  });
});

describe("z2m_check_updates paging", () => {
  it("counts devices that answered, failed or were cut off, from a nonzero offset", async () => {
    const { call } = await setup({
      devices: routers(5),
      answers: { R3: { after: 1_000, error: "Device does not support OTA updates" }, R4: "silent" },
    });
    const state = await call({ offset: 1 });
    await advance(20_000);
    const out = state.value;
    assert.deepEqual(out.results.map((r: any) => r.device), ["R2", "R3", "R4"]);
    assert.equal(out.results[0].update_available, false);
    assert.match(out.results[1].error, /does not support OTA/);
    assert.match(out.results[2].error, /20-second limit/);
    assert.equal(out.checked, 3);
    assert.equal(out.total_candidates, 5);
    assert.equal(out.remaining, 1);
    assert.equal(out.next_offset, 4);
  });

  it("reports nothing to do when no device is mains powered", async () => {
    const { call } = await setup({ devices: [{ ieee_address: "0xe", type: "EndDevice", friendly_name: "E1" }] });
    const state = await call();
    await advance(25);
    assert.deepEqual(state.value, { checked: 0, total_candidates: 0, remaining: 0, results: [] });
  });

  it("ends a sweep on its final page without a next_offset or a note", async () => {
    const { call } = await setup({ devices: routers(5) });
    const state = await call({ offset: 3 });
    await advance(2_000);
    assert.equal(state.value.checked, 2);
    assert.equal(state.value.remaining, 0);
    assert.equal(state.value.next_offset, undefined);
    assert.equal(state.value.note, undefined);
  });

  it("continues after a page that max_devices ended", async () => {
    const { call } = await setup({ devices: routers(5) });
    const state = await call({ max_devices: 2 });
    await advance(2_000);
    assert.equal(state.value.checked, 2);
    assert.equal(state.value.remaining, 3);
    assert.equal(state.value.next_offset, 2);
    assert.equal(state.value.note, undefined);
  });

  it("checks nothing for an offset past the end", async () => {
    const { asked, call } = await setup();
    const state = await call({ offset: 10 });
    await advance(25);
    assert.deepEqual(state.value, { checked: 0, total_candidates: 3, remaining: 0, results: [] });
    assert.equal(asked.length, 0);
  });
});

describe("Z2MClient.request with a deadline", () => {
  it("fails with a NotSentError at the deadline while still connecting, sends nothing, and keeps connecting", async () => {
    const { broker, client } = await setup({ hold: true });
    const state = track(client.request("health_check", {}, 60_000, Date.now() + 5_000));
    await advance(5_000);
    assert.equal(state.done, true, "waited past the deadline for the connection");
    assert.ok(state.error instanceof NotSentError, String(state.error));
    const connection = broker.connections[0]!;
    assert.equal(connection.ended, false);

    broker.release();
    await advance(300);
    assert.equal(connection.published.length, 0, "sent the request after its deadline");
    assert.equal(client.status().connected, true);
  });

  it("stops waiting for the answer at the deadline when its timeout is longer", async () => {
    const { client } = await setup();
    // Nothing answers a health check here.
    const state = track(client.request("health_check", {}, 60_000, Date.now() + 5_000));
    await advance(5_000);
    assert.equal(state.done, true, "waited past the deadline for an answer");
    assert.ok(state.error instanceof RequestTimeoutError, String(state.error));
  });

  it("sends a request without a deadline as before, even with a zero timeout", async () => {
    const { broker, client } = await setup();
    const state = track(client.request("health_check", {}, 0));
    await flush();
    await advance(25);
    assert.equal(broker.connections[0]!.published.length, 1, "the request was not sent");
    assert.ok(state.error instanceof RequestTimeoutError, String(state.error));
  });
});

describe("two servers on one broker", () => {
  it("never take each other's answers, though both see every response", async () => {
    const { broker, client, otherServer } = await setup();
    const other = await otherServer();
    // Nothing answers a health check here; the test does.
    const mine = track(client.request("health_check"));
    const theirs = track(other.client.request("health_check"));
    await flush();
    const sent = (index: number) =>
      JSON.parse(broker.connections[index]!.published.at(-1)!.payload) as { transaction: string };
    const [a, b] = [sent(0).transaction, sent(1).transaction];
    assert.notEqual(a, b, "both servers sent the same transaction");

    broker.publish("zigbee2mqtt/bridge/response/health_check", { status: "ok", data: { for: "a" }, transaction: a });
    await flush();
    assert.deepEqual(mine.value, { for: "a" });
    assert.equal(theirs.done, false, "the other server took this server's answer");

    broker.publish("zigbee2mqtt/bridge/response/health_check", { status: "ok", data: { for: "b" }, transaction: b });
    await flush();
    assert.deepEqual(theirs.value, { for: "b" });
  });

  it("do not take a late answer to a check that ran out of time for their own", async () => {
    const { asked, call, otherServer } = await setup({
      answers: { R1: { after: 25_000 }, R2: { after: 10_000 }, R3: { after: 10_000 } },
    });
    const other = await otherServer();
    const cut = await call({ device: "R1" });
    await advance(20_000);
    assert.match(cut.value.results[0].error, /20-second limit/);

    // R1's late answer arrives 5 s into both of these checks.
    const next = await call({ device: "R2" });
    const theirs = await other.call({ device: "R3" });
    await advance(5_100);
    assert.equal(asked.length, 3);
    assert.equal(next.done, false, "a late answer satisfied this server's next check");
    assert.equal(theirs.done, false, "a late answer satisfied the other server's check");
    await advance(4_900);
    assert.deepEqual(next.value.results, [{ device: "R2", id: "R2", update_available: false }]);
    assert.deepEqual(theirs.value.results, [{ device: "R3", id: "R3", update_available: false }]);
  });
});
