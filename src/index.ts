#!/usr/bin/env node
import { createRequire } from "node:module";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Z2MClient } from "./client.js";
import { createLogger, loadConfig, type Config } from "./config.js";
import { MCP_PATH, startHttp, type HttpHandle } from "./http.js";
import { redactUrl } from "./redact.js";
import { createServer } from "./server.js";
import { selectTools, type ToolContext } from "./tools.js";

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

async function main(): Promise<void> {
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
  const shutdown = async () => {
    await http?.close().catch(() => undefined);
    await client.disconnect().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  if (config.transport === "http") {
    http = await startHttp(config, () => createServer(ctx, tools, log, version), log);
    log.info(`ready on http://${config.httpHost}:${http.port}${MCP_PATH}`);
    return;
  }

  const server = createServer(ctx, tools, log, version);
  // The open MQTT socket keeps the event loop alive, so the process would
  // otherwise outlive the client that spawned it.
  server.onclose = shutdown;

  await server.connect(new StdioServerTransport());
  log.info("ready on stdio");
}

// A throw inside an event listener would otherwise kill the session with no
// diagnostic on stderr, which is indistinguishable from a clean exit.
process.on("unhandledRejection", (reason) => {
  console.error(`[zigbee2mqtt-mcp] unhandled rejection: ${String(reason)}`);
});
process.on("uncaughtException", (error) => {
  console.error(`[zigbee2mqtt-mcp] uncaught exception: ${error.message}`);
  process.exit(1);
});

main().catch((error) => {
  console.error(`[zigbee2mqtt-mcp] fatal: ${(error as Error).message}`);
  process.exit(1);
});
