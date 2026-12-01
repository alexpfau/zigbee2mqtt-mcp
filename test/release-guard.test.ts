import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

// Runs scripts/verify-release-ref.sh the way the publish workflow does: in a
// fresh shallow checkout of one ref, against an origin that holds the tags.
const SCRIPT = fileURLToPath(new URL("../../scripts/verify-release-ref.sh", import.meta.url));

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  assert.equal(res.status, 0, `git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}

/** An origin with main and a maintainer clone to commit and tag from. */
function repo() {
  const root = mkdtempSync(join(tmpdir(), "release-guard-"));
  roots.push(root);
  const origin = join(root, "origin.git");
  const dev = join(root, "dev");
  git(root, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(root, "clone", "--quiet", `file://${origin}`, dev);
  mkdirSync(join(dev, "homeassistant-app"));

  const commit = (pkg: string, app = pkg) => {
    writeFileSync(join(dev, "package.json"), JSON.stringify({ name: "x", version: pkg }));
    writeFileSync(join(dev, "homeassistant-app", "config.yaml"), `name: x\nversion: "${app}"\n`);
    git(dev, "add", "-A");
    git(dev, "commit", "--quiet", "--allow-empty", "-m", `v${pkg}`);
    git(dev, "push", "--quiet", "origin", "HEAD:main");
  };
  const tag = (name: string, annotated = false) => {
    git(dev, "tag", ...(annotated ? ["-a", "-m", name] : []), name);
    git(dev, "push", "--quiet", "origin", `refs/tags/${name}`);
  };
  /** Checks out ref as actions/checkout does, and runs the guard there. */
  const run = (ref: string, event: { ref: string; name: string }) => {
    const work = mkdtempSync(join(root, "run-"));
    git(work, "clone", "--quiet", "--depth=1", "--no-tags", "--branch", ref, `file://${origin}`, ".");
    const output = join(work, ".github_output");
    writeFileSync(output, "");
    const res = spawnSync("bash", [SCRIPT], {
      cwd: work,
      encoding: "utf8",
      env: { ...GIT_ENV, GITHUB_REF: event.ref, GITHUB_REF_NAME: event.name, GITHUB_OUTPUT: output },
    });
    return { status: res.status, stderr: res.stderr, output: readFileSync(output, "utf8") };
  };
  const tagPush = (name: string) => run(name, { ref: `refs/tags/${name}`, name });
  const dispatch = (branch: string) => run(branch, { ref: `refs/heads/${branch}`, name: branch });
  return { commit, tag, tagPush, dispatch };
}

function passes(res: { status: number | null; stderr: string; output: string }, version: string) {
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.output, `version=${version}\n`);
}

function fails(res: { status: number | null; stderr: string; output: string }, why: RegExp) {
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, why);
  assert.equal(res.output, "");
}

describe("verify-release-ref.sh", () => {
  it("passes a tag push on the tagged commit", () => {
    const r = repo();
    r.commit("1.2.3");
    r.tag("v1.2.3");
    passes(r.tagPush("v1.2.3"), "1.2.3");
  });

  it("passes a re-run of a tag push after main has moved on", () => {
    const r = repo();
    r.commit("1.2.3");
    r.tag("v1.2.3");
    r.commit("1.2.4");
    passes(r.tagPush("v1.2.3"), "1.2.3");
  });

  it("passes a dispatch from a branch that is still on the tagged commit", () => {
    const r = repo();
    r.commit("1.2.3");
    r.tag("v1.2.3");
    passes(r.dispatch("main"), "1.2.3");
  });

  it("follows an annotated tag to its commit", () => {
    const r = repo();
    r.commit("1.2.3");
    r.tag("v1.2.3", true);
    passes(r.dispatch("main"), "1.2.3");
    passes(r.tagPush("v1.2.3"), "1.2.3");
  });

  it("stops a dispatch from a branch whose version has no tag", () => {
    const r = repo();
    r.commit("1.2.3");
    r.tag("v1.2.3");
    r.commit("1.2.4");
    fails(r.dispatch("main"), /Tag v1\.2\.4 does not exist/);
  });

  it("stops a dispatch from a branch that is not the tagged commit", () => {
    const r = repo();
    r.commit("1.2.3");
    r.tag("v1.2.3");
    r.commit("1.2.3");
    fails(r.dispatch("main"), /not on the commit tagged v1\.2\.3/);
  });

  it("stops a tag whose name differs from package.json", () => {
    const r = repo();
    r.commit("1.2.3");
    r.tag("v1.2.4");
    fails(r.tagPush("v1.2.4"), /Tag v1\.2\.4 does not match package\.json version 1\.2\.3/);
  });

  it("stops when the app version differs from package.json", () => {
    const r = repo();
    r.commit("1.2.3", "1.2.2");
    r.tag("v1.2.3");
    fails(r.tagPush("v1.2.3"), /config\.yaml version '1\.2\.2' does not match package\.json 1\.2\.3/);
  });
});
