import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { BrokerAuthError } from "../../src/client.js";
import { createLogger, type Logger } from "../../src/config.js";
import {
  APP_PORT,
  APP_SERVER_NAME,
  NO_BROKER,
  SECRET_PATH_FILE,
  appEnv,
  banner,
  checkBroker,
  discoveryMessage,
  extraEnv,
  readOptions,
  resolveBroker,
  resolveSecretPath,
  runApp,
  type AppRun,
  type Broker,
} from "../../src/ha/app.js";
import { createSupervisor } from "../../src/ha/supervisor.js";
import { fakeSupervisor, type FakeSupervisor } from "./fake-supervisor.js";

const MOSQUITTO = { host: "core-mosquitto", port: 1883, ssl: false, protocol: "3.1.1", username: "addons", password: "pw", addon: "core_mosquitto" };
const BROKER: Broker = { url: "mqtt://core-mosquitto:1883", username: "addons", password: "pw", source: "service" };
const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" };

function recorder(): Logger & { warnings: string[]; errors: string[]; infos: string[]; debugs: string[] } {
  const warnings: string[] = [];
  const errors: string[] = [];
  const infos: string[] = [];
  const debugs: string[] = [];
  return {
    ...createLogger("silent"),
    warn: (...args: unknown[]) => void warnings.push(args.join(" ")),
    error: (...args: unknown[]) => void errors.push(args.join(" ")),
    info: (...args: unknown[]) => void infos.push(args.join(" ")),
    debug: (...args: unknown[]) => void debugs.push(args.join(" ")),
    warnings,
    errors,
    infos,
    debugs,
  };
}

let dir: string;
let fake: FakeSupervisor | undefined;
let run: AppRun | undefined;
let savedEnv: NodeJS.ProcessEnv;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "z2m-app-"));
  savedEnv = { ...process.env };
});
afterEach(async () => {
  await run?.started.http?.close();
  run = undefined;
  await fake?.close();
  fake = undefined;
  await rm(dir, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

const writeOptions = (options: unknown) => writeFile(join(dir, "options.json"), JSON.stringify(options));

describe("app options", () => {
  it("reads options.json, and treats a missing file as no options", async () => {
    assert.deepEqual(await readOptions(dir), {});
    await writeOptions({ write_mode: "off" });
    assert.deepEqual(await readOptions(dir), { write_mode: "off" });
  });

  it("names the file when it is not a JSON object", async () => {
    await writeFile(join(dir, "options.json"), "{oops");
    await assert.rejects(readOptions(dir), /options\.json is not valid JSON/);
    await writeFile(join(dir, "options.json"), "[]");
    await assert.rejects(readOptions(dir), /options\.json must hold a JSON object/);
  });
});

describe("broker resolution", () => {
  it("uses mqtt_url and its login without asking the Supervisor", async () => {
    fake = await fakeSupervisor({ mqtt: MOSQUITTO });
    const supervisor = createSupervisor({ baseUrl: fake.url, token: "t" });
    const broker = await resolveBroker({ mqtt_url: " mqtt://10.0.0.2:1883 ", mqtt_username: "u", mqtt_password: " p " }, supervisor);
    assert.deepEqual(broker, { url: "mqtt://10.0.0.2:1883", username: "u", password: " p ", source: "options" });
    assert.equal(fake.requests.length, 0);
  });

  it("takes Home Assistant's broker and the login it hands this app", async () => {
    fake = await fakeSupervisor({ mqtt: MOSQUITTO });
    const broker = await resolveBroker({}, createSupervisor({ baseUrl: fake.url, token: "t" }));
    assert.deepEqual(broker, BROKER);
  });

  it("switches to mqtts for a TLS broker and brackets an IPv6 host", async () => {
    fake = await fakeSupervisor({ mqtt: { host: "fd00::5", port: 8883, ssl: true } });
    const broker = await resolveBroker({}, createSupervisor({ baseUrl: fake.url, token: "t" }));
    assert.equal(broker.url, "mqtts://[fd00::5]:8883");
    assert.equal(broker.username, undefined);
  });

  it("explains what to install when no app provides a broker", async () => {
    fake = await fakeSupervisor({ mqtt: 400 });
    await assert.rejects(
      resolveBroker({}, createSupervisor({ baseUrl: fake.url, token: "t" })),
      (error: Error) => error.message.startsWith(NO_BROKER) && /Service not enabled/.test(error.message),
    );
    await assert.rejects(resolveBroker({}, undefined), new RegExp(NO_BROKER.slice(0, 40)));
  });

  it("tells a Supervisor failure apart from a missing broker", async () => {
    fake = await fakeSupervisor({ mqtt: 500 });
    await assert.rejects(resolveBroker({}, createSupervisor({ baseUrl: fake.url, token: "t" })), /Could not ask the Supervisor/);
  });
});

describe("secret path", () => {
  it("generates 128 random bits once, stores them privately and reuses them", async () => {
    const log = recorder();
    const first = await resolveSecretPath({}, dir, log);
    assert.equal(first.source, "generated");
    assert.match(first.path, /^\/private_[A-Za-z0-9_-]{22}$/);
    assert.equal((await stat(join(dir, SECRET_PATH_FILE))).mode & 0o777, 0o600);
    const second = await resolveSecretPath({}, dir, log);
    assert.deepEqual(second, { path: first.path, source: "stored" });
    assert.notEqual((await resolveSecretPath({}, await mkdtemp(join(dir, "other-")), log)).path, first.path);
  });

  it("lets secret_path override the stored path without replacing it", async () => {
    const stored = await resolveSecretPath({}, dir, recorder());
    const override = await resolveSecretPath({ secret_path: "my-own_path-1234567890" }, dir, recorder());
    assert.deepEqual(override, { path: "/my-own_path-1234567890", source: "option" });
    assert.equal((await readFile(join(dir, SECRET_PATH_FILE), "utf8")).trim(), stored.path);
  });

  it("rejects an override a client could not send, naming the option", async () => {
    await assert.rejects(resolveSecretPath({ secret_path: "has space" }, dir, recorder()), /^Error: secret_path must be a URL path/);
  });

  it("replaces a stored path that is no longer valid", async () => {
    await writeFile(join(dir, SECRET_PATH_FILE), "not a path\n");
    const log = recorder();
    const replaced = await resolveSecretPath({}, dir, log);
    assert.equal(replaced.source, "generated");
    assert.match(log.warnings[0]!, /replacing/);
  });
});

describe("app settings", () => {
  it("passes extra Z2M_ settings and refuses the ones the app owns", () => {
    const log = recorder();
    const extra = extraEnv(
      ["Z2M_STALE_HOURS=48", "Z2M_MQTT_CA=/ssl/ca.pem", "Z2M_WRITE_MODE=full", "Z2M_HTTP_PORT=1", "Z2M_TRANSPORT=stdio", "PATH=/x", "Z2M_X=a=b", ""],
      log,
    );
    assert.deepEqual(extra, { Z2M_STALE_HOURS: "48", Z2M_MQTT_CA: "/ssl/ca.pem", Z2M_X: "a=b" });
    assert.equal(log.warnings.length, 4);
    assert.match(log.warnings[0]!, /Z2M_WRITE_MODE; set the write_mode option/);
  });

  it("runs over HTTP on the secret path with the broker and options", () => {
    const env = appEnv({
      options: { base_topic: "z2m", write_mode: "off", env_vars: ["Z2M_STALE_HOURS=48"] },
      broker: BROKER,
      secretPath: "/private_x",
      port: APP_PORT,
      log: recorder(),
      hostname: "abcd1234-zigbee2mqtt-mcp",
    });
    assert.deepEqual(env, {
      Z2M_MQTT_CLIENT_ID: "zigbee2mqtt-mcp-abcd1234-zigbee2mqtt-mcp",
      Z2M_STALE_HOURS: "48",
      Z2M_TRANSPORT: "http",
      Z2M_HTTP_HOST: "::",
      Z2M_HTTP_PORT: "9584",
      Z2M_HTTP_PATH: "/private_x",
      Z2M_MQTT_URL: "mqtt://core-mosquitto:1883",
      Z2M_MQTT_USERNAME: "addons",
      Z2M_MQTT_PASSWORD: "pw",
      Z2M_BASE_TOPIC: "z2m",
      Z2M_WRITE_MODE: "off",
      Z2M_LOG_LEVEL: "info",
    });
  });

  it("names the option when the token could never match", () => {
    assert.throws(
      () => appEnv({ options: { http_auth_token: "two words" }, broker: BROKER, secretPath: "/p", port: 1, log: recorder() }),
      /^Error: http_auth_token must not contain whitespace$/,
    );
  });

  it("gives each app its own MQTT client ID, which env_vars may still set", () => {
    const input = { broker: BROKER, secretPath: "/p", port: 1, log: recorder() };
    assert.notEqual(
      appEnv({ ...input, options: {}, hostname: "aaaa-zigbee2mqtt-mcp" }).Z2M_MQTT_CLIENT_ID,
      appEnv({ ...input, options: {}, hostname: "bbbb-zigbee2mqtt-mcp-local" }).Z2M_MQTT_CLIENT_ID,
    );
    const custom = appEnv({ ...input, options: { env_vars: ["Z2M_MQTT_CLIENT_ID=mine"] }, hostname: "h" });
    assert.equal(custom.Z2M_MQTT_CLIENT_ID, "mine");
  });
});

describe("discovery and banner", () => {
  it("announces exactly the served URL, with the token only when set", () => {
    assert.deepEqual(discoveryMessage("abc-zigbee2mqtt-mcp", 9584, "/private_x"), {
      service: "mcp",
      config: { url: "http://abc-zigbee2mqtt-mcp:9584/private_x" },
    });
    assert.deepEqual(discoveryMessage("h", 1, "/p", "tok").config, { url: "http://h:1/p", token: "tok" });
  });

  it("lists the network URL before the app URL, as DOCS.md shows", () => {
    const lines = banner({ path: "/p", port: 9584, hostname: "h", hostPort: 9584, announced: true, tokenRequired: false });
    const network = lines.findIndex((line) => line.startsWith("From your network:"));
    const app = lines.findIndex((line) => line.startsWith("App URL"));
    assert.ok(network >= 0 && app > network);
  });

  it("says when the port is not published and when a token is required", () => {
    const text = banner({ path: "/p", port: 9584, hostname: "h", hostPort: null, announced: false, tokenRequired: true }).join("\n");
    assert.match(text, /not announced/);
    assert.match(text, /not published/);
    assert.match(text, /Authorization: Bearer/);
    assert.doesNotMatch(text, /From your network/);
  });
});

async function postList(url: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(LIST),
  });
}

async function toolNames(response: Response): Promise<string[]> {
  const text = await response.text();
  const data = text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("");
  return (JSON.parse(data || text) as { result: { tools: { name: string }[] } }).result.tools.map((tool) => tool.name);
}

describe("broker check", () => {
  const BROKER_CONFIG = { mqttUrl: "mqtt://b:1883", baseTopic: "zigbee2mqtt" };
  const BRIDGE = {
    info: { version: "2.6.3" },
    devices: [{ type: "Coordinator" }, { type: "Router" }, { type: "EndDevice" }],
  };

  it("logs the broker, the Zigbee2MQTT version and the device count once connected", async () => {
    const log = recorder();
    const result = await checkBroker(
      { snapshot: async () => BRIDGE },
      { mqttUrl: "mqtt://addons:pw@core-mosquitto:1883", baseTopic: "zigbee2mqtt" },
      log,
    );
    assert.equal(result.ok, true);
    assert.equal(log.infos[0], result.message);
    assert.match(result.message, /connected to mqtt:\/\/[^ ]*core-mosquitto:1883; Zigbee2MQTT 2\.6\.3 answers under 'zigbee2mqtt' with 2 devices\.$/);
    assert.ok(!result.message.includes("pw"));
  });

  it("tries again before giving up, for a broker that starts later", async () => {
    let calls = 0;
    const probe = { snapshot: async () => (++calls < 3 ? Promise.reject(new Error("connect ECONNREFUSED")) : BRIDGE) };
    const log = recorder();
    const result = await checkBroker(probe, BROKER_CONFIG, log, { attempts: 3, delayMs: 0 });
    assert.equal(result.ok, true);
    assert.equal(calls, 3);
    assert.deepEqual(log.errors, []);
  });

  it("logs one clear error with the reason when the broker never works", async () => {
    let calls = 0;
    const probe = {
      snapshot: async () => {
        calls++;
        throw new Error("MQTT connection to mqtt://b:1883 failed: Connection refused: Not authorized");
      },
    };
    const log = recorder();
    const result = await checkBroker(probe, BROKER_CONFIG, log, { attempts: 2, delayMs: 0 });
    assert.equal(result.ok, false);
    assert.equal(calls, 2);
    assert.deepEqual(log.errors, [result.message]);
    assert.match(result.message, /^MQTT broker: not working: .*Not authorized\. Tools fail until this is fixed\. Check mqtt_url/);
  });

  it("does not try a refused login again, and says how to recover", async () => {
    let calls = 0;
    const probe = {
      snapshot: async () => {
        calls++;
        throw new BrokerAuthError("MQTT connection to mqtt://b:1883 failed: Connection refused: Not authorized");
      },
    };
    const log = recorder();
    const result = await checkBroker(probe, BROKER_CONFIG, log, { attempts: 3, delayMs: 0 });
    assert.equal(result.ok, false);
    assert.equal(calls, 1);
    assert.deepEqual(log.errors, [result.message]);
    assert.match(result.message, /^MQTT broker: not working: .*Not authorized\. Tools fail until this is fixed\./);
    assert.match(result.message, /mqtt_username and mqtt_password .* then restart this app/);
    assert.match(result.message, /fixed on the broker works from the next tool call/);
  });

  it("keeps the broker login and a URL token out of every line it logs", async () => {
    const config = {
      mqttUrl: "ws://u:hunter2secret@[::1]:1883/mqtt?token=example-secret",
      baseTopic: "zigbee2mqtt",
      password: "hunter2secret",
    };
    // mqtt.js quotes the URL it could not parse, brackets dropped.
    const probe = {
      snapshot: async () => {
        throw new SyntaxError("Invalid URL: ws://u:hunter2secret@::1:1883/mqtt?token=example-secret");
      },
    };
    const log = recorder();
    const result = await checkBroker(probe, config, log, { attempts: 2, delayMs: 0 });
    const logged = [...log.debugs, ...log.errors, result.message].join("\n");
    assert.ok(log.debugs.length > 0 && log.errors.length > 0);
    assert.ok(!logged.includes("example-secret") && !logged.includes("hunter2secret"), logged);
    assert.match(result.message, /Invalid URL: ws:\/\/\*\*\*@::1:1883\/mqtt\?\*\*\*/);
  });

  it("stops between tries when shutdown begins", { timeout: 2_000 }, async () => {
    const controller = new AbortController();
    let calls = 0;
    const probe = {
      snapshot: async () => {
        calls++;
        throw new Error("connect ECONNREFUSED");
      },
    };
    const log = recorder();
    const pending = checkBroker(probe, BROKER_CONFIG, log, { attempts: 3, delayMs: 60_000, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    const result = await pending;
    assert.equal(calls, 1);
    assert.equal(result.ok, false);
    assert.match(result.message, /stopped by shutdown/);
    assert.deepEqual(log.errors, []);
  });
});

describe("runApp", () => {
  it("starts on the broker Home Assistant provides and announces a URL that serves the tools", async (t) => {
    const warn = t.mock.method(console, "warn", () => undefined);
    const socketPath = join(dir, "supervisor.sock");
    fake = await fakeSupervisor(
      { mqtt: MOSQUITTO, info: { hostname: "127.0.0.1", network: { [`${APP_PORT}/tcp`]: 9584 } } },
      { socketPath },
    );
    await writeOptions({ base_topic: "zigbee2mqtt", write_mode: "off", log_level: "silent", env_vars: [] });
    const printed: string[] = [];
    run = await runApp({ dataDir: dir, supervisor: createSupervisor({ socketPath }), port: 0, print: (line) => printed.push(line), brokerCheck: false });

    const secret = (await readFile(join(dir, SECRET_PATH_FILE), "utf8")).trim();
    const port = run.started.http!.port;
    assert.equal(run.url, `http://127.0.0.1:${port}${secret}`);
    const discovery = fake.requests.find((request) => request.path === "/discovery");
    assert.deepEqual(discovery?.body, { service: "mcp", config: { url: run.url } });
    assert.ok(fake.requests.every((request) => request.authorization === undefined));

    assert.equal(run.started.config.mqttUrl, "mqtt://core-mosquitto:1883");
    assert.equal(run.started.config.username, "addons");
    const response = await postList(run.url!);
    assert.equal(response.status, 200);
    assert.ok((await toolNames(response)).includes("z2m_health_report"));
    assert.equal((await postList(`http://127.0.0.1:${port}/mcp`)).status, 404);
    // Docker hands IPv6 clients of the published port to the container over IPv6 (#48).
    assert.equal((await postList(`http://[::1]:${port}${secret}`)).status, 200);
    // Bound to all interfaces with no Host list, yet without the SDK's DNS rebinding warning.
    assert.equal(warn.mock.callCount(), 0);

    const text = printed.join("\n");
    assert.match(text, /offers it under Model Context Protocol/);
    assert.ok(text.includes(`From your network: http://<your Home Assistant address>:9584${secret}`));
  });

  it("over TCP sends the Supervisor token, and announces and requires the app's own token", async () => {
    fake = await fakeSupervisor({ token: "sup", mqtt: MOSQUITTO, info: { hostname: "127.0.0.1" } });
    await writeOptions({ write_mode: "off", log_level: "silent", http_auth_token: "app-token", secret_path: "/private_fixed-path-for-tests" });
    run = await runApp({ dataDir: dir, supervisor: createSupervisor({ baseUrl: fake.url, token: "sup" }), port: 0, print: () => {}, brokerCheck: false });

    assert.ok(fake.requests.every((request) => request.authorization === "Bearer sup"));
    const discovery = fake.requests.find((request) => request.path === "/discovery");
    assert.deepEqual((discovery?.body as { config: unknown }).config, { url: run.url, token: "app-token" });
    assert.equal((await postList(run.url!)).status, 401);
    assert.equal((await postList(run.url!, { Authorization: "Bearer app-token" })).status, 200);
  });

  it("keeps serving when Home Assistant refuses the announcement", async () => {
    fake = await fakeSupervisor({ mqtt: MOSQUITTO, info: { hostname: "127.0.0.1" }, discoveryStatus: 403 });
    await writeOptions({ write_mode: "off", log_level: "silent" });
    const printed: string[] = [];
    run = await runApp({ dataDir: dir, supervisor: createSupervisor({ baseUrl: fake.url, token: "t" }), port: 0, print: (line) => printed.push(line), brokerCheck: false });
    assert.equal(run.url, undefined);
    assert.match(printed.join("\n"), /not announced/);
    const secret = (await readFile(join(dir, SECRET_PATH_FILE), "utf8")).trim();
    assert.equal((await postList(`http://127.0.0.1:${run.started.http!.port}${secret}`)).status, 200);
  });

  it("names the server for Home Assistant and reports a broker it cannot reach", async () => {
    fake = await fakeSupervisor({ info: { hostname: "127.0.0.1" } });
    await writeOptions({ mqtt_url: "mqtt://127.0.0.1:1", write_mode: "off", log_level: "silent" });
    run = await runApp({
      dataDir: dir,
      supervisor: createSupervisor({ baseUrl: fake.url, token: "t" }),
      port: 0,
      print: () => {},
      brokerCheck: { attempts: 1, delayMs: 0 },
    });
    const response = await fetch(run.url!, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
      }),
    });
    const text = await response.text();
    const body = JSON.parse(text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("") || text);
    assert.equal(body.result.serverInfo.name, APP_SERVER_NAME);
    assert.equal(APP_SERVER_NAME, "Zigbee2MQTT MCP");

    const result = await run.brokerCheck!;
    assert.equal(result.ok, false);
    assert.match(result.message, /^MQTT broker: not working: .*127\.0\.0\.1:1/);
  });

  it("refuses to start without a broker", async () => {
    fake = await fakeSupervisor({ mqtt: 400 });
    await writeOptions({ log_level: "silent" });
    await assert.rejects(
      runApp({ dataDir: dir, supervisor: createSupervisor({ baseUrl: fake.url, token: "t" }), port: 0, print: () => {} }),
      new RegExp(NO_BROKER.slice(0, 40)),
    );
  });
});
