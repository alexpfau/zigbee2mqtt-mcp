import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { hostname as osHostname } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BrokerAuthError } from "../client.js";
import { createLogger, parseHttpPath, type Config, type LogLevel, type Logger } from "../config.js";
import { redactUrl, scrubSecrets } from "../redact.js";
import { SERVER_TITLE } from "../server.js";
import { start, type Started } from "../start.js";
import { SupervisorError, type Supervisor } from "./supervisor.js";

/** The port the server listens on inside the app container. */
export const APP_PORT = 9584;
export const SECRET_PATH_FILE = "secret_path.txt";

/** The app's options as the Supervisor writes them to `/data/options.json`. */
export interface AppOptions {
  mqtt_url?: string;
  mqtt_username?: string;
  mqtt_password?: string;
  base_topic?: string;
  write_mode?: string;
  log_level?: string;
  http_auth_token?: string;
  secret_path?: string;
  env_vars?: string[];
}

export interface Broker {
  url: string;
  username?: string;
  password?: string;
  source: "options" | "service";
}

export const NO_BROKER =
  "No MQTT broker found. Install and start the Mosquitto broker app, " +
  "or set mqtt_url in this app's configuration.";

const LOG_LEVELS: readonly LogLevel[] = ["silent", "error", "warn", "info", "debug"];

// The app sets these from its own options, so env_vars must not change them.
const OWNED = new Map<string, string>([
  ["Z2M_MQTT_URL", "mqtt_url"],
  ["Z2M_MQTT_USERNAME", "mqtt_username"],
  ["Z2M_MQTT_PASSWORD", "mqtt_password"],
  ["Z2M_BASE_TOPIC", "base_topic"],
  ["Z2M_WRITE_MODE", "write_mode"],
  ["Z2M_LOG_LEVEL", "log_level"],
  ["Z2M_HTTP_AUTH_TOKEN", "http_auth_token"],
  ["Z2M_HTTP_PATH", "secret_path"],
]);

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

export async function readOptions(dataDir: string): Promise<AppOptions> {
  const file = join(dataDir, "options.json");
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`cannot read ${file}: ${(error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${file} must hold a JSON object`);
  }
  return parsed as AppOptions;
}

/**
 * The broker comes from `mqtt_url` when set, otherwise from the MQTT service
 * Home Assistant's broker app (usually Mosquitto) offers through the
 * Supervisor, with the login that service hands out to this app.
 */
export async function resolveBroker(options: AppOptions, supervisor?: Supervisor): Promise<Broker> {
  const url = text(options.mqtt_url);
  if (url) {
    return {
      url,
      username: text(options.mqtt_username),
      password: typeof options.mqtt_password === "string" && options.mqtt_password !== "" ? options.mqtt_password : undefined,
      source: "options",
    };
  }
  if (!supervisor) throw new Error(NO_BROKER);

  let service: Record<string, unknown>;
  try {
    service = await supervisor.get("/services/mqtt");
  } catch (error) {
    // 400 means no app provides the service; 403 that this app may not use it.
    if (error instanceof SupervisorError && error.status !== undefined && error.status >= 400 && error.status < 500) {
      throw new Error(`${NO_BROKER} (Supervisor: ${error.message})`);
    }
    throw new Error(`Could not ask the Supervisor for the MQTT broker: ${(error as Error).message}`);
  }

  const host = text(service.host);
  const port = Number(service.port);
  if (!host || !Number.isInteger(port) || port <= 0) {
    throw new Error(`${NO_BROKER} (the MQTT service reported no host and port)`);
  }
  const scheme = service.ssl === true ? "mqtts" : "mqtt";
  return {
    url: `${scheme}://${host.includes(":") ? `[${host}]` : host}:${port}`,
    username: text(service.username),
    password: typeof service.password === "string" && service.password !== "" ? service.password : undefined,
    source: "service",
  };
}

/** 128 random bits, the same strength as the ha-mcp app's secret path. */
export function generateSecretPath(): string {
  return `/private_${randomBytes(16).toString("base64url")}`;
}

export interface SecretPath {
  path: string;
  source: "option" | "stored" | "generated";
}

/**
 * The `secret_path` option wins and is not stored, so clearing it returns to
 * the generated path. Otherwise the path generated on first start is kept in
 * the app's data folder, which survives restarts and updates.
 */
export async function resolveSecretPath(options: AppOptions, dataDir: string, log: Logger): Promise<SecretPath> {
  const override = text(options.secret_path);
  if (override) return { path: parseHttpPath("secret_path", override), source: "option" };

  const file = join(dataDir, SECRET_PATH_FILE);
  try {
    const stored = (await readFile(file, "utf8")).trim();
    if (stored) return { path: parseHttpPath(SECRET_PATH_FILE, stored), source: "stored" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn(`replacing ${file}: ${(error as Error).message}`);
    }
  }

  const path = generateSecretPath();
  try {
    await mkdir(dataDir, { recursive: true });
    await writeFile(file, `${path}\n`, { mode: 0o600 });
  } catch (error) {
    log.warn(`could not save the secret path, so it will change on the next start: ${(error as Error).message}`);
  }
  return { path, source: "generated" };
}

/** Turns `KEY=VALUE` entries into extra settings, refusing what the app sets itself. */
export function extraEnv(entries: unknown, log: Logger): Record<string, string> {
  const extra: Record<string, string> = {};
  if (!Array.isArray(entries)) return extra;
  for (const entry of entries) {
    if (typeof entry !== "string" || entry.trim() === "") continue;
    const match = /^\s*(Z2M_[A-Z0-9_]+)=(.*)$/s.exec(entry);
    if (!match) {
      log.warn(`env_vars: ignoring an entry that is not Z2M_NAME=value`);
      continue;
    }
    const [, key, value] = match as unknown as [string, string, string];
    if (OWNED.has(key)) {
      log.warn(`env_vars: ignoring ${key}; set the ${OWNED.get(key)} option instead`);
      continue;
    }
    if (key === "Z2M_TRANSPORT" || key.startsWith("Z2M_HTTP_")) {
      log.warn(`env_vars: ignoring ${key}; the app sets up HTTP itself`);
      continue;
    }
    extra[key] = value;
  }
  return extra;
}

export interface AppEnvInput {
  options: AppOptions;
  broker: Broker;
  secretPath: string;
  port: number;
  log: Logger;
  /** The container's hostname, unique per app; defaults to this machine's. */
  hostname?: string;
}

/** The server settings the app runs with. */
export function appEnv({ options, broker, secretPath, port, log, hostname = osHostname() }: AppEnvInput): Record<string, string> {
  const token = typeof options.http_auth_token === "string" ? options.http_auth_token : "";
  // Checked here so the error names the option rather than the variable.
  if (/\s/.test(token)) throw new Error("http_auth_token must not contain whitespace");

  const env: Record<string, string> = {
    // Containers reuse low process IDs, so the default client ID, which ends
    // in the PID, could collide with another app on the same broker, and the
    // broker would keep disconnecting one of them. env_vars may override it.
    Z2M_MQTT_CLIENT_ID: `zigbee2mqtt-mcp-${hostname}`,
    ...extraEnv(options.env_vars, log),
    Z2M_TRANSPORT: "http",
    // Tunnels and proxies arrive under any Host name, and the secret path
    // already defeats DNS rebinding, so no Host list is set; runApp passes
    // anyHost so the SDK does not warn about the missing list. `::` takes
    // IPv6 as well as IPv4: the Supervisor's network has IPv6, and Docker then
    // passes IPv6 clients of the published port to the container's IPv6
    // address, where an IPv4-only server resets them (#48).
    Z2M_HTTP_HOST: "::",
    Z2M_HTTP_PORT: String(port),
    Z2M_HTTP_PATH: secretPath,
    Z2M_MQTT_URL: broker.url,
  };
  if (token) env.Z2M_HTTP_AUTH_TOKEN = token;
  if (broker.username) env.Z2M_MQTT_USERNAME = broker.username;
  if (broker.password) env.Z2M_MQTT_PASSWORD = broker.password;
  const baseTopic = text(options.base_topic);
  if (baseTopic) env.Z2M_BASE_TOPIC = baseTopic;
  const writeMode = text(options.write_mode);
  if (writeMode) env.Z2M_WRITE_MODE = writeMode;
  env.Z2M_LOG_LEVEL = appLogLevel(options);
  return env;
}

function appLogLevel(options: AppOptions): LogLevel {
  const level = text(options.log_level)?.toLowerCase() as LogLevel | undefined;
  return level && LOG_LEVELS.includes(level) ? level : "info";
}

/**
 * The message Home Assistant's Model Context Protocol integration turns into
 * a discovered server. The URL is exactly the route served: Home Assistant
 * connects to it as given. Home Assistant 2026.12 and newer send `token` as a
 * Bearer token; older releases ignore it.
 */
export function discoveryMessage(hostname: string, port: number, path: string, token?: string) {
  return {
    service: "mcp",
    config: { url: `http://${hostname}:${port}${path}`, ...(token ? { token } : {}) },
  };
}

export interface BannerInput {
  path: string;
  port: number;
  hostname?: string;
  /** The host port the container port is published on, or null when it is not published. */
  hostPort?: number | null;
  announced: boolean;
  tokenRequired: boolean;
}

export function banner({ path, port, hostname, hostPort, announced, tokenRequired }: BannerInput): string[] {
  const rule = "-".repeat(72);
  const lines = [rule, "Zigbee2MQTT MCP is listening. The MQTT broker check follows below.", ""];
  lines.push(
    announced
      ? "Home Assistant: Settings > Devices & services offers it under Model Context Protocol Client."
      : "Home Assistant: not announced. Add the integration Model Context Protocol Client by hand with the app URL below.",
  );
  if (hostPort === null) {
    lines.push(`Not reachable from your network: port ${port}/tcp is not published (app Configuration > Network).`);
  } else {
    lines.push(`From your network: http://<your Home Assistant address>:${hostPort ?? port}${path}`);
  }
  if (hostname) lines.push(`App URL, for Home Assistant and other apps such as a tunnel: http://${hostname}:${port}${path}`);
  lines.push(
    "",
    tokenRequired
      ? "Requests must also send the http_auth_token option as 'Authorization: Bearer <token>'."
      : "The path is the password: anyone who has this URL can use the server.",
    rule,
  );
  return lines;
}

/** What the broker check needs from the MQTT client. */
export interface BrokerProbe {
  snapshot(): Promise<{ info?: Record<string, unknown>; devices: unknown[] }>;
}

export interface BrokerCheckOptions {
  attempts: number;
  delayMs: number;
  /** Stops the check, and the wait between tries, when shutdown begins. */
  signal?: AbortSignal;
}

export const BROKER_CHECK: BrokerCheckOptions = { attempts: 3, delayMs: 5_000 };

export interface BrokerCheckResult {
  ok: boolean;
  message: string;
}

/**
 * Connects to the broker once at start, so a wrong address, login or base
 * topic shows in the log right away instead of on the first tool call. A
 * broker app that starts after this one gets a few more tries. The result is
 * logged either way and never stops the server; tools connect again on use.
 */
export async function checkBroker(
  client: BrokerProbe,
  config: Pick<Config, "mqttUrl" | "baseTopic" | "password">,
  log: Logger,
  { attempts, delayMs, signal }: BrokerCheckOptions = BROKER_CHECK,
): Promise<BrokerCheckResult> {
  const stopped = (): BrokerCheckResult => {
    log.debug("broker check stopped by shutdown");
    return { ok: false, message: "MQTT broker: check stopped by shutdown." };
  };
  let reason = "";
  let refused = false;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (signal?.aborted) return stopped();
    try {
      const { info, devices } = await client.snapshot();
      const count = devices.filter((device) => (device as { type?: unknown }).type !== "Coordinator").length;
      const version = typeof info?.version === "string" ? ` ${info.version}` : "";
      const message =
        `MQTT broker: connected to ${redactUrl(config.mqttUrl)}; Zigbee2MQTT${version} answers under ` +
        `'${config.baseTopic}' with ${count} device${count === 1 ? "" : "s"}.`;
      log.info(message);
      return { ok: true, message };
    } catch (error) {
      if (signal?.aborted) return stopped();
      // The reason can quote the broker URL, with its login or token.
      reason = scrubSecrets((error as Error).message, config);
      // Another try with the same login only adds a failed login on the broker.
      refused = error instanceof BrokerAuthError;
      if (refused) break;
      if (attempt < attempts) {
        log.debug(`broker check ${attempt}/${attempts} failed, retrying: ${reason}`);
        await sleep(delayMs, undefined, { signal }).catch(() => undefined);
      }
    }
  }
  if (signal?.aborted) return stopped();
  const fix = refused
    ? "The broker refused the login, so the app does not try it again on its own. Check mqtt_username and " +
      "mqtt_password (or the Mosquitto broker app), then restart this app, which reads the login at start. " +
      "A login fixed on the broker works from the next tool call."
    : "Check mqtt_url, mqtt_username and mqtt_password (or the Mosquitto broker app) and base_topic.";
  const message = `MQTT broker: not working: ${reason.replace(/\.?\s*$/, ".")} Tools fail until this is fixed. ${fix}`;
  log.error(message);
  return { ok: false, message };
}

export interface RunAppDeps {
  dataDir: string;
  supervisor?: Supervisor;
  /** Port to listen on; 0 picks a free one, for tests. */
  port?: number;
  print?: (line: string) => void;
  /** How hard to try the broker at start; false skips the check, for tests. */
  brokerCheck?: BrokerCheckOptions | false;
}

export interface AppRun {
  started: Started;
  url?: string;
  /** Settles once the start-up broker check has logged its result. */
  brokerCheck?: Promise<BrokerCheckResult>;
}

/**
 * The MCP server name the app reports. Home Assistant before 2026.12 names the
 * discovered entry, and so the tool set picked in an AI agent, after it.
 */
export const APP_SERVER_NAME = SERVER_TITLE;

/**
 * Starts the server the way the Home Assistant app runs it: settings from the
 * app's options, the broker from the Supervisor, served on a secret path and
 * announced to Home Assistant once listening.
 */
export async function runApp({
  dataDir,
  supervisor,
  port = APP_PORT,
  print = console.log,
  brokerCheck = BROKER_CHECK,
}: RunAppDeps): Promise<AppRun> {
  const options = await readOptions(dataDir);
  const log = createLogger(appLogLevel(options));
  if (!supervisor) log.warn("not running under the Home Assistant Supervisor: no broker lookup and no discovery");

  const broker = await resolveBroker(options, supervisor);
  log.info(
    broker.source === "service"
      ? "using the MQTT broker Home Assistant provides"
      : "using the MQTT broker set in mqtt_url",
  );
  const secret = await resolveSecretPath(options, dataDir, log);
  const token = typeof options.http_auth_token === "string" && options.http_auth_token ? options.http_auth_token : undefined;
  if (secret.source === "option" && secret.path.length < 24 && !token) {
    log.warn("secret_path is short enough to guess; use a longer one or set http_auth_token");
  }

  const env = appEnv({ options, broker, secretPath: secret.path, port, log });
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("Z2M_")) delete process.env[key];
  }
  Object.assign(process.env, env);

  const started = await start({ serverName: APP_SERVER_NAME, anyHost: true });
  const bound = started.http?.port ?? port;

  let hostname: string | undefined;
  let hostPort: number | null | undefined;
  let url: string | undefined;
  if (supervisor) {
    try {
      const info = await supervisor.get("/addons/self/info");
      hostname = text(info.hostname);
      const network = info.network;
      if (network && typeof network === "object") {
        const mapped = (network as Record<string, unknown>)[`${APP_PORT}/tcp`];
        hostPort = typeof mapped === "number" ? mapped : null;
      }
    } catch (error) {
      log.warn(`could not read this app's details from the Supervisor: ${(error as Error).message}`);
    }
    if (hostname) {
      const message = discoveryMessage(hostname, bound, secret.path, token);
      try {
        await supervisor.post("/discovery", message);
        url = message.config.url;
      } catch (error) {
        log.warn(`could not announce this server to Home Assistant: ${(error as Error).message}`);
      }
    } else {
      log.warn("the Supervisor reported no hostname for this app, so it was not announced to Home Assistant");
    }
  }

  for (const line of banner({ path: secret.path, port: bound, hostname, hostPort, announced: url !== undefined, tokenRequired: Boolean(token) })) {
    print(line);
  }
  const check = brokerCheck
    ? checkBroker(started.client, started.config, log, { ...brokerCheck, signal: started.shutdownSignal })
    : undefined;
  return { started, url, brokerCheck: check };
}
