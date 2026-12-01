// Stands in for the Home Assistant Supervisor, and for Home Assistant itself,
// in the app's container test. No dependencies: it runs in node:24-alpine.
//
// It answers the three Supervisor calls the app makes. When the app announces
// itself it connects to the announced URL the way Home Assistant's Model
// Context Protocol integration does, and keeps what it saw for /__result on
// the admin port.
//
// Environment:
//   SUPERVISOR_TOKEN  token the TCP API accepts; empty refuses every TCP call
//   SOCKET_PATH       also serve the API on this Unix socket, without a token
//   MQTT_SERVICE      JSON for GET /services/mqtt, or a bare HTTP status
//   APP_HOSTNAME      hostname reported by GET /addons/self/info
//   API_PORT, ADMIN_PORT  TCP ports, 80 and 8080 by default
import { createServer } from "node:http";
import { rmSync } from "node:fs";

const supervisorToken = process.env.SUPERVISOR_TOKEN ?? "";
const socketPath = process.env.SOCKET_PATH ?? "";
const mqttService = JSON.parse(process.env.MQTT_SERVICE ?? "400");
const appHostname = process.env.APP_HOSTNAME ?? "z2m-app";

const seen = [];
let result = { state: "waiting" };

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : undefined;
}

function reply(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function supervisorApi(via) {
  return async (req, res) => {
    const body = await readBody(req);
    seen.push({ via, method: req.method, path: req.url, authorization: req.headers.authorization ?? null });
    if (via === "tcp" && (!supervisorToken || req.headers.authorization !== `Bearer ${supervisorToken}`)) {
      return reply(res, 401, { result: "error", message: "Unauthorized" });
    }
    if (req.method === "GET" && req.url === "/services/mqtt") {
      if (typeof mqttService === "number") return reply(res, mqttService, { result: "error", message: "Service not enabled" });
      return reply(res, 200, { result: "ok", data: mqttService });
    }
    if (req.method === "GET" && req.url === "/addons/self/info") {
      return reply(res, 200, { result: "ok", data: { hostname: appHostname, network: { "9584/tcp": 9584 } } });
    }
    if (req.method === "POST" && req.url === "/discovery") {
      reply(res, 200, { result: "ok", data: { uuid: "e2e" } });
      result = { state: "checking", discovery: body };
      result = await actAsHomeAssistant(body).catch((error) => ({ state: "failed", discovery: body, error: String(error) }));
      return;
    }
    reply(res, 404, { result: "error", message: "Not found" });
  };
}

/** One JSON-RPC call over Streamable HTTP; returns the HTTP status and the message. */
async function rpc(url, token, id, method, params) {
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
  const text = await response.text();
  const data = text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("");
  let message;
  try {
    message = JSON.parse(data || text);
  } catch {
    message = undefined;
  }
  return { status: response.status, message };
}

async function actAsHomeAssistant(discovery) {
  const { url, token } = discovery.config;
  const init = await rpc(url, token, 1, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "fake-home-assistant", version: "1" },
  });
  const list = await rpc(url, token, 2, "tools/list", {});
  const call = await rpc(url, token, 3, "tools/call", {
    name: "z2m_health_report",
    arguments: {},
    _meta: { "io.home-assistant/user_id": "0123456789abcdef" },
  });
  const content = call.message?.result?.content ?? [];
  const withoutToken = token ? (await rpc(url, undefined, 4, "tools/list", {})).status : null;
  const wrongPath = (await rpc(new URL("/mcp", url).href, token, 5, "tools/list", {})).status;
  return {
    state: "done",
    discovery,
    initialize: { status: init.status, server: init.message?.result?.serverInfo ?? null },
    tools: (list.message?.result?.tools ?? []).map((tool) => tool.name),
    health: {
      status: call.status,
      isError: call.message?.result?.isError ?? null,
      text: content.map((part) => part.text ?? "").join(""),
    },
    withoutToken,
    wrongPath,
  };
}

createServer(supervisorApi("tcp")).listen(Number(process.env.API_PORT ?? 80));
if (socketPath) {
  rmSync(socketPath, { force: true });
  createServer(supervisorApi("socket")).listen(socketPath);
}
createServer((req, res) => reply(res, 200, { result, seen })).listen(Number(process.env.ADMIN_PORT ?? 8080));
console.log(`fake Supervisor ready${socketPath ? ` (socket ${socketPath})` : ""}`);
