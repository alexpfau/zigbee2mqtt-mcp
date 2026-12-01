import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { createSupervisor, supervisorFromEnv, SupervisorError } from "../../src/ha/supervisor.js";
import { fakeSupervisor, type FakeSupervisor } from "./fake-supervisor.js";

let fake: FakeSupervisor | undefined;
let dir: string | undefined;
afterEach(async () => {
  await fake?.close();
  fake = undefined;
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("Supervisor client", () => {
  it("sends the token over TCP and returns the reply's data", async () => {
    fake = await fakeSupervisor({ token: "sup", info: { hostname: "abc-zigbee2mqtt-mcp" } });
    const supervisor = createSupervisor({ baseUrl: fake.url, token: "sup" });
    assert.deepEqual(await supervisor.get("/addons/self/info"), { hostname: "abc-zigbee2mqtt-mcp" });
    assert.equal(fake.requests[0]!.authorization, "Bearer sup");
  });

  it("sends no token over the app's socket", async () => {
    dir = await mkdtemp(join(tmpdir(), "z2m-sup-"));
    const socketPath = join(dir, "supervisor.sock");
    fake = await fakeSupervisor({}, { socketPath });
    const supervisor = createSupervisor({ socketPath, token: "never-sent" });
    await supervisor.post("/discovery", { service: "mcp", config: { url: "http://x:1/p" } });
    assert.equal(fake.requests[0]!.authorization, undefined);
    assert.deepEqual(fake.requests[0]!.body, { service: "mcp", config: { url: "http://x:1/p" } });
  });

  it("reports the Supervisor's own error message and status", async () => {
    fake = await fakeSupervisor({ mqtt: 400 });
    const supervisor = createSupervisor({ baseUrl: fake.url, token: "t" });
    await assert.rejects(
      supervisor.get("/services/mqtt"),
      (error: unknown) =>
        error instanceof SupervisorError && error.status === 400 && /GET \/services\/mqtt: Service not enabled/.test(error.message),
    );
  });

  it("reports an unreachable Supervisor without a status", async () => {
    const supervisor = createSupervisor({ baseUrl: "http://127.0.0.1:1", token: "t", timeoutMs: 2_000 });
    await assert.rejects(supervisor.get("/addons/self/info"), (error: unknown) => error instanceof SupervisorError && error.status === undefined);
  });

  it("prefers the socket when the token is there too, and is absent outside an app", async () => {
    assert.equal(supervisorFromEnv({}), undefined);
    dir = await mkdtemp(join(tmpdir(), "z2m-sup-"));
    const socketPath = join(dir, "supervisor.sock");
    fake = await fakeSupervisor({ info: { hostname: "h" } }, { socketPath });
    const supervisor = supervisorFromEnv({ SUPERVISOR_SOCKET: socketPath, SUPERVISOR_TOKEN: "t" });
    assert.deepEqual(await supervisor!.get("/addons/self/info"), { hostname: "h" });
    assert.equal(fake.requests[0]!.authorization, undefined);
  });
});
