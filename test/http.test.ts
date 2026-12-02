import assert from "node:assert/strict";
import { Server, request } from "node:http";
import { afterEach, describe, it } from "node:test";
import { createLogger, type Config } from "../src/config.js";
import { isLoopback, pathMatcher, startHttp, type HttpHandle, type HttpOptions } from "../src/http.js";
import { createServer } from "../src/server.js";
import { selectTools, type ToolContext } from "../src/tools.js";
import { config } from "./helpers.js";

const TOKEN = "correct-horse-battery-staple";
const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" };

let handle: HttpHandle | undefined;
afterEach(async () => {
  await handle?.close();
  handle = undefined;
});

/** Starts the transport on a free loopback port. No tool here reaches the client. */
async function start(overrides: Partial<Config> = {}, warnings: string[] = [], options?: HttpOptions): Promise<string> {
  const cfg = config({ transport: "http", writeMode: "off", ...overrides });
  const ctx = { config: cfg } as ToolContext;
  const tools = selectTools(cfg.writeMode);
  const log = { ...createLogger("silent"), warn: (...args: unknown[]) => void warnings.push(args.join(" ")) };
  handle = await startHttp(cfg, () => createServer(ctx, tools, log, "0.0.0-test"), log, options);
  return `http://127.0.0.1:${handle.port}${cfg.httpPath}`;
}

function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** The reply to a single request, whether it came back as JSON or as an event stream. */
async function reply(response: Response): Promise<any> {
  const text = await response.text();
  const data = text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice(6));
  return JSON.parse(data.length > 0 ? data.join("") : text);
}

/** fetch refuses to set Host, so the rebinding test needs a raw request. */
function statusForHost(url: string, host: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "POST", headers: { Host: host, "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end(JSON.stringify(LIST));
  });
}

describe("HTTP transport", () => {
  it("serves tools/list without a session", async () => {
    const url = await start();
    const response = await post(url, LIST);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("mcp-session-id"), null);
    const names = (await reply(response)).result.tools.map((tool: { name: string }) => tool.name);
    assert.deepEqual(names, selectTools("off").map((tool) => tool.name));
  });

  it("answers an initialize handshake", async () => {
    const url = await start();
    const response = await post(url, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
    });
    assert.equal(response.status, 200);
    const { serverInfo } = (await reply(response)).result;
    assert.equal(serverInfo.name, "zigbee2mqtt-mcp");
    assert.equal(serverInfo.title, "Zigbee2MQTT MCP");
  });

  it("serves every request independently", async () => {
    const url = await start();
    const replies = await Promise.all([1, 2, 3].map((id) => post(url, { ...LIST, id }).then(reply)));
    assert.deepEqual(replies.map((message) => message.id), [1, 2, 3]);
  });

  it("refuses GET and DELETE, which only a session would use", async () => {
    const url = await start();
    for (const method of ["GET", "DELETE"]) {
      const response = await fetch(url, { method });
      assert.equal(response.status, 405);
      assert.equal(response.headers.get("allow"), "POST");
    }
  });

  it("answers a malformed body with a JSON-RPC error, not an HTML page", async () => {
    const url = await start();
    const response = await post(url, "{not json");
    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { error: { code: number } }).error.code, -32700);
  });

  it("refuses a foreign Host header on a loopback bind", async () => {
    const url = await start();
    assert.equal(await statusForHost(url, "evil.example"), 403);
    assert.equal(await statusForHost(url, `localhost:${handle!.port}`), 200);
  });

  it("accepts only the listed Host names when given a list", async () => {
    const url = await start({ httpAllowedHosts: ["z2m.internal"] });
    assert.equal(await statusForHost(url, "z2m.internal"), 200);
    assert.equal(await statusForHost(url, "localhost"), 403);
  });

  it("answers any other path with a JSON-RPC 404", async () => {
    const url = await start();
    for (const path of ["/", "/MCP", "/mcp/extra", "/mcpx", "/mcp//"]) {
      const response = await post(new URL(path, url).href, LIST);
      assert.equal(response.status, 404, path);
      assert.equal(((await response.json()) as { error: { code: number } }).error.code, -32000);
    }
    assert.equal((await post(`${url}/`, LIST)).status, 200);
  });
});

describe("HTTP path", () => {
  const SECRET = "/private_Zx9-k_3Qw7Lm0Pn2Rt4Vy6";

  it("serves only the configured path, case included", async () => {
    const url = await start({ httpPath: SECRET });
    const at = (path: string) => post(new URL(path, url).href, LIST);
    assert.equal((await at(SECRET)).status, 200);
    assert.equal((await at(`${SECRET}/`)).status, 200);
    for (const path of ["/mcp", SECRET.toUpperCase(), SECRET.slice(0, -1), `${SECRET}x`, `${SECRET}/mcp`, "/private_"]) {
      assert.equal((await at(path)).status, 404, path);
    }
  });

  it("refuses other methods on the configured path", async () => {
    const url = await start({ httpPath: SECRET });
    const response = await fetch(new URL(SECRET, url), { method: "GET" });
    assert.equal(response.status, 405);
  });

  it("answers a wrong path with 404 before asking for a token", async () => {
    const url = await start({ httpPath: SECRET, httpAuthToken: TOKEN });
    assert.equal((await post(new URL("/mcp", url).href, LIST)).status, 404);
    assert.equal((await post(new URL(SECRET, url).href, LIST)).status, 401);
    const response = await post(new URL(SECRET, url).href, LIST, { Authorization: `Bearer ${TOKEN}` });
    assert.equal(response.status, 200);
  });

  it("matches exactly, allowing one trailing slash", () => {
    const matches = pathMatcher("/a/b");
    assert.ok(matches("/a/b") && matches("/a/b/"));
    assert.ok(!matches("/a/b//") && !matches("/A/b") && !matches("/a") && !matches("/a/b/c") && !matches("/"));
  });
});

describe("HTTP bearer authentication", () => {
  it("is not required when no token is configured", async () => {
    const url = await start();
    assert.equal((await post(url, LIST)).status, 200);
  });

  it("rejects a request without a token and says how to authenticate", async () => {
    const url = await start({ httpAuthToken: TOKEN });
    const response = await post(url, LIST);
    assert.equal(response.status, 401);
    assert.match(response.headers.get("www-authenticate") ?? "", /^Bearer /);
  });

  it("rejects a wrong token, a prefix of the token and another scheme", async () => {
    const url = await start({ httpAuthToken: TOKEN });
    for (const authorization of [`Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(0, -1)}`, `Basic ${TOKEN}`, TOKEN]) {
      const response = await post(url, LIST, { Authorization: authorization });
      assert.equal(response.status, 401, authorization);
    }
  });

  it("never repeats the configured token in a rejection", async () => {
    const url = await start({ httpAuthToken: TOKEN });
    const response = await post(url, LIST, { Authorization: "Bearer wrong" });
    const seen = (await response.text()) + JSON.stringify([...response.headers]);
    assert.ok(!seen.includes(TOKEN));
  });

  it("accepts the configured token", async () => {
    const url = await start({ httpAuthToken: TOKEN });
    const response = await post(url, LIST, { Authorization: `Bearer ${TOKEN}` });
    assert.equal(response.status, 200);
    assert.ok((await reply(response)).result.tools.length > 0);
  });

  it("guards every method on the endpoint, not only POST", async () => {
    const url = await start({ httpAuthToken: TOKEN });
    assert.equal((await fetch(url)).status, 401);
  });
});

describe("HTTP exposure warning", () => {
  it("warns when reachable from other machines without a token", async () => {
    const warnings: string[] = [];
    await start({ httpHost: "0.0.0.0" }, warnings);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /without Z2M_HTTP_AUTH_TOKEN/);
  });

  it("stays quiet on loopback, and when a token is set", async () => {
    const warnings: string[] = [];
    await start({}, warnings);
    await handle!.close();
    await start({ httpHost: "0.0.0.0", httpAuthToken: TOKEN }, warnings);
    assert.deepEqual(warnings, []);
  });

  it("stays quiet when a custom path stands in for the token", async () => {
    const warnings: string[] = [];
    await start({ httpHost: "0.0.0.0", httpPath: "/private_Zx9-k_3Qw7Lm0Pn2Rt4Vy6" }, warnings);
    assert.deepEqual(warnings, []);
  });

  it("takes IPv4 and IPv6 clients when bound to ::", async () => {
    const url = await start({ httpHost: "::", httpAuthToken: TOKEN });
    const auth = { Authorization: `Bearer ${TOKEN}` };
    assert.equal((await post(url, LIST, auth)).status, 200);
    assert.equal((await post(`http://[::1]:${handle!.port}/mcp`, LIST, auth)).status, 200);
    assert.equal(handle!.host, "::");
  });

  it("listens on IPv4 alone, and says so, where :: fails for want of IPv6", async (t) => {
    const listen = Server.prototype.listen;
    t.mock.method(Server.prototype, "listen", function (this: Server, ...args: unknown[]) {
      if (args[1] === "::") {
        const error = Object.assign(new Error("listen EAFNOSUPPORT: address family not supported"), { code: "EAFNOSUPPORT" });
        process.nextTick(() => this.emit("error", error));
        return this;
      }
      return (listen as (...a: unknown[]) => Server).apply(this, args);
    });
    const warnings: string[] = [];
    const url = await start({ httpHost: "::", httpAuthToken: TOKEN }, warnings);
    assert.equal((await post(url, LIST, { Authorization: `Bearer ${TOKEN}` })).status, 200);
    assert.deepEqual(warnings, ["IPv6 is not available here, so listening on IPv4 only (0.0.0.0)"]);
    // The startup line names the address actually listened on.
    assert.equal(handle!.host, "0.0.0.0");
  });

  it("treats only loopback names as local", () => {
    assert.ok(isLoopback("127.0.0.1") && isLoopback("localhost") && isLoopback("::1"));
    assert.ok(!isLoopback("0.0.0.0") && !isLoopback("192.168.1.10"));
  });
});

describe("HTTP Host check for the Home Assistant app", () => {
  const SECRET = "/private_Zx9-k_3Qw7Lm0Pn2Rt4Vy6";
  const auth = { Authorization: `Bearer ${TOKEN}` };

  it("accepts any Host name on an all-interfaces bind, without the SDK's rebinding warning", async (t) => {
    const warn = t.mock.method(console, "warn", () => undefined);
    const url = await start({ httpHost: "0.0.0.0", httpPath: SECRET, httpAuthToken: TOKEN }, [], { anyHost: true });
    assert.equal(warn.mock.callCount(), 0);
    for (const host of ["a0d7b954-zigbee2mqtt-mcp:9584", "homeassistant.local", "192.168.1.10:9584", "ha.example.ts.net"]) {
      assert.equal(await statusForHost(url, host, auth), 200, host);
    }
  });

  it("still refuses a wrong path and a wrong token under any Host name", async () => {
    const url = await start({ httpHost: "0.0.0.0", httpPath: SECRET, httpAuthToken: TOKEN }, [], { anyHost: true });
    assert.equal(await statusForHost(new URL("/mcp", url).href, "homeassistant.local", auth), 404);
    assert.equal(await statusForHost(url, "homeassistant.local", { Authorization: "Bearer wrong" }), 401);
    assert.equal(await statusForHost(url, "homeassistant.local"), 401);
  });

  it("parses request bodies as the SDK's app does", async () => {
    const large = JSON.stringify({ ...LIST, padding: "x".repeat(200_000) });
    for (const options of [{ anyHost: true }, {}]) {
      const url = await start({ httpHost: "0.0.0.0", httpPath: SECRET }, [], options);
      const malformed = await post(url, "{not json");
      assert.equal(malformed.status, 400);
      assert.equal(((await malformed.json()) as { error: { code: number } }).error.code, -32700);
      assert.equal((await post(url, large)).status, 413, JSON.stringify(options));
      assert.equal((await post(url, LIST)).status, 200);
      await handle!.close();
      handle = undefined;
    }
  });

  it("leaves the SDK's warning in place outside the app", async (t) => {
    const warn = t.mock.method(console, "warn", () => undefined);
    await start({ httpHost: "0.0.0.0", httpPath: SECRET });
    assert.equal(warn.mock.callCount(), 1);
    assert.match(String(warn.mock.calls[0]!.arguments[0]), /DNS rebinding/);
  });

  it("keeps the Host check on a loopback bind and with a Host list", async () => {
    let url = await start({}, [], { anyHost: true });
    assert.equal(await statusForHost(url, "evil.example"), 403);
    await handle!.close();
    url = await start({ httpHost: "0.0.0.0", httpAllowedHosts: ["z2m.internal"] }, [], { anyHost: true });
    assert.equal(await statusForHost(url, "z2m.internal"), 200);
    assert.equal(await statusForHost(url, "evil.example"), 403);
  });
});
