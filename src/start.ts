import { createRequire } from "node:module";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Z2MClient } from "./client.js";
import { createLogger, loadConfig, type Config, type Logger } from "./config.js";
import { startHttp, type HttpHandle } from "./http.js";
import { redactUrl } from "./redact.js";
import { createServer } from "./server.js";
import { selectTools, type ToolContext } from "./tools.js";

/** The package version; compiled tests sit one folder deeper than dist/. */
function packageVersion(): string {
  const require = createRequire(import.meta.url);
  for (const candidate of ["../package.json", "../../package.json"]) {
    try {
      const pkg = require(candidate) as { name?: string; version?: string };
      if (pkg.name === "zigbee2mqtt-mcp" && pkg.version) return pkg.version;
    } catch {
      // Try the next location.
    }
  }
  throw new Error("cannot find zigbee2mqtt-mcp's package.json");
}

export const version = packageVersion();

export interface Started {
  config: Config;
  log: Logger;
  /** The one MQTT client every request shares; it connects on first use. */
  client: Z2MClient;
  /** Aborted when shutdown begins, so background work can stop. */
  shutdownSignal: AbortSignal;
  /** Set when serving over HTTP; resolves only once the port is listening. */
  http?: HttpHandle;
}

export interface StartOptions {
  /** The MCP server name; the command line keeps the default. */
  serverName?: string;
  /** Accept any Host header over HTTP; see `HttpOptions.anyHost`. */
  anyHost?: boolean;
}

/**
 * Starts the server from the environment, over stdio or HTTP, and installs the
 * signal handlers that shut it down. Shared by the command line entry point
 * and the Home Assistant app.
 */
export async function start({ serverName, anyHost }: StartOptions = {}): Promise<Started> {
  let config: Config;
  let configError: string | undefined;
  try {
    config = loadConfig();
  } catch (error) {
    configError = (error as Error).message;
    config = loadConfig({ requireMqttUrl: false });
  }

  const log = createLogger(config.logLevel);
  if (configError) log.error(configError);
  const client = new Z2MClient(config, log);
  const ctx: ToolContext = { client, config, configError };

  const tools = selectTools(config.writeMode);

  log.info(
    `write mode '${config.writeMode}' exposes ${tools.length} tools against ` +
      `${redactUrl(config.mqttUrl)} (base topic '${config.baseTopic}')`,
  );

  let http: HttpHandle | undefined;
  const stopping = new AbortController();
  const shutdown = async () => {
    stopping.abort();
    await http?.close().catch(() => undefined);
    await client.disconnect().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  if (config.transport === "http") {
    http = await startHttp(config, () => createServer(ctx, tools, log, version, serverName), log, { anyHost });
    const host = config.httpHost.includes(":") ? `[${config.httpHost}]` : config.httpHost;
    log.info(`ready on http://${host}:${http.port}${config.httpPath}`);
    return { config, log, client, http, shutdownSignal: stopping.signal };
  }

  const server = createServer(ctx, tools, log, version, serverName);
  // The open MQTT socket keeps the event loop alive, so the process would
  // otherwise outlive the client that spawned it.
  server.onclose = shutdown;

  await server.connect(new StdioServerTransport());
  log.info("ready on stdio");
  return { config, log, client, shutdownSignal: stopping.signal };
}

/**
 * A throw inside an event listener would otherwise kill the session with no
 * diagnostic on stderr, which is indistinguishable from a clean exit.
 */
export function installCrashHandlers(): void {
  process.on("unhandledRejection", (reason) => {
    console.error(`[zigbee2mqtt-mcp] unhandled rejection: ${String(reason)}`);
  });
  process.on("uncaughtException", (error) => {
    console.error(`[zigbee2mqtt-mcp] uncaught exception: ${error.message}`);
    process.exit(1);
  });
}

export function fatal(error: unknown): never {
  console.error(`[zigbee2mqtt-mcp] fatal: ${(error as Error).message}`);
  process.exit(1);
}
