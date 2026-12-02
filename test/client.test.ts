import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer as createTcpServer, type Socket } from "node:net";
import { describe, it } from "node:test";
import type { MqttClient } from "mqtt";
import { BrokerAuthError, RequestTimeoutError, Z2MClient, isAuthRefusal, waiterKey, type BridgeResponse } from "../src/client.js";
import { createLogger, type Config } from "../src/config.js";
import { config } from "./helpers.js";

/** No broker involved: messages are fed straight into the routing entry point. */
function client(overrides: Partial<Config> = {}) {
  const c = new Z2MClient(config(overrides), createLogger("silent"));
  const feed = (topic: string, payload: unknown) =>
    c.handleMessage(topic, Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload)));
  // The waiter registry is private; reaching it is the only way to exercise
  // response correlation without a live broker.
  const waiters = (c as unknown as { waiters: Map<string, (r: BridgeResponse) => void> }).waiters;
  return { c, feed, waiters };
}

describe("Z2MClient message handling", () => {
  it("caches bridge topics", () => {
    const { c, feed } = client();
    feed("zigbee2mqtt/bridge/info", { version: "2.12.1" });
    feed("zigbee2mqtt/bridge/devices", []);
    assert.equal(c.status().cached.bridge_topics, 2);
  });

  it("ignores the echo of its own outbound requests", () => {
    // We subscribe to the whole base topic, so everything we publish comes
    // straight back. Caching it would inflate the diagnostic counts and
    // satisfy the post-write refresh guard before Zigbee2MQTT republishes.
    const { c, feed } = client();
    feed("zigbee2mqtt/bridge/info", { version: "2.12.1" });
    const before = c.status().cached.bridge_topics;
    feed("zigbee2mqtt/bridge/request/device/rename", { from: "a", to: "b", transaction: "mcp-1" });
    feed("zigbee2mqtt/bridge/request/health_check", { transaction: "mcp-2" });
    assert.equal(c.status().cached.bridge_topics, before, "an outbound request was cached as bridge state");
  });

  it("keeps only the latest payload per topic", () => {
    const { c, feed } = client();
    feed("zigbee2mqtt/bridge/info", { version: "1" });
    feed("zigbee2mqtt/bridge/info", { version: "2" });
    assert.equal(c.status().cached.bridge_topics, 1);
  });

  it("ignores traffic outside the base topic", () => {
    const { c, feed } = client();
    feed("homeassistant/status", "online");
    feed("zigbee2mqtt-other/bridge/info", { version: "1" });
    const status = c.status();
    assert.equal(status.cached.bridge_topics, 0);
    assert.equal(status.last_message_at, null, "a foreign topic counted as activity");
  });

  it("records device state and availability separately", () => {
    const { c, feed } = client();
    feed("zigbee2mqtt/lamp", { linkquality: 80 });
    feed("zigbee2mqtt/lamp/availability", { state: "online" });
    const status = c.status();
    assert.equal(status.cached.device_state, 1);
    assert.equal(status.cached.availability, 1);
  });

  it("does not record set and get commands as device state", () => {
    const { c, feed } = client();
    feed("zigbee2mqtt/lamp/set", { state: "ON" });
    feed("zigbee2mqtt/lamp/get", { state: "" });
    assert.equal(c.status().cached.device_state, 0);
  });

  it("ignores a state payload that is not an object", () => {
    const { c, feed } = client();
    feed("zigbee2mqtt/lamp", "ON");
    assert.equal(c.status().cached.device_state, 0);
  });

  it("accepts a plain-text availability payload", () => {
    const { c, feed } = client();
    feed("zigbee2mqtt/lamp/availability", "online");
    assert.equal(c.status().cached.availability, 1);
  });

  it("buffers bridge log lines with a timestamp", () => {
    const { c, feed } = client();
    feed("zigbee2mqtt/bridge/logging", { level: "warning", message: "slow", namespace: "z2m" });
    const [entry] = c.recentLogs();
    assert.equal(entry?.level, "warning");
    assert.equal(entry?.message, "slow");
    assert.equal(entry?.namespace, "z2m");
    assert.ok(!Number.isNaN(Date.parse(entry!.received_at)));
  });

  it("buffers bridge events", () => {
    const { c, feed } = client();
    feed("zigbee2mqtt/bridge/event", { type: "device_joined", data: { friendly_name: "lamp" } });
    const [event] = c.recentEvents();
    assert.equal(event?.type, "device_joined");
    assert.deepEqual(event?.data, { friendly_name: "lamp" });
  });

  it("scrubs a token out of a relayed log line whose query holds an @", () => {
    const { c, feed } = client();
    feed("zigbee2mqtt/bridge/logging", {
      level: "info",
      message: "Connecting to MQTT server at wss://broker.example?user=alice@example.com&token=example-secret",
    });
    const [entry] = c.recentLogs();
    assert.equal(entry!.message, "Connecting to MQTT server at wss://broker.example?***");
  });

  it("scrubs credentials out of relayed bridge logs", () => {
    // Zigbee2MQTT logs its own broker URL at startup, credentials included,
    // and z2m_get_logs hands those lines to the model verbatim.
    const { c, feed } = client({ password: "hunter2secret" });
    feed("zigbee2mqtt/bridge/logging", {
      level: "info",
      message: "Connecting to MQTT server at mqtt://alice:hunter2secret@192.0.2.1:1883",
    });
    const [entry] = c.recentLogs();
    assert.ok(!entry!.message.includes("hunter2secret"), entry!.message);
    assert.ok(entry!.message.includes("192.0.2.1"), "host should stay visible");
  });

  it("defaults an event with no type rather than dropping it", () => {
    const { c, feed } = client();
    feed("zigbee2mqtt/bridge/event", { data: {} });
    assert.equal(c.recentEvents()[0]?.type, "unknown");
  });

  it("bounds the log buffer so a chatty bridge cannot exhaust memory", () => {
    const { c, feed } = client();
    for (let i = 0; i < 1_100; i++) feed("zigbee2mqtt/bridge/logging", { level: "info", message: `#${i}` });
    const logs = c.recentLogs();
    assert.equal(logs.length, 1_000);
    assert.equal(logs.at(-1)?.message, "#1099", "the newest entry was evicted instead of the oldest");
  });

  it("bounds the event buffer", () => {
    const { c, feed } = client();
    for (let i = 0; i < 250; i++) feed("zigbee2mqtt/bridge/event", { type: `e${i}`, data: {} });
    assert.equal(c.recentEvents().length, 200);
    assert.equal(c.recentEvents().at(-1)?.type, "e249");
  });

  it("survives malformed JSON on any topic", () => {
    const { c, feed } = client();
    assert.doesNotThrow(() => {
      feed("zigbee2mqtt/bridge/info", "{not json");
      feed("zigbee2mqtt/bridge/logging", "{not json");
      feed("zigbee2mqtt/bridge/event", "{not json");
      feed("zigbee2mqtt/lamp", "{not json");
    });
    assert.equal(c.status().cached.bridge_topics, 1, "a malformed bridge payload was dropped entirely");
  });

  it("honors a custom base topic", () => {
    const { c, feed } = client({ baseTopic: "z2m/prod" });
    feed("z2m/prod/bridge/info", { version: "1" });
    feed("zigbee2mqtt/bridge/info", { version: "1" });
    assert.equal(c.status().cached.bridge_topics, 1);
  });
});

describe("Z2MClient.status", () => {
  it("reports disconnected without attempting to connect", () => {
    const { c } = client();
    const status = c.status();
    assert.equal(status.connected, false);
    assert.equal(status.last_message_at, null);
  });

  it("redacts credentials embedded in the broker URL", () => {
    const { c } = client({ mqttUrl: "mqtt://alice:hunter2@broker.invalid:1883" });
    assert.ok(!JSON.stringify(c.status()).includes("hunter2"), "broker password leaked");
  });

  it("never includes the configured password", () => {
    const { c } = client({ username: "alice", password: "hunter2" });
    const serialized = JSON.stringify(c.status());
    assert.ok(!serialized.includes("hunter2"), "password leaked");
    assert.equal(c.status().authenticated, true);
  });

  it("describes the TLS posture", () => {
    assert.equal(client({ mqttUrl: "mqtts://broker.invalid:8883" }).c.status().tls.enabled, true);
    assert.equal(client({ mqttUrl: "wss://broker.invalid/mqtt" }).c.status().tls.enabled, true);
    assert.equal(client({ mqttUrl: "mqtt://broker.invalid:1883" }).c.status().tls.enabled, false);
    assert.equal(client({ rejectUnauthorized: false }).c.status().tls.reject_unauthorized, false);
  });

  it("timestamps the most recent message", () => {
    const { c, feed } = client();
    feed("zigbee2mqtt/bridge/info", { version: "1" });
    const at = c.status().last_message_at;
    assert.ok(at !== null && Date.now() - Date.parse(at) < 5_000);
  });
});

describe("bridge request correlation", () => {
  // A mismatch between how request() builds the waiter key and how the response
  // handler looks it up would make every write tool time out against a live
  // bridge while the rest of the suite stayed green.
  const RESPONSE = "zigbee2mqtt/bridge/response/device/rename";

  it("resolves the waiter registered for the matching transaction", () => {
    const { feed, waiters } = client();
    let seen: BridgeResponse | undefined;
    waiters.set(waiterKey("device/rename", "mcp-1"), (r) => {
      seen = r;
    });
    feed(RESPONSE, { status: "ok", data: { from: "a", to: "b" }, transaction: "mcp-1" });
    assert.deepEqual(seen?.data, { from: "a", to: "b" });
  });

  it("ignores a response for a different transaction", () => {
    const { feed, waiters } = client();
    let called = false;
    waiters.set(waiterKey("device/rename", "mcp-1"), () => {
      called = true;
    });
    feed(RESPONSE, { status: "ok", transaction: "mcp-2" });
    assert.equal(called, false, "a response was delivered to the wrong waiter");
  });

  it("ignores a response for a different sub-topic", () => {
    const { feed, waiters } = client();
    let called = false;
    waiters.set(waiterKey("device/remove", "mcp-1"), () => {
      called = true;
    });
    feed(RESPONSE, { status: "ok", transaction: "mcp-1" });
    assert.equal(called, false);
  });

  it("delivers an error response so the caller can reject", () => {
    const { feed, waiters } = client();
    let seen: BridgeResponse | undefined;
    waiters.set(waiterKey("device/rename", "mcp-1"), (r) => {
      seen = r;
    });
    feed(RESPONSE, { status: "error", error: "Device not found", transaction: "mcp-1" });
    assert.equal(seen?.status, "error");
    assert.equal(seen?.error, "Device not found");
  });

  it("matches a response that carries no transaction", () => {
    // Older Zigbee2MQTT versions omit it; the key must degrade the same way.
    const { feed, waiters } = client();
    let called = false;
    waiters.set(waiterKey("device/rename", undefined), () => {
      called = true;
    });
    feed(RESPONSE, { status: "ok" });
    assert.equal(called, true);
  });

  it("survives a malformed response without invoking the waiter", () => {
    const { feed, waiters } = client();
    let called = false;
    waiters.set(waiterKey("device/rename", "mcp-1"), () => {
      called = true;
    });
    assert.doesNotThrow(() => feed(RESPONSE, "not json"));
    assert.equal(called, false);
  });

  it("does not treat a malformed response as a transaction-less one", () => {
    // Unparseable payloads must be dropped, not coerced into an empty object
    // that would then match a waiter registered without a transaction.
    const { feed, waiters } = client();
    let called = false;
    waiters.set(waiterKey("device/rename", undefined), () => {
      called = true;
    });
    feed(RESPONSE, "not json");
    assert.equal(called, false, "a malformed payload resolved a waiter");
  });

  it("keys a numeric transaction the same way as a string", () => {
    assert.equal(waiterKey("device/rename", 7), waiterKey("device/rename", "7"));
  });

  it("passes every response on a sub-topic to its listeners, in order and before the waiting request", () => {
    const { c, feed, waiters } = client();
    const order: string[] = [];
    let other = 0;
    c.onResponse("networkmap", (r) => order.push(`listener ${r.transaction}`));
    c.onResponse("device/rename", () => other++);
    waiters.set(waiterKey("networkmap", "mcp-1"), (r) => order.push(`waiter ${r.transaction}`));
    feed("zigbee2mqtt/bridge/response/networkmap", { status: "ok", transaction: "mcp-1" });
    feed("zigbee2mqtt/bridge/response/networkmap", { status: "ok", transaction: "frontend-7" });
    assert.deepEqual(order, ["listener mcp-1", "waiter mcp-1", "listener frontend-7"]);
    assert.equal(other, 0);
  });

  it("stops calling a response listener once it is removed", () => {
    const { c, feed } = client();
    let calls = 0;
    const remove = c.onResponse("networkmap", () => calls++);
    feed("zigbee2mqtt/bridge/response/networkmap", { status: "ok" });
    remove();
    feed("zigbee2mqtt/bridge/response/networkmap", { status: "ok" });
    assert.equal(calls, 1);
  });

  it("logs a throwing response listener instead of throwing out of the message handler", () => {
    const errors: string[] = [];
    const log = { ...createLogger("silent"), error: (...args: unknown[]) => void errors.push(args.join(" ")) };
    const c = new Z2MClient(config(), log);
    let later = false;
    c.onResponse("networkmap", () => {
      throw new Error("boom");
    });
    c.onResponse("networkmap", () => {
      later = true;
    });
    assert.doesNotThrow(() =>
      c.handleMessage("zigbee2mqtt/bridge/response/networkmap", Buffer.from('{"status":"ok"}')),
    );
    assert.ok(later, "one throwing listener kept the next from running");
    assert.match(errors.join("\n"), /boom/);
  });
});

/** Stands in for mqtt.js, so a test can stop between the connection's steps. */
class FakeMqtt extends EventEmitter {
  connected = false;
  completeSubscribe?: () => void;

  subscribe(_topic: string, _options: unknown, callback: (error?: Error) => void) {
    this.completeSubscribe = () => callback();
    return this;
  }

  ended = false;

  end(_force?: boolean, _options?: unknown, callback?: () => void) {
    this.connected = false;
    this.ended = true;
    callback?.();
    return this;
  }

  /** The broker accepts the connection; the subscription is still pending. */
  accept() {
    this.connected = true;
    this.emit("connect");
  }

  deliver(topic: string, payload: unknown) {
    this.emit("message", topic, Buffer.from(JSON.stringify(payload)));
  }

  readonly published: { topic: string; payload: string }[] = [];

  publish(topic: string, payload: string, _options: unknown, callback?: (error?: Error) => void) {
    this.published.push({ topic, payload });
    callback?.();
    return this;
  }
}

/** mqtt.js's error for a CONNACK refusal: the message plus the return or reason code. */
const refusal = (code: number, text = "Not authorized") => Object.assign(new Error(`Connection refused: ${text}`), { code });

/** A client on fake connections, one per dial, that records the errors it logs. */
function fakeClient() {
  const fakes: FakeMqtt[] = [];
  const errors: string[] = [];
  const log = { ...createLogger("silent"), error: (...args: unknown[]) => void errors.push(args.join(" ")) };
  const c = new Z2MClient(config({ connectTimeoutMs: 5_000 }), log, {
    dial: () => {
      const fake = new FakeMqtt();
      fakes.push(fake);
      return fake as unknown as MqttClient;
    },
  });
  /** Lets the latest dial through: accepted, subscribed, bridge topics in. */
  const complete = async () => {
    await pause(0);
    const fake = fakes.at(-1)!;
    fake.accept();
    fake.completeSubscribe!();
    fake.deliver("zigbee2mqtt/bridge/info", { version: "2.6.3" });
    fake.deliver("zigbee2mqtt/bridge/devices", [{ ieee_address: "0x1", type: "Router", friendly_name: "plug" }]);
  };
  return { c, fakes, errors, complete };
}

describe("Z2MClient refused login", () => {
  it("treats CONNACK 4 and 5 and MQTT 5 reason codes 0x86 and 0x87 as a refused login, and nothing else", () => {
    for (const code of [4, 5, 0x86, 0x87]) assert.ok(isAuthRefusal(refusal(code)), String(code));
    for (const code of [0, 1, 2, 3, 0x80, 0x88, 0x8a]) assert.ok(!isAuthRefusal(refusal(code)), String(code));
    assert.ok(!isAuthRefusal(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })));
    assert.ok(!isAuthRefusal(undefined));
  });

  it("fails the connection being set up with a BrokerAuthError, after one login", async () => {
    for (const code of [4, 5, 0x86, 0x87]) {
      const { c, fakes } = fakeClient();
      const pending = c.snapshot();
      await pause(0);
      fakes[0]!.emit("error", refusal(code));
      await assert.rejects(pending, (error) => error instanceof BrokerAuthError && /Not authorized/.test(error.message));
      assert.equal(fakes.length, 1);
      assert.ok(fakes[0]!.ended);
    }
  });

  it("keeps other connection failures plain errors", async () => {
    for (const error of [refusal(3, "Server unavailable"), Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })]) {
      const { c, fakes } = fakeClient();
      const pending = c.snapshot();
      await pause(0);
      fakes[0]!.emit("error", error);
      await assert.rejects(pending, (thrown) => thrown instanceof Error && !(thrown instanceof BrokerAuthError));
    }
  });

  it("gives up a working connection whose login is refused, logs it once, and dials once on the next calls", { timeout: 5_000 }, async () => {
    const { c, fakes, errors, complete } = fakeClient();
    const first = c.snapshot();
    await complete();
    await first;

    fakes[0]!.connected = false;
    fakes[0]!.emit("close");
    fakes[0]!.emit("error", refusal(5));
    assert.ok(fakes[0]!.ended, "the refused client was left to retry");
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /Not authorized\. Not logging in again until the next tool call\./);
    // mqtt.js can report the same refusal again before the end lands.
    fakes[0]!.emit("error", refusal(5));
    assert.equal(errors.length, 1);

    const again = Promise.all([c.snapshot(), c.snapshot()]);
    await complete();
    const [a, b] = await again;
    assert.equal(fakes.length, 2, "concurrent calls dialed more than once");
    assert.equal(a.devices.length, 1);
    assert.equal(b.devices.length, 1);
    await c.disconnect();
  });

  it("fails a call waiting on the reconnect with the refusal, not a timeout", { timeout: 2_000 }, async () => {
    const { c, fakes, complete } = fakeClient();
    const first = c.snapshot();
    await complete();
    await first;

    fakes[0]!.connected = false;
    const waiting = c.snapshot();
    await pause(20);
    fakes[0]!.emit("error", refusal(0x87));
    await assert.rejects(waiting, BrokerAuthError);
    assert.equal(fakes.length, 1);
    await c.disconnect();
  });

  it("makes a call waiting on the reconnect share a new dial after the refusal, with fresh bridge topics", { timeout: 5_000 }, async () => {
    const { c, fakes, complete } = fakeClient();
    const first = c.snapshot();
    await complete();
    await first;

    fakes[0]!.connected = false;
    let waitingDone = false;
    const waiting = c.snapshot().then((snap) => ((waitingDone = true), snap));
    await pause(20);
    // The refusal and the next caller's dial both land between two polls.
    fakes[0]!.emit("error", refusal(5));
    let nextDone = false;
    const next = c.snapshot().then((snap) => ((nextDone = true), snap));
    await pause(0);
    assert.equal(fakes.length, 2);
    fakes[1]!.accept();
    fakes[1]!.completeSubscribe!();
    await pause(150);
    assert.equal(nextDone, false, "the new connection settled on the old bridge topics");
    assert.equal(waitingDone, false, "the waiting call returned before the new connection had its bridge topics");

    fakes[1]!.deliver("zigbee2mqtt/bridge/info", { version: "2.6.3" });
    fakes[1]!.deliver("zigbee2mqtt/bridge/devices", [
      { ieee_address: "0x1", type: "Router", friendly_name: "plug" },
      { ieee_address: "0x2", type: "EndDevice", friendly_name: "sensor" },
    ]);
    const [a, b] = await Promise.all([waiting, next]);
    assert.equal(a.devices.length, 2);
    assert.equal(b.devices.length, 2);
    assert.equal(fakes.length, 2);
    await c.disconnect();
  });

  it("fails a call waiting on the reconnect with the refusal of the next dial", { timeout: 2_000 }, async () => {
    const { c, fakes, complete } = fakeClient();
    const first = c.snapshot();
    await complete();
    await first;

    fakes[0]!.connected = false;
    const waiting = c.snapshot();
    await pause(20);
    fakes[0]!.emit("error", refusal(5));
    const next = c.snapshot();
    await pause(0);
    fakes[1]!.emit("error", refusal(4));
    await assert.rejects(next, BrokerAuthError);
    await assert.rejects(waiting, BrokerAuthError);
    assert.equal(fakes.length, 2);
    await c.disconnect();
  });

  it("tells a call waiting on the reconnect how the next dial failed, not the older refusal", { timeout: 2_000 }, async () => {
    const { c, fakes, complete } = fakeClient();
    const first = c.snapshot();
    await complete();
    await first;

    fakes[0]!.connected = false;
    const waiting = c.snapshot();
    await pause(20);
    fakes[0]!.emit("error", refusal(5));
    const next = c.snapshot();
    await pause(0);
    // Fails before the waiting call polls again, so it finds no dial to share.
    fakes[1]!.emit("error", Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
    await assert.rejects(next, (error) => !(error instanceof BrokerAuthError));
    await assert.rejects(waiting, (error) => !(error instanceof BrokerAuthError));
    await c.disconnect();
  });

  it("leaves mqtt.js to reconnect after any other error on a working connection", { timeout: 5_000 }, async () => {
    const { c, fakes, complete } = fakeClient();
    const first = c.snapshot();
    await complete();
    await first;

    fakes[0]!.connected = false;
    fakes[0]!.emit("error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
    assert.ok(!fakes[0]!.ended);
    const waiting = c.snapshot();
    await pause(20);
    fakes[0]!.connected = true;
    assert.equal((await waiting).devices.length, 1);
    assert.equal(fakes.length, 1);
    await c.disconnect();
  });
});

describe("Z2MClient request timeout", () => {
  it("rejects with a RequestTimeoutError naming its transaction, and passes the late answer to listeners", async () => {
    const { c, fakes, complete } = fakeClient();
    const late: BridgeResponse[] = [];
    c.onResponse("networkmap", (r) => late.push(r));
    const pending = c.request("networkmap", { type: "raw" }, 50);
    await complete();
    let timeout: RequestTimeoutError | undefined;
    await assert.rejects(pending, (error) => {
      timeout = error as RequestTimeoutError;
      return error instanceof RequestTimeoutError && /may still be running/.test(error.message);
    });
    const sent = JSON.parse(fakes[0]!.published.at(-1)!.payload) as { transaction: string };
    assert.equal(timeout!.transaction, sent.transaction);
    fakes[0]!.deliver("zigbee2mqtt/bridge/response/networkmap", { status: "ok", data: {}, transaction: sent.transaction });
    assert.deepEqual(late.map((r) => r.transaction), [sent.transaction]);
  });
});

describe("Z2MClient.connect", () => {
  it("makes a caller that arrives mid-connect wait for the retained bridge topics", async () => {
    const fake = new FakeMqtt();
    const c = new Z2MClient(config({ connectTimeoutMs: 5_000 }), createLogger("silent"), {
      dial: () => fake as unknown as MqttClient,
    });
    const first = c.snapshot();
    fake.accept();

    let secondDone = false;
    const second = c.snapshot().then((snap) => {
      secondDone = true;
      return snap;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(secondDone, false, "the second caller returned before the bridge topics arrived");

    fake.completeSubscribe!();
    fake.deliver("zigbee2mqtt/bridge/info", { version: "2.6.3" });
    fake.deliver("zigbee2mqtt/bridge/devices", [{ ieee_address: "0x1", type: "Router", friendly_name: "plug" }]);
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.devices.length, 1);
    assert.equal(b.devices.length, 1);
    await c.disconnect();
  });
});

/**
 * A TCP stub that accepts an MQTT connection but never acknowledges the
 * subscription, like a broker that stalls mid-handshake.
 */
async function stallingBroker() {
  const stats = { connections: 0, subscribes: 0 };
  const sockets = new Set<Socket>();
  const server = createTcpServer((socket) => {
    stats.connections++;
    sockets.add(socket);
    socket.on("data", (chunk) => {
      // CONNECT gets a CONNACK; SUBSCRIBE (0x82) gets nothing.
      if (chunk[0]! >> 4 === 1) socket.write(Buffer.from([0x20, 0x02, 0x00, 0x00]));
      if (chunk[0] === 0x82) stats.subscribes++;
    });
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as { port: number }).port,
    stats,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Z2MClient shutdown", () => {
  it("drops a connection still waiting for its subscription, and opens no more", { timeout: 5_000 }, async () => {
    const broker = await stallingBroker();
    try {
      const c = new Z2MClient(
        config({ mqttUrl: `mqtt://127.0.0.1:${broker.port}`, connectTimeoutMs: 10_000 }),
        createLogger("silent"),
      );
      const pending = c.connect().then(
        () => "connected",
        (error: Error) => error.message,
      );
      while (broker.stats.subscribes === 0) await pause(5);

      const started = Date.now();
      await c.disconnect();
      assert.ok(Date.now() - started < 1_000, `disconnect took ${Date.now() - started} ms`);
      assert.match(await pending, /Disconnected from .* while connecting/);
      await assert.rejects(c.connect(), /shut down/);
      await pause(100);
      assert.equal(broker.stats.connections, 1);
    } finally {
      await broker.close();
    }
  });

  it("keeps a token out of the error when mqtt.js rejects the URL outright", async () => {
    // mqtt.js throws synchronously here, quoting the URL with its token.
    const c = new Z2MClient(
      config({ mqttUrl: "ws://[::1]:1883/mqtt?token=example-secret", username: "u", password: "hunter2secret" }),
      createLogger("silent"),
    );
    await assert.rejects(
      c.connect(),
      (error: Error) => /failed: .*Invalid URL/.test(error.message) && !error.message.includes("example-secret"),
    );
  });
});

/** An MQTT packet: fixed header with the remaining length, then the body. */
function mqttPacket(header: number, body: Buffer): Buffer {
  const length: number[] = [];
  let rest = body.length;
  do {
    let byte = rest % 128;
    rest = Math.floor(rest / 128);
    if (rest > 0) byte |= 0x80;
    length.push(byte);
  } while (rest > 0);
  return Buffer.concat([Buffer.from([header, ...length]), body]);
}

function retained(topic: string, payload: unknown): Buffer {
  const name = Buffer.from(topic);
  const size = Buffer.alloc(2);
  size.writeUInt16BE(name.length);
  return mqttPacket(0x31, Buffer.concat([size, name, Buffer.from(JSON.stringify(payload))]));
}

/**
 * A TCP stub that completes the handshake and hands out retained bridge
 * topics, but never acknowledges a QoS 1 publish.
 */
async function noPubackBroker() {
  const stats = { publishes: 0, open: 0 };
  const sockets = new Set<Socket>();
  const server = createTcpServer((socket) => {
    stats.open++;
    sockets.add(socket);
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 2) {
        let length = 0;
        let factor = 1;
        let index = 1;
        let byte: number;
        do {
          byte = pending[index++]!;
          length += (byte & 0x7f) * factor;
          factor *= 128;
        } while (byte & 0x80 && index < pending.length);
        if (pending.length < index + length) break;
        const type = pending[0]! >> 4;
        const body = pending.subarray(index, index + length);
        pending = pending.subarray(index + length);
        if (type === 1) socket.write(Buffer.from([0x20, 0x02, 0x00, 0x00]));
        if (type === 8) {
          socket.write(Buffer.from([0x90, 0x03, body[0]!, body[1]!, 0x01]));
          socket.write(retained("zigbee2mqtt/bridge/info", { version: "2.6.3" }));
          socket.write(retained("zigbee2mqtt/bridge/devices", [{ ieee_address: "0x1", type: "Router", friendly_name: "plug" }]));
        }
        if (type === 3) stats.publishes++;
        if (type === 12) socket.write(Buffer.from([0xd0, 0x00]));
      }
    });
    socket.on("error", () => undefined);
    socket.on("close", () => {
      stats.open--;
      sockets.delete(socket);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as { port: number }).port,
    stats,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

describe("Z2MClient shutdown with a publish in flight", () => {
  it("closes the socket when the broker never acknowledges the publish", { timeout: 5_000 }, async () => {
    const broker = await noPubackBroker();
    try {
      const c = new Z2MClient(
        // Long enough to outlast the disconnect, short enough not to hold the run.
        config({ mqttUrl: `mqtt://127.0.0.1:${broker.port}`, requestTimeoutMs: 1_500 }),
        createLogger("silent"),
        { disconnectGraceMs: 200 },
      );
      await c.connect();
      void c.publish("zigbee2mqtt/bridge/request/health_check", {}).catch(() => undefined);
      while (broker.stats.publishes === 0) await pause(5);
      assert.equal(broker.stats.open, 1);

      const started = Date.now();
      await c.disconnect();
      assert.ok(Date.now() - started < 1_000, `disconnect took ${Date.now() - started} ms`);
      for (let i = 0; i < 100 && broker.stats.open > 0; i++) await pause(10);
      assert.equal(broker.stats.open, 0, "the socket stayed open after disconnect");
    } finally {
      await broker.close();
    }
  });
});
