import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";

// The publish workflow's steps that let a second run of a release finish:
// each must skip what an earlier run already published, and stop on anything
// it cannot read as a clear yes or no. Offline: a local registry and a fake gh.
const SCRIPTS = fileURLToPath(new URL("../../scripts/", import.meta.url));

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "release-steps-"));
  roots.push(dir);
  return dir;
}

interface Result {
  status: number;
  stdout: string;
  stderr: string;
}

/** Async, so the in-process registry below can answer while the script runs. */
function run(script: string, args: string[], env: Record<string, string>): Promise<Result> {
  return new Promise((resolve) => {
    execFile("bash", [join(SCRIPTS, script), ...args], { env: { ...process.env, ...env } }, (error, stdout, stderr) => {
      const status = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ status, stdout, stderr });
    });
  });
}

describe("scripts/registry-has-version.sh", () => {
  const listed = "/v0.1/servers/io.github.example%2Fserver/versions/1.2.3";
  const requests: string[] = [];
  let server: Server;
  let registry: string;

  before(async () => {
    server = createServer((req, res) => {
      requests.push(req.url ?? "");
      if (req.url === listed) res.writeHead(200).end("{}");
      else if (req.url?.includes("/versions/5.0.0")) res.writeHead(403).end("{}");
      else res.writeHead(404).end('{"title":"Not Found"}');
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  async function check(version: string) {
    const output = join(tempDir(), "output");
    writeFileSync(output, "");
    const res = await run("registry-has-version.sh", ["io.github.example/server", version], {
      MCP_REGISTRY_URL: registry,
      GITHUB_OUTPUT: output,
    });
    return { ...res, output: readFileSync(output, "utf8") };
  }

  it("skips a version the registry lists, asking for this server by its encoded name", async () => {
    requests.length = 0;
    const res = await check("1.2.3");
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.output, "exists=true\n");
    assert.deepEqual(requests, [listed]);
  });

  it("publishes a version the registry does not list", async () => {
    const res = await check("1.2.4");
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.output, "exists=false\n");
  });

  it("stops when the registry answers neither yes nor no", async () => {
    const res = await check("5.0.0");
    assert.notEqual(res.status, 0);
    assert.equal(res.output, "", "a registry error was read as an answer");
    assert.match(res.stderr, /Could not tell/);
  });
});

describe("scripts/wait-for-npm.sh", () => {
  const path = "/zigbee2mqtt-mcp/1.2.3";
  let server: Server;
  let registry: string;
  /** Status codes to answer with, in order; the last one repeats. */
  let answers: number[] = [];
  let requests: string[] = [];

  before(async () => {
    server = createServer((req, res) => {
      requests.push(req.url ?? "");
      const status = answers.length > 1 ? answers.shift()! : answers[0]!;
      res.writeHead(req.url === path ? status : 404).end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  function wait(seconds: number, ...statuses: number[]) {
    answers = statuses;
    requests = [];
    return run("wait-for-npm.sh", ["zigbee2mqtt-mcp", "1.2.3"], {
      NPM_REGISTRY_URL: registry,
      NPM_WAIT_SECONDS: String(seconds),
      NPM_WAIT_INTERVAL: "0.05",
    });
  }

  it("keeps checking until npm serves the version", async () => {
    const res = await wait(30, 404, 404, 200);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(requests, [path, path, path]);
  });

  it("keeps checking through a registry error", async () => {
    const res = await wait(30, 503, 200);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(requests.length, 2);
  });

  it("gives up at the deadline and says how to finish the release", async () => {
    // The script counts whole seconds ($SECONDS), so a 1-second deadline can
    // pass a few milliseconds after the first check. 2 seconds leaves at
    // least one full second of checks, even on a loaded machine.
    const res = await wait(2, 404);
    assert.equal(res.status, 1);
    assert.ok(requests.length > 1, "it gave up without checking again");
    assert.match(res.stderr, /did not appear on npm within/);
    assert.match(res.stderr, /Re-run failed jobs/);
  });
});

describe("scripts/github-release.sh", () => {
  /** A gh that answers `release view` as told and records every call. */
  function fakeGh(view: { status: number; stderr?: string }) {
    const bin = tempDir();
    const calls = join(bin, "calls");
    writeFileSync(calls, "");
    const gh = join(bin, "gh");
    writeFileSync(
      gh,
      [
        "#!/usr/bin/env bash",
        `printf '%s\\n' "$*" >> ${JSON.stringify(calls)}`,
        'if [ "$1 $2" = "release view" ]; then',
        `  printf '%s\\n' ${JSON.stringify(view.stderr ?? "")} >&2`,
        `  exit ${view.status}`,
        "fi",
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(gh, 0o755);
    return {
      env: { PATH: `${bin}:${process.env.PATH}` },
      calls: () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean),
    };
  }

  it("creates the release when the tag has none", async () => {
    const gh = fakeGh({ status: 1, stderr: "release not found" });
    const res = await run("github-release.sh", ["v1.2.3"], gh.env);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(gh.calls(), [
      "release view v1.2.3 --json tagName",
      "release create v1.2.3 --title v1.2.3 --generate-notes --verify-tag",
    ]);
  });

  it("leaves an existing release as it is", async () => {
    const gh = fakeGh({ status: 0 });
    const res = await run("github-release.sh", ["v1.2.3"], gh.env);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(gh.calls(), ["release view v1.2.3 --json tagName"]);
  });

  it("stops without creating anything when it cannot tell", async () => {
    const gh = fakeGh({ status: 1, stderr: "HTTP 502: Bad Gateway" });
    const res = await run("github-release.sh", ["v1.2.3"], gh.env);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Bad Gateway/);
    assert.deepEqual(gh.calls(), ["release view v1.2.3 --json tagName"]);
  });
});
