import { readFileSync } from "node:fs";

export type WriteMode = "off" | "safe" | "full";
export type LogLevel = "silent" | "error" | "warn" | "info" | "debug";
export type Transport = "stdio" | "http";

export interface Config {
  mqttUrl: string;
  username?: string;
  password?: string;
  baseTopic: string;
  clientId: string;
  rejectUnauthorized: boolean;
  ca?: Buffer;
  cert?: Buffer;
  key?: Buffer;
  connectTimeoutMs: number;
  requestTimeoutMs: number;
  writeMode: WriteMode;
  logLevel: LogLevel;
  /** Link quality below this is reported as a weak link. */
  weakLinkThreshold: number;
  /** Battery percentage below this is reported as low. */
  lowBatteryThreshold: number;
  /** Hours without a message before a device is reported as stale. */
  staleHours: number;
  transport: Transport;
  /** Address the HTTP transport binds to. */
  httpHost: string;
  httpPort: number;
  /** The one URL path MCP is served at, `/mcp` unless configured. */
  httpPath: string;
  /** When set, HTTP requests must present it as a Bearer token. */
  httpAuthToken?: string;
  /** Host header names the HTTP transport accepts; unset leaves the default. */
  httpAllowedHosts?: string[];
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  // parseInt would accept '12abc' as 12, which hides a typo in a timeout.
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new Error(`${name} must be an integer, got ${JSON.stringify(raw)}`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (parsed < 0) {
    throw new Error(`${name} must not be negative, got ${JSON.stringify(raw)}`);
  }
  return parsed;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return !["0", "false", "no", "off"].includes(raw.toLowerCase());
}

function file(name: string): Buffer | undefined {
  const path = process.env[name];
  if (!path) return undefined;
  try {
    return readFileSync(path);
  } catch (error) {
    throw new Error(`${name}: cannot read ${path}: ${(error as Error).message}`);
  }
}

function oneOf<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = raw.toLowerCase() as T;
  if (!allowed.includes(value)) {
    throw new Error(`${name} must be one of ${allowed.join(", ")}, got ${JSON.stringify(raw)}`);
  }
  return value;
}

function port(name: string, fallback: number): number {
  const value = int(name, fallback);
  if (value > 65_535) {
    throw new Error(`${name} must be a port from 0 to 65535, got ${value}`);
  }
  return value;
}

function list(name: string): string[] | undefined {
  const items = (process.env[name] ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function token(name: string): string | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  // A Bearer token is a single word, so one with whitespace could never match
  // and would lock every client out. The value is not echoed back.
  if (/\s/.test(raw)) {
    throw new Error(`${name} must not contain whitespace`);
  }
  return raw;
}

export const DEFAULT_HTTP_PATH = "/mcp";

const PATH_SEGMENT = /^[A-Za-z0-9._~-]+$/;

/**
 * Reads a URL path such as `/mcp` or `/private_x1y2`. Only unreserved URL
 * characters are allowed, so the path a client sends is byte for byte the one
 * configured. The value is never echoed, because it can be a secret.
 */
export function parseHttpPath(name: string, raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "") return DEFAULT_HTTP_PATH;
  const path = `/${trimmed.replace(/^\/+/, "").replace(/\/+$/, "")}`;
  const segments = path.slice(1).split("/");
  if (path === "/" || segments.some((segment) => !PATH_SEGMENT.test(segment) || /^\.+$/.test(segment))) {
    throw new Error(
      `${name} must be a URL path made of letters, digits and . _ ~ - separated by single slashes, e.g. /mcp`,
    );
  }
  return path;
}

export const MISSING_MQTT_URL =
  "Z2M_MQTT_URL is not set, e.g. mqtt://192.168.1.10:1883 " +
  "(mqtt://, mqtts://, ws:// and wss:// are supported). " +
  "Point it at the MQTT broker Zigbee2MQTT uses, not the Zigbee2MQTT frontend port.";

/**
 * `requireMqttUrl: false` lets the server start unconfigured so clients and
 * directory scanners can still enumerate tools; calls then fail with a clear
 * message rather than the process refusing to start.
 */
export function loadConfig({ requireMqttUrl = true } = {}): Config {
  const mqttUrl = process.env.Z2M_MQTT_URL;
  if (!mqttUrl && requireMqttUrl) {
    throw new Error(MISSING_MQTT_URL);
  }

  return {
    mqttUrl: mqttUrl || "mqtt://unconfigured.invalid:1883",
    username: process.env.Z2M_MQTT_USERNAME || undefined,
    password: process.env.Z2M_MQTT_PASSWORD || undefined,
    baseTopic: (process.env.Z2M_BASE_TOPIC || "zigbee2mqtt").replace(/\/+$/, ""),
    clientId: process.env.Z2M_MQTT_CLIENT_ID || `zigbee2mqtt-mcp-${process.pid}`,
    rejectUnauthorized: bool("Z2M_MQTT_REJECT_UNAUTHORIZED", true),
    ca: file("Z2M_MQTT_CA"),
    cert: file("Z2M_MQTT_CERT"),
    key: file("Z2M_MQTT_KEY"),
    connectTimeoutMs: int("Z2M_CONNECT_TIMEOUT_MS", 10_000),
    requestTimeoutMs: int("Z2M_REQUEST_TIMEOUT_MS", 15_000),
    writeMode: oneOf("Z2M_WRITE_MODE", ["off", "safe", "full"] as const, "safe"),
    logLevel: oneOf("Z2M_LOG_LEVEL", ["silent", "error", "warn", "info", "debug"] as const, "error"),
    weakLinkThreshold: int("Z2M_WEAK_LINK_THRESHOLD", 30),
    lowBatteryThreshold: int("Z2M_LOW_BATTERY_THRESHOLD", 20),
    staleHours: int("Z2M_STALE_HOURS", 24),
    transport: oneOf("Z2M_TRANSPORT", ["stdio", "http"] as const, "stdio"),
    httpHost: process.env.Z2M_HTTP_HOST || "127.0.0.1",
    httpPort: port("Z2M_HTTP_PORT", 3000),
    httpPath: parseHttpPath("Z2M_HTTP_PATH", process.env.Z2M_HTTP_PATH),
    httpAuthToken: token("Z2M_HTTP_AUTH_TOKEN"),
    httpAllowedHosts: list("Z2M_HTTP_ALLOWED_HOSTS"),
  };
}

const LEVELS: Record<LogLevel, number> = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };

/**
 * The stdio transport owns stdout, so every diagnostic must go to stderr.
 */
export function createLogger(level: LogLevel) {
  const emit = (at: LogLevel, args: unknown[]) => {
    if (LEVELS[level] >= LEVELS[at]) {
      console.error(`[zigbee2mqtt-mcp] [${at}]`, ...args);
    }
  };
  return {
    error: (...args: unknown[]) => emit("error", args),
    warn: (...args: unknown[]) => emit("warn", args),
    info: (...args: unknown[]) => emit("info", args),
    debug: (...args: unknown[]) => emit("debug", args),
  };
}

export type Logger = ReturnType<typeof createLogger>;
