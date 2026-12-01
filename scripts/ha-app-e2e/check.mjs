// Checks what the fake Home Assistant saw in the app's container test.
// Usage: node check.mjs <result.json> <tcp|socket>
import { readFileSync } from "node:fs";

const [file, mode] = process.argv.slice(2);
const appHost = process.env.APP_HOSTNAME ?? "z2m-app";
const { result, seen } = JSON.parse(readFileSync(file, "utf8"));
const problems = [];
const expect = (ok, what) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) problems.push(what);
};

expect(result.state === "done", `the app announced itself and the server answered (${result.state}${result.error ? `: ${result.error}` : ""})`);
const url = result.discovery?.config?.url ?? "";
expect(new RegExp(`^http://${appHost}:9584/private_[A-Za-z0-9_-]{22}$`).test(url), "the announced URL is the app hostname, port 9584 and a 128-bit secret path");
expect(result.initialize?.status === 200 && result.initialize?.server?.name === "Zigbee2MQTT MCP", "initialize succeeds at the announced URL, as Zigbee2MQTT MCP");
expect((result.tools ?? []).length >= 15 && result.tools.includes("z2m_health_report"), `tools/list offers the tools (${(result.tools ?? []).length})`);
expect(result.health?.status === 200 && result.health?.isError !== true, "z2m_health_report runs against the broker");
expect(/kitchen_sensor/.test(result.health?.text ?? ""), "the health report reads the seeded Zigbee2MQTT bridge");
expect(result.wrongPath === 404, "/mcp is not served");

if (mode === "tcp") {
  expect(result.discovery?.config?.token === "app-token", "the announcement carries http_auth_token");
  expect(result.withoutToken === 401, "a request without the token is refused");
  expect(seen.length > 0 && seen.every((s) => s.via === "tcp" && s.authorization === "Bearer sup-token"), "every Supervisor call went over TCP with the token");
} else {
  expect(result.discovery?.config?.token === undefined, "the announcement carries no token");
  expect(seen.length > 0 && seen.every((s) => s.via === "socket" && s.authorization === null), "every Supervisor call went over the socket without a token");
}

if (problems.length > 0) {
  console.error(`${problems.length} check(s) failed`);
  process.exit(1);
}
