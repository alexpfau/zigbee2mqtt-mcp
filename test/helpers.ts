import { EventEmitter } from "node:events";
import type { MqttClient } from "mqtt";
import type { Config } from "../src/config.js";
import type { Device, RawDevice } from "../src/devices.js";

/**
 * Stands in for mqtt.js, so a test can stop between the connection's steps.
 * On a FakeBroker it runs by itself instead: subscribing completes at once,
 * and what it publishes reaches every connection on the broker.
 */
export class FakeMqtt extends EventEmitter {
  connected = false;
  completeSubscribe?: () => void;
  private subscribed = false;

  constructor(private readonly broker?: FakeBroker) {
    super();
  }

  subscribe(_topic: string, _options: unknown, callback: (error?: Error) => void) {
    this.completeSubscribe = () => {
      this.subscribed = true;
      callback();
      for (const [topic, payload] of this.broker?.retained ?? []) this.deliver(topic, payload);
    };
    if (this.broker) this.completeSubscribe();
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

  /** The connection drops, and mqtt.js starts reconnecting. */
  drop() {
    this.connected = false;
    this.emit("close");
  }

  /** mqtt.js got the connection back. */
  restore() {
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
    this.broker?.publish(topic, JSON.parse(payload));
    return this;
  }

  /** Whether the broker passes messages to this connection. */
  get receiving(): boolean {
    return this.connected && this.subscribed;
  }
}

/**
 * A broker in memory for real Z2MClients. Every message reaches every
 * connection, the sender's included, as for a client subscribed to its whole
 * base topic; retained ones also reach each new subscription. Connections are
 * accepted at once unless `hold` is set.
 */
export class FakeBroker {
  readonly connections: FakeMqtt[] = [];
  readonly retained = new Map<string, unknown>();
  hold = false;
  /** Sees every message, as Zigbee2MQTT does. */
  onMessage?: (topic: string, payload: any) => void;

  readonly dial = (): MqttClient => {
    const fake = new FakeMqtt(this);
    this.connections.push(fake);
    // Deferred: the client attaches its listeners after dialing.
    if (!this.hold) queueMicrotask(() => fake.accept());
    return fake as unknown as MqttClient;
  };

  /** Accepts the connections held back by `hold`. */
  release() {
    this.hold = false;
    for (const fake of this.connections) if (!fake.connected && !fake.ended) fake.accept();
  }

  publish(topic: string, payload: unknown, { retain = false } = {}) {
    if (retain) this.retained.set(topic, payload);
    this.onMessage?.(topic, payload);
    for (const fake of this.connections) if (fake.receiving) fake.deliver(topic, payload);
  }
}

export function config(overrides: Partial<Config> = {}): Config {
  return {
    mqttUrl: "mqtt://broker.invalid:1883",
    baseTopic: "zigbee2mqtt",
    clientId: "zigbee2mqtt-mcp-test",
    rejectUnauthorized: true,
    connectTimeoutMs: 1_000,
    requestTimeoutMs: 1_000,
    writeMode: "safe",
    logLevel: "silent",
    weakLinkThreshold: 30,
    lowBatteryThreshold: 20,
    staleHours: 24,
    transport: "stdio",
    httpHost: "127.0.0.1",
    httpPort: 0,
    httpPath: "/mcp",
    ...overrides,
  };
}

export function device(overrides: Partial<Device> = {}): Device {
  return {
    friendly_name: "lamp",
    ieee_address: "0x00158d0001000001",
    type: "EndDevice",
    supported: true,
    disabled: false,
    interview_state: "SUCCESSFUL",
    endpoint_count: 1,
    has_state: true,
    ...overrides,
  };
}

export function rawDevice(overrides: Partial<RawDevice> = {}): RawDevice {
  return {
    ieee_address: "0x00158d0001000001",
    type: "EndDevice",
    friendly_name: "lamp",
    ...overrides,
  };
}

/** Hours ago as an ISO timestamp, for staleness tests. */
export function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 3_600_000).toISOString();
}

/**
 * Runs `fn` with a clean Z2M_* environment plus `vars`. Inherited Z2M_
 * variables would otherwise silently change what loadConfig returns.
 */
export function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("Z2M_")) delete process.env[key];
  }
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}
