#!/usr/bin/env node
/**
 * Mutation check for the unit suite.
 *
 * A passing test suite only proves the tests ran. This deliberately breaks the
 * source one change at a time and asserts the suite notices each one. A mutant
 * that survives marks behavior nothing actually tests.
 *
 *   node scripts/mutate.mjs            # every mutant
 *   node scripts/mutate.mjs redact     # only mutants whose name matches
 *
 * Exits non-zero if any mutant survives. Source files are always restored,
 * including on Ctrl-C.
 */
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * A mutant can leave a test waiting forever. Failing that test after this
 * long counts the mutant as detected instead of stalling the run.
 */
const TEST_TIMEOUT_MS = 60_000;

/**
 * A canceled test can still hold its file's process open, with a child
 * process, a socket or a polling loop, and a test that blocks the event loop
 * is never canceled. The whole suite is stopped after this long.
 */
const SUITE_TIMEOUT_MS = 5 * 60_000;

/** Each entry replaces `from` with `to` in `file`; `from` must appear exactly once. */
const MUTANTS = [
  {
    name: "coordinator_check gated on vendor again",
    file: "src/devices.ts",
    from: "const BACKUP_CAPABLE = /^(zStack|znp|ember)/i;",
    to: "const BACKUP_CAPABLE = /^z(Stack|np)/i;",
  },
  {
    name: "weak-link boundary off-by-one",
    file: "src/devices.ts",
    from: "device.linkquality < config.weakLinkThreshold",
    to: "device.linkquality <= config.weakLinkThreshold",
  },
  {
    name: "low-battery boundary off-by-one",
    file: "src/devices.ts",
    from: "device.battery < config.lowBatteryThreshold",
    to: "device.battery <= config.lowBatteryThreshold",
  },
  {
    name: "disabled devices no longer short-circuit",
    file: "src/devices.ts",
    from: "continue; // disabled devices produce no traffic, so other checks are noise",
    to: "",
  },
  {
    name: "staleness ignores the capability gate",
    file: "src/devices.ts",
    from: "if (capabilities.last_seen && device.last_seen) {",
    to: "if (device.last_seen) {",
  },
  {
    name: "availability name split on the first slash",
    file: "src/topics.ts",
    from: 'return { kind: "availability", device: rest.slice(0, -AVAILABILITY_SUFFIX.length) };',
    to: 'return { kind: "availability", device: rest.split("/")[0]! };',
  },
  {
    name: "command topics fall through to state",
    file: "src/topics.ts",
    from: 'if (COMMAND.test(rest)) return { kind: "command" };',
    to: "",
  },
  {
    name: "base topic prefix matched loosely",
    file: "src/topics.ts",
    from: "const prefix = `${baseTopic}/`;",
    to: "const prefix = baseTopic;",
  },
  {
    name: "broker password no longer redacted",
    file: "src/redact.ts",
    from: 'if (parsed.password) parsed.password = "***";',
    to: "",
  },
  {
    name: "schemeless URL echoed verbatim",
    file: "src/redact.ts",
    from: 'if (!BROKER_SCHEME.test(url)) return "<malformed broker URL>";',
    to: "",
  },
  {
    name: "query-string token survives redaction",
    file: "src/redact.ts",
    from: 'parsed.search = "";',
    to: "",
  },
  {
    name: "userinfo scrubbing removed",
    file: "src/redact.ts",
    from: 'text.replace(USERINFO, "$1***@").replace(BROKER_QUERY',
    to: "text.replace(BROKER_QUERY",
  },
  {
    name: "bare password no longer scrubbed",
    file: "src/redact.ts",
    from: 'if (password && password.length >= 6) out = out.split(password).join("***");',
    to: "",
  },
  {
    name: "status reports the raw broker URL",
    file: "src/client.ts",
    from: "broker_url: this.safeUrl,",
    to: "broker_url: this.config.mqttUrl,",
  },
  {
    name: "response correlation ignores the sub-topic",
    file: "src/client.ts",
    from: "this.waiters.get(waiterKey(subTopic, response.transaction))?.(response);",
    to: 'this.waiters.get(waiterKey("", response.transaction))?.(response);',
  },
  {
    name: "malformed response still invokes the waiter",
    file: "src/client.ts",
    from: 'if (!parsed || typeof parsed !== "object") return;\n    const response = parsed as BridgeResponse;',
    to: "const response = (parsed ?? {}) as BridgeResponse;",
  },
  {
    name: "own request echo cached again",
    file: "src/client.ts",
    from: 'if (route.name.startsWith("request/")) return;',
    to: "",
  },
  {
    name: "relayed bridge logs no longer scrubbed",
    file: "src/client.ts",
    from: "message: scrubSecrets(String(entry.message ?? raw), this.config),",
    to: "message: String(entry.message ?? raw),",
  },
  {
    name: "log buffer unbounded",
    file: "src/client.ts",
    from: "if (buffer.length > max) buffer.splice(0, buffer.length - max);",
    to: "",
  },
  {
    name: "write tiers collapse",
    file: "src/tools.ts",
    from: "const TIER_RANK: Record<Tier, number> = { read: 0, safe: 1, full: 2 };",
    to: "const TIER_RANK: Record<Tier, number> = { read: 0, safe: 1, full: 1 };",
  },
  {
    name: "bind clear no longer confirmed",
    file: "src/tools.ts",
    from: "requireConfirm(args, `Clearing every binding from '${String(args.from)}'`);",
    to: "",
  },
  {
    name: "group removal no longer confirmed",
    file: "src/tools.ts",
    from: "requireConfirm(args, `Removing group '${group}'`);",
    to: "",
  },
  {
    name: "confirmation check inverted",
    file: "src/tools.ts",
    from: "if (args.confirm !== true) {",
    to: "if (args.confirm === true && false) {",
  },
  {
    name: "empty device identifier matches anything",
    file: "src/tools.ts",
    from: 'if (!needle) throw new Error("A device friendly_name or ieee_address is required.");',
    to: "",
  },
  {
    name: "connection status blocked when unconfigured",
    file: "src/tools.ts",
    from: "runsUnconfigured: true,",
    to: "",
  },
  {
    name: "broker handshake ignored",
    file: "src/tools.ts",
    from: "brokerReachable = ctx.client.status().broker_handshake || e instanceof NoBridgeDataError || loginRefused;",
    to: "brokerReachable = e instanceof NoBridgeDataError || loginRefused;",
  },
  {
    name: "refused login reported as an unreachable broker again",
    file: "src/tools.ts",
    from: "brokerReachable = ctx.client.status().broker_handshake || e instanceof NoBridgeDataError || loginRefused;",
    to: "brokerReachable = ctx.client.status().broker_handshake || e instanceof NoBridgeDataError;",
  },
  {
    name: "refused login not recognized",
    file: "src/tools.ts",
    from: "loginRefused = e instanceof BrokerAuthError;",
    to: "loginRefused = false;",
  },
  {
    name: "refused login falls through to the base-topic hint",
    file: "src/tools.ts",
    from: "      if (loginRefused) {\n        hints.push(",
    to: "      if (false) {\n        hints.push(",
  },
  {
    name: "write mode defaults to full",
    file: "src/config.ts",
    from: '"off", "safe", "full"] as const, "safe")',
    to: '"off", "safe", "full"] as const, "full")',
  },
  {
    name: "logger writes to stdout",
    file: "src/config.ts",
    from: "console.error(`[zigbee2mqtt-mcp] [${at}]`, ...args);",
    to: "console.log(`[zigbee2mqtt-mcp] [${at}]`, ...args);",
  },
  {
    name: "int accepts trailing junk",
    file: "src/config.ts",
    from: "if (!/^-?\\d+$/.test(raw.trim())) {",
    to: "if (false) {",
  },
  {
    name: "negative timeouts accepted",
    file: "src/config.ts",
    from: "if (parsed < 0) {",
    to: "if (false) {",
  },
  {
    name: "binds/clear reverts to the id key",
    file: "src/tools.ts",
    from: 'const clear: Record<string, unknown> = { target: String(args.from) };',
    to: "const clear: Record<string, unknown> = { id: String(args.from) };",
  },
  {
    name: "rename sends from and to swapped",
    file: "src/tools.ts",
    from: "        from: target.friendly_name,",
    to: "        from: String(args.new_name),",
  },
  {
    name: "touchlink accepts a half-specified target",
    file: "src/tools.ts",
    from: "if (hasAddress !== hasChannel) {",
    to: "if (false) {",
  },
  {
    name: "touchlink resets the nearest device unasked",
    file: "src/tools.ts",
    from: '} else if (action !== "scan" && args.nearest !== true) {',
    to: "} else if (false) {",
  },
  {
    name: "bind endpoints dropped",
    file: "src/tools.ts",
    from: "if (args.from_endpoint !== undefined) payload.from_endpoint = args.from_endpoint;",
    to: "",
  },
  {
    name: "group member endpoint dropped",
    file: "src/tools.ts",
    from: "            ...(args.endpoint !== undefined ? { endpoint: args.endpoint } : {}),\n          });\n        case \"remove_member\":",
    to: "          });\n        case \"remove_member\":",
  },
  {
    name: "numeric arguments unvalidated again",
    file: "src/tools.ts",
    from: "  if (!Number.isFinite(value)) {",
    to: "  if (false) {",
  },
  {
    name: "permit_join_end scaled by 1000 again",
    file: "src/tools.ts",
    from: "? new Date(Number(info.permit_join_end)).toISOString()",
    to: "? new Date(Number(info.permit_join_end) * 1000).toISOString()",
  },
  {
    name: "outbound errors no longer scrubbed",
    file: "src/render.ts",
    from: "return `${toolName} failed: ${scrubSecrets((error as Error).message, config)}`;",
    to: "return `${toolName} failed: ${(error as Error).message}`;",
  },
  {
    name: "oversized results no longer truncated",
    file: "src/render.ts",
    from: "if (text.length <= MAX_RESULT_BYTES) return text;",
    to: "return text;",
  },
  {
    name: "capped network map hides the real size",
    file: "src/networkmap.ts",
    from: "    total_nodes: allNodes.length,",
    to: "    total_nodes: nodes.length,",
  },
  {
    name: "network map picks the worst parent",
    file: "src/networkmap.ts",
    from: "[...edges].sort((a, b) => (b.lqi ?? 0) - (a.lqi ?? 0))[0];",
    to: "[...edges].sort((a, b) => (a.lqi ?? 0) - (b.lqi ?? 0))[0];",
  },
  {
    name: "network map reads links in the wrong direction",
    file: "src/networkmap.ts",
    from: "const other = (e: Edge) => (e.source === address ? e.target : e.source);",
    to: "const other = (e: Edge) => (e.source === address ? e.source : e.target);",
  },
  {
    name: "network map takes an end device's strongest neighbor for its parent",
    file: "src/networkmap.ts",
    from: "const link = relays ? strongest(relayLinks) : strongest(asChild);",
    to: "const link = relays ? strongest(relayLinks) : strongest(touching);",
  },
  {
    name: "network map takes an end device's depth from a stale child entry",
    file: "src/networkmap.ts",
    from: "const depthRows = relays ? touching : link ? [link] : [];",
    to: "const depthRows = touching;",
  },
  {
    name: "network map reports depth 15 as a depth",
    file: "src/networkmap.ts",
    from: "e.depth !== undefined && e.depth < UNKNOWN_DEPTH",
    to: "e.depth !== undefined",
  },
  {
    name: "network map counts other routers' routes as the node's own",
    file: "src/networkmap.ts",
    from: "route_count: touching.filter((e) => e.target === address).reduce(",
    to: "route_count: touching.reduce(",
  },
  {
    name: "network map lists routers that answered as failed",
    file: "src/networkmap.ts",
    from: ".filter((n) => Array.isArray(n.failed) && n.failed.length > 0)",
    to: ".filter((n) => Array.isArray(n.failed))",
  },
  {
    name: "network map lists known devices as unknown neighbors",
    file: "src/networkmap.ts",
    from: "if (!address || known.has(address)) continue;",
    to: "if (!address) continue;",
  },
  {
    name: "network map starts a scan while one is running",
    file: "src/networkmap.ts",
    from: "    if (this.running) return;\n",
    to: "",
  },
  {
    name: "network map rescans a map that is exactly an hour old",
    file: "src/networkmap.ts",
    from: "now - map.scannedAt <= STALE_AFTER_MS",
    to: "now - map.scannedAt < STALE_AFTER_MS",
  },
  {
    name: "network map ignores refresh",
    file: "src/networkmap.ts",
    from: "    if (!refresh) {",
    to: "    if (true) {",
  },
  {
    name: "network map takes a map without routes for one with routes",
    file: "src/networkmap.ts",
    from: "return routes ? this.withRoutes : this.newest();",
    to: "return this.newest();",
  },
  {
    name: "network map never waits for the running scan",
    file: "src/networkmap.ts",
    from: "calledAt + request.waitMs - this.now()",
    to: "0",
  },
  {
    name: "network map waits for the whole scan",
    file: "src/networkmap.ts",
    from: "await Promise.race([promise, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);",
    to: "await Promise.race([promise, new Promise<void>((resolve) => (timer = setTimeout(resolve, 60 * ms)))]);",
  },
  {
    name: "network map answers a failed scan with nothing instead of the failure",
    file: "src/networkmap.ts",
    from: "if (!map && waitedOn?.error) throw waitedOn.error.value;",
    to: "",
  },
  {
    name: "network map forgets a failed scan",
    file: "src/networkmap.ts",
    from: "        this.failure = { error, at };",
    to: "",
  },
  {
    name: "network map keeps a reported failure after a newer map",
    file: "src/networkmap.ts",
    from: "if (this.failure?.reported) this.failure = undefined;",
    to: "if (false) this.failure = undefined;",
  },
  {
    name: "network map drops a failure no call has reported",
    file: "src/networkmap.ts",
    from: "else if (this.failure) this.failure.superseded = true;",
    to: "else this.failure = undefined;",
  },
  {
    name: "network map reports a superseded failure forever",
    file: "src/networkmap.ts",
    from: "      if (failure.superseded) this.failure = undefined;\n",
    to: "",
  },
  {
    name: "network map starts a scan while a timed-out one may still run",
    file: "src/networkmap.ts",
    from: "    if (this.stuck && now < this.stuck.until) return;\n",
    to: "",
  },
  {
    name: "network map waits ten minutes for a timed-out scan however large the mesh",
    file: "src/networkmap.ts",
    from: "Math.max(at + MIN_STUCK_MS, scan.startedAt + Math.min(worstMs, MAX_SCAN_MS))",
    to: "at + MIN_STUCK_MS",
  },
  {
    name: "network map waits less than ten minutes for a timed-out scan",
    file: "src/networkmap.ts",
    from: "Math.max(at + MIN_STUCK_MS, scan.startedAt",
    to: "Math.max(at, scan.startedAt",
  },
  {
    name: "network map waits more than an hour for a timed-out scan",
    file: "src/networkmap.ts",
    from: "Math.min(worstMs, MAX_SCAN_MS)",
    to: "worstMs",
  },
  {
    name: "network map counts a timed-out scan's worst case from the timeout",
    file: "src/networkmap.ts",
    from: "scan.startedAt + Math.min(worstMs, MAX_SCAN_MS)",
    to: "at + Math.min(worstMs, MAX_SCAN_MS)",
  },
  {
    name: "network map counts end devices as queried",
    file: "src/networkmap.ts",
    from: '(d) => d.type !== "EndDevice" && ',
    to: "(d) => ",
  },
  {
    name: "network map counts Green Power devices as queried",
    file: "src/networkmap.ts",
    from: ' && d.type !== "GreenPower"',
    to: "",
  },
  {
    name: "network map keeps waiting for a timed-out scan that answered",
    file: "src/networkmap.ts",
    from: "      this.stuck = undefined;\n",
    to: "",
  },
  {
    name: "network map takes any answer for the timed-out scan's",
    file: "src/networkmap.ts",
    from: "if (this.stuck && response.transaction === this.stuck.transaction) {",
    to: "if (this.stuck) {",
  },
  {
    name: "network map ignores a late error answer",
    file: "src/networkmap.ts",
    from: "        this.failure = { error: new Error(response.error",
    to: "        void { error: new Error(response.error",
  },
  {
    name: "network map accepts an answer without a map",
    file: "src/networkmap.ts",
    from: "        if (!Array.isArray(data?.value?.nodes)) {",
    to: "        if (false) {",
  },
  {
    name: "network map adopts a map that is not raw",
    file: "src/networkmap.ts",
    from: '!Array.isArray(data?.value?.nodes)) return;',
    to: "!data?.value) return;",
  },
  {
    name: "network map estimate counts disabled routers",
    file: "src/networkmap.ts",
    from: " && d.disabled !== true,",
    to: ",",
  },
  {
    name: "network map estimate ignores the last scan's duration",
    file: "src/networkmap.ts",
    from: "    if (known !== undefined) return known;\n",
    to: "",
  },
  {
    name: "network map asks to call again at once",
    file: "src/networkmap.ts",
    from: ": Math.max(MIN_ASK_AGAIN_MS, expectedMs - elapsedMs);",
    to: ": Math.max(0, expectedMs - elapsedMs);",
  },
  {
    name: "network map estimate doubles routes for nodes that answer",
    file: "src/networkmap.ts",
    from: "return queried * MS_PER_NODE + ",
    to: "return queried * MS_PER_NODE * (routes ? 2 : 1) + ",
  },
  {
    name: "network map estimate ignores nodes that did not answer",
    file: "src/networkmap.ts",
    from: "+ Math.min(failedRequests, requests) * UNANSWERED_REQUEST_MS",
    to: "+ 0 * UNANSWERED_REQUEST_MS",
  },
  {
    name: "network map estimate charges one request per silent node with routes",
    file: "src/networkmap.ts",
    from: 'if (failed.includes("lqi")) return sum + (routes ? 2 : 1);',
    to: 'if (failed.includes("lqi")) return sum + 1;',
  },
  {
    name: "network map estimate counts more failed requests than it makes",
    file: "src/networkmap.ts",
    from: "Math.min(failedRequests, requests)",
    to: "failedRequests",
  },
  {
    name: "network map estimate ignores routing-table failures",
    file: "src/networkmap.ts",
    from: 'return sum + (routes && failed.includes("routingTable") ? 1 : 0);',
    to: "return sum;",
  },
  {
    name: "network map estimate charges routing-table failures without routes",
    file: "src/networkmap.ts",
    from: 'routes && failed.includes("routingTable")',
    to: 'failed.includes("routingTable")',
  },
  {
    name: "network map default timeout ignores the mesh",
    file: "src/networkmap.ts",
    from: "timeoutMs ?? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, worstMs));",
    to: "timeoutMs ?? MIN_TIMEOUT_MS;",
  },
  {
    name: "network map default timeout drops below ten minutes",
    file: "src/networkmap.ts",
    from: "Math.max(MIN_TIMEOUT_MS, worstMs)",
    to: "worstMs",
  },
  {
    name: "network map default timeout passes thirty minutes",
    file: "src/networkmap.ts",
    from: "Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS,",
    to: "Math.min(Infinity, Math.max(MIN_TIMEOUT_MS,",
  },
  {
    name: "network map ignores timeout_ms",
    file: "src/networkmap.ts",
    from: "const timeout = timeoutMs ?? Math.min(",
    to: "const timeout = Math.min(",
  },
  {
    name: "network map does not say when it stops waiting",
    file: "src/networkmap.ts",
    from: "        scan.timesOutAt = this.now() + timeout;\n",
    to: "",
  },
  {
    name: "network map treats an empty timeout_ms as a number",
    file: "src/tools.ts",
    from: 'args.timeout_ms === undefined || args.timeout_ms === ""',
    to: "args.timeout_ms === undefined",
  },
  {
    name: "network map lets a router take an end device for its parent",
    file: "src/networkmap.ts",
    from: "relays ? strongest(relayLinks)",
    to: "relays ? strongest(touching)",
  },
  {
    name: "network map does not count the coordinator as a router's parent",
    file: "src/networkmap.ts",
    from: '=> type === "Router" || type === "Coordinator";',
    to: '=> type === "Router";',
  },
  {
    name: "network map calls every device without links an orphan",
    file: "src/networkmap.ts",
    from: "orphans: keep(linkless.filter((n) => !unconfirmed(n))),",
    to: "orphans: keep(linkless),",
  },
  {
    name: "network map drops unconfirmed orphans",
    file: "src/networkmap.ts",
    from: "unconfirmed_orphans: keep(linkless.filter(unconfirmed)),",
    to: "unconfirmed_orphans: [],",
  },
  {
    name: "network map takes a missing routing table for missing neighbors",
    file: "src/networkmap.ts",
    from: 'n.failed.includes("lqi")).map((n) => n.ieeeAddr);',
    to: "n.failed.length > 0).map((n) => n.ieeeAddr);",
  },
  {
    name: "network map doubts a lone router that did not answer",
    file: "src/networkmap.ts",
    from: "unlisted.some((address) => address !== n.ieee_address)",
    to: "unlisted.length > 0",
  },
  {
    name: "network map does not say why devices are unconfirmed orphans",
    file: "src/networkmap.ts",
    from: "if (summary.unconfirmed_orphans.length > 0) {",
    to: "if (summary.unconfirmed_orphans.length > 1) {",
  },
  {
    name: "network map device filter keeps every node",
    file: "src/networkmap.ts",
    from: "near ? list.filter((n) => near.has(n.ieee_address)) : list",
    to: "list",
  },
  {
    name: "network map device filter reads parent and child the same both ways",
    file: "src/networkmap.ts",
    from: "(listedHere ? LISTED_NEIGHBOR_IS : LISTING_NEIGHBOR_IS)",
    to: "LISTED_NEIGHBOR_IS",
  },
  {
    name: "network map device filter takes the device for its neighbor",
    file: "src/networkmap.ts",
    from: "(listedHere ? e.source : e.target)",
    to: "(listedHere ? e.target : e.source)",
  },
  {
    name: "network map device filter credits the device with every row",
    file: "src/networkmap.ts",
    from: "listed_by: name(e.target),",
    to: "listed_by: name(device),",
  },
  {
    name: "network map device filter counts the whole map for its cap",
    file: "src/networkmap.ts",
    from: "of ${listed.length} nodes",
    to: "of ${allNodes.length} nodes",
  },
  {
    name: "network map raw filter returns the whole map",
    file: "src/networkmap.ts",
    from: "const value = device === undefined ? map.value : filterRawMap(map.value, device);",
    to: "const value = map.value;",
  },
  {
    name: "network map raw filter keeps every node",
    file: "src/networkmap.ts",
    from: ".filter((n) => near.has(n.ieeeAddr))",
    to: ".filter(() => true)",
  },
  {
    name: "network map fails a device lookup that a running scan may answer",
    file: "src/networkmap.ts",
    from: "      if (!running || !(error instanceof NotInMapError)) throw error;\n",
    to: "      throw error;\n",
  },
  {
    name: "network map waits for a running scan to fix a name it cannot",
    file: "src/networkmap.ts",
    from: "if (!running || !(error instanceof NotInMapError)) throw error;",
    to: "if (!running) throw error;",
  },
  {
    name: "network map device filter drops routers that did not answer",
    file: "src/networkmap.ts",
    from: "failed: n.failed! })),",
    to: "failed: n.failed! })).filter((n) => !near || near.has(n.ieee_address)),",
  },
  {
    name: "network map ignores the device filter",
    file: "src/tools.ts",
    from: "device: args.device ? String(args.device) : undefined,",
    to: "device: undefined,",
  },
  {
    name: "network map device lookup ignores part of a name",
    file: "src/networkmap.ts",
    from: "if (partial.length === 1) return partial[0]!.ieeeAddr;",
    to: "",
  },
  {
    name: "network map device lookup ignores addresses only routers report",
    file: "src/networkmap.ts",
    from: "for (const end of [e.source, e.target]) if (end?.toLowerCase() === needle) return end;",
    to: "",
  },
  {
    name: "network map device lookup is case-sensitive",
    file: "src/networkmap.ts",
    from: "const needle = id.trim().toLowerCase();\n  if (!needle) throw new Error(\"device must be",
    to: "const needle = id.trim();\n  if (!needle) throw new Error(\"device must be",
  },
  {
    name: "network map never says a scan is overdue",
    file: "src/networkmap.ts",
    from: "...(overdueMs > 0 ? { overdue_seconds: Math.ceil(overdueMs / 1000) } : {}),",
    to: "",
  },
  {
    name: "network map calls a scan overdue at its estimate",
    file: "src/networkmap.ts",
    from: "...(overdueMs > 0 ? { overdue_seconds",
    to: "...(overdueMs >= 0 ? { overdue_seconds",
  },
  {
    name: "network map polls an overdue scan more than once a minute",
    file: "src/networkmap.ts",
    from: "Math.min(MAX_ASK_AGAIN_MS, Math.max(MIN_ASK_AGAIN_MS, elapsedMs / 4))",
    to: "Math.max(MIN_ASK_AGAIN_MS, elapsedMs / 4)",
  },
  {
    name: "network map polls an overdue scan every ten seconds",
    file: "src/networkmap.ts",
    from: "Math.max(MIN_ASK_AGAIN_MS, elapsedMs / 4)",
    to: "MIN_ASK_AGAIN_MS",
  },
  {
    name: "network map polls an overdue scan more than every ten seconds",
    file: "src/networkmap.ts",
    from: "Math.max(MIN_ASK_AGAIN_MS, elapsedMs / 4)",
    to: "elapsedMs / 4",
  },
  {
    name: "network map hides when it stops waiting for a scan",
    file: "src/networkmap.ts",
    from: "...(running.timesOutAt !== undefined ? { times_out_at: iso(running.timesOutAt) } : {}),",
    to: "",
  },
  {
    name: "network map does not say why a scan is overdue",
    file: "src/networkmap.ts",
    from: "    if (overdueMs > 0) {\n      notes.push(",
    to: "    if (overdueMs > Infinity) {\n      notes.push(",
  },
  {
    name: "server drops a tool's hint on how to narrow its answer",
    file: "src/server.ts",
    from: "render(result, tool.narrowHint)",
    to: "render(result)",
  },
  {
    name: "render drops the hint on how to narrow an answer",
    file: "src/render.ts",
    from: "${text.length}. ${narrow}`",
    to: "${text.length}. ${NARROW}`",
  },
  {
    name: "network map reports a scan failure with credentials",
    file: "src/tools.ts",
    from: "scrub: (message) => scrubSecrets(message, ctx.config),",
    to: "scrub: (message) => message,",
  },
  {
    name: "network map waits 0 seconds by default",
    file: "src/tools.ts",
    from: 'num(args, "wait_seconds", { min: 0, max: 600, fallback: 20 })',
    to: 'num(args, "wait_seconds", { min: 0, max: 600, fallback: 0 })',
  },
  {
    name: "a request's deadline does not bound its wait for the answer",
    file: "src/client.ts",
    from: "const timeout = Math.min(timeoutMs ?? this.config.requestTimeoutMs, (deadline ?? Infinity) - Date.now());",
    to: "const timeout = timeoutMs ?? this.config.requestTimeoutMs;",
  },
  {
    name: "a request with a deadline waits for the connection past it",
    file: "src/client.ts",
    from: "else await beforeDeadline(deadline, () => this.connect(), () => this.notSent(subTopic));",
    to: "else await this.connect();",
  },
  {
    name: "update check waits a minute by default",
    file: "src/tools.ts",
    from: 'num(args, "wait_seconds", { min: 1, max: 600, fallback: 20 })',
    to: 'num(args, "wait_seconds", { min: 1, max: 600, fallback: 60 })',
  },
  {
    name: "update check waits for the device list past its limit",
    file: "src/tools.ts",
    from: "        deadline,\n        () => loadDevices(ctx),",
    to: "        deadline + 60_000,\n        () => loadDevices(ctx),",
  },
  {
    name: "update check waits for a reconnect past its cutoff",
    file: "src/tools.ts",
    from: "await beforeDeadline(startBy, () => ctx.client.connect(), () => new NotSentError(outOfTime));",
    to: "if (Date.now() >= startBy) throw new NotSentError(outOfTime);\n          await ctx.client.connect();",
  },
  {
    name: "update check starts a device with seconds to spare",
    file: "src/tools.ts",
    from: "const startBy = deadline - Math.min(timeout, waitMs / 2);",
    to: "const startBy = deadline;",
  },
  {
    name: "update check asks a device it cut off again",
    file: "src/tools.ts",
    from: "if (error instanceof NotSentError) {\n            stopped = outOfTime;",
    to: "if (error instanceof NotSentError || error instanceof RequestTimeoutError) {\n            stopped = outOfTime;",
  },
  {
    name: "update check pages from the devices it selected, not those it asked",
    file: "src/tools.ts",
    from: "const next = offset + checked;",
    to: "const next = offset + targets.length;",
  },
  {
    name: "update check reports a cut-off device as a plain timeout",
    file: "src/tools.ts",
    from: "capped && error instanceof RequestTimeoutError",
    to: "false && error instanceof RequestTimeoutError",
  },
  {
    name: "response listeners miss responses a request waits for",
    file: "src/client.ts",
    from: "for (const listener of this.responseListeners.get(subTopic) ?? []) {",
    to: "for (const listener of this.waiters.has(waiterKey(subTopic, response.transaction)) ? [] : this.responseListeners.get(subTopic) ?? []) {",
  },
  {
    name: "a throwing response listener escapes the message handler",
    file: "src/client.ts",
    from: "      try {\n        listener(response);\n      } catch (error) {",
    to: "      listener(response);\n      try {\n      } catch (error) {",
  },
  {
    name: "a request timeout is an ordinary error",
    file: "src/client.ts",
    from: "          new RequestTimeoutError(",
    to: "          new (class extends Error {\n            constructor(message: string, readonly transaction: string) {\n              super(message);\n            }\n          })(",
  },
  {
    name: "a request timeout loses its transaction",
    file: "src/client.ts",
    from: "            transaction,\n          ),",
    to: '            "",\n          ),',
  },
  {
    name: "transactions lose their random part, so servers on one broker share them",
    file: "src/client.ts",
    from: 'private readonly transactionPrefix = `mcp-${randomBytes(8).toString("hex")}-`;',
    to: "private readonly transactionPrefix = `mcp-`;",
  },
  {
    name: "client trusts 'connected' while a connect is still in flight",
    file: "src/client.ts",
    from: "if (this.connectPromise) return this.connectPromise;\n    if (this.client?.connected) return;",
    to: "if (this.client?.connected) return;\n    if (this.connectPromise) return this.connectPromise;",
  },
  {
    name: "client ends a half-open connection gracefully at shutdown",
    file: "src/client.ts",
    from: "this.abortConnect?.(new Error(`Disconnected from ${this.safeUrl} while connecting`));",
    to: "",
  },
  {
    name: "client dials again after shutdown",
    file: "src/client.ts",
    from: 'if (this.closed) throw new Error("The MQTT client has been shut down");',
    to: "",
  },
  {
    name: "client passes mqtt.js's URL error on raw",
    file: "src/client.ts",
    from: "reject(new Error(`MQTT connection to ${this.safeUrl} failed: ${scrubSecrets((error as Error).message, config)}`));",
    to: "reject(error as Error);",
  },
  {
    name: "scrub takes an @ in a query for userinfo",
    file: "src/redact.ts",
    from: "[^/?#@\\s]+@/gi",
    to: "[^/@\\s]+@/gi",
  },
  {
    name: "client leaves the socket open when the grace period runs out",
    file: "src/client.ts",
    from: "client.stream?.destroy();",
    to: "",
  },
  {
    name: "scrub keeps the query of a broker URL",
    file: "src/redact.ts",
    from: '.replace(BROKER_QUERY, "$1?***")',
    to: "",
  },
  {
    name: "ha broker check logs reasons unscrubbed",
    file: "src/ha/app.ts",
    from: "reason = scrubSecrets((error as Error).message, config);",
    to: "reason = (error as Error).message;",
  },
  {
    name: "ha broker check sleeps through shutdown",
    file: "src/ha/app.ts",
    from: "await sleep(delayMs, undefined, { signal }).catch(() => undefined);",
    to: "await sleep(delayMs);",
  },
  {
    name: "http accepts any bearer token",
    file: "src/http.ts",
    from: "if (!timingSafeEqual(digest(token), want)) {",
    to: "if (false) {",
  },
  {
    name: "http auth token configured but not enforced",
    file: "src/http.ts",
    from: "if (config.httpAuthToken) {",
    to: 'if (config.httpAuthToken === "") {',
  },
  {
    name: "http loopback bind accepts any Host header",
    file: "src/http.ts",
    from: "createMcpExpressApp({ host: config.httpHost, allowedHosts: config.httpAllowedHosts })",
    to: 'createMcpExpressApp({ host: "0.0.0.0", allowedHosts: config.httpAllowedHosts })',
  },
  {
    name: "http port upper bound dropped",
    file: "src/config.ts",
    from: "if (value > 65_535) {",
    to: "if (false) {",
  },
  {
    name: "http path matched case-insensitively",
    file: "src/http.ts",
    from: "return timingSafeEqual(digest(trimmed), want);",
    to: "return timingSafeEqual(digest(trimmed.toLowerCase()), digest(expected.toLowerCase()));",
  },
  {
    name: "http path gate lets every path through",
    file: "src/http.ts",
    from: "if (isMcpPath(req.path)) return next();",
    to: "if (isMcpPath(req.path) || req.path.length > 0) return next();",
  },
  {
    name: "http path accepts unsafe characters",
    file: "src/config.ts",
    from: "const PATH_SEGMENT = /^[A-Za-z0-9._~-]+$/;",
    to: "const PATH_SEGMENT = /^[^/]+$/;",
  },
  {
    name: "ha app regenerates its secret path on every start",
    file: "src/ha/app.ts",
    from: 'if (stored) return { path: parseHttpPath(SECRET_PATH_FILE, stored), source: "stored" };',
    to: 'if (stored && stored === "") return { path: parseHttpPath(SECRET_PATH_FILE, stored), source: "stored" };',
  },
  {
    name: "ha app leaves the token out of its announcement",
    file: "src/ha/app.ts",
    from: "const message = discoveryMessage(hostname, bound, secret.path, token);",
    to: "const message = discoveryMessage(hostname, bound, secret.path);",
  },
  {
    name: "ha app lets env_vars override an option",
    file: "src/ha/app.ts",
    from: "if (OWNED.has(key)) {",
    to: 'if (OWNED.has(key) && key === "") {',
  },
  {
    name: "ha app gives up on the broker one try early",
    file: "src/ha/app.ts",
    from: "for (let attempt = 1; attempt <= attempts; attempt++) {",
    to: "for (let attempt = 1; attempt < attempts; attempt++) {",
  },
  {
    name: "ha app reports the npm name to Home Assistant",
    file: "src/ha/app.ts",
    from: "const started = await start({ serverName: APP_SERVER_NAME, anyHost: true });",
    to: "const started = await start({ anyHost: true });",
  },
  {
    name: "ha app banner lists the app URL first",
    file: "src/ha/app.ts",
    from: "  if (hostname) lines.push(`App URL",
    to: "  if (hostname) lines.splice(4, 0, `App URL",
  },
  {
    name: "ha supervisor token sent over the socket",
    file: "src/ha/supervisor.ts",
    from: 'headers.Host = "supervisor";',
    to: 'headers.Host = "supervisor";\n        if (target.token) headers.Authorization = `Bearer ${target.token}`;',
  },
  {
    name: "a refused MQTT 5 login (0x87) counted as a transient failure",
    file: "src/client.ts",
    from: "const AUTH_REFUSED = new Set([4, 5, 0x86, 0x87]);",
    to: "const AUTH_REFUSED = new Set([4, 5, 0x86]);",
  },
  {
    name: "a refused login during setup reported as a plain error",
    file: "src/client.ts",
    from: "fail(refused ? new BrokerAuthError(message) : new Error(message));",
    to: "fail(new Error(message));",
  },
  {
    name: "a refused login on a working connection left to retry",
    file: "src/client.ts",
    from: "        if (settled && refused) {",
    to: "        if (settled && refused && false) {",
  },
  {
    name: "the refused client kept instead of dropped",
    file: "src/client.ts",
    from: "    if (this.client !== client) return;\n    this.client = null;",
    to: "    if (this.client !== client) return;",
  },
  {
    name: "a call waiting on the reconnect not told about the refusal",
    file: "src/client.ts",
    from: "        if (this.refusal) throw this.refusal;",
    to: "",
  },
  {
    name: "a call waiting on the reconnect polls a new dial instead of sharing it",
    file: "src/client.ts",
    from: "      if (this.connectPromise) return this.connectPromise;\n      if (this.client?.connected) return;",
    to: "      if (this.client?.connected) return;",
  },
  {
    name: "a refused connection keeps its bridge topics for the next one",
    file: "src/client.ts",
    from: '    this.bridge.delete("devices");\n    this.bridge.delete("info");\n',
    to: "",
  },
  {
    name: "a call waiting between polls told an older refusal instead of the latest failure",
    file: "src/client.ts",
    from: "        this.refusal = error instanceof BrokerAuthError ? error : null;",
    to: "",
  },
  {
    name: "the broker check retries a refused login",
    file: "src/ha/app.ts",
    from: "      if (refused) break;",
    to: "",
  },
  {
    name: "the broker check gives the generic advice for a refused login",
    file: "src/ha/app.ts",
    from: "  const fix = refused",
    to: "  const fix = false",
  },
  {
    name: "the app keeps the SDK's Host handling",
    file: "src/ha/app.ts",
    from: "anyHost: true });",
    to: "});",
  },
  {
    name: "start drops the anyHost option",
    file: "src/start.ts",
    from: "log, { anyHost });",
    to: "log);",
  },
  {
    name: "anyHost overrides an explicit Host list",
    file: "src/http.ts",
    from: "anyHost && !config.httpAllowedHosts && !isLoopback(config.httpHost)",
    to: "anyHost && !isLoopback(config.httpHost)",
  },
  {
    name: "anyHost drops the loopback Host check",
    file: "src/http.ts",
    from: "anyHost && !config.httpAllowedHosts && !isLoopback(config.httpHost)",
    to: "anyHost && !config.httpAllowedHosts",
  },
  {
    name: "the app listens on IPv4 only again",
    file: "src/ha/app.ts",
    from: 'Z2M_HTTP_HOST: "::",',
    to: 'Z2M_HTTP_HOST: "0.0.0.0",',
  },
  {
    name: "a :: bind without IPv6 fails instead of falling back to IPv4",
    file: "src/http.ts",
    from: 'if (host !== "::" || !NO_IPV6.has(error.code ?? "")) throw error;',
    to: "throw error;",
  },
  {
    name: "after falling back to IPv4 the server still reports ::",
    file: "src/http.ts",
    from: '    host = "0.0.0.0";\n    return listen(host);',
    to: '    return listen("0.0.0.0");',
  },
  {
    name: "anyHost skips JSON body parsing",
    file: "src/http.ts",
    from: "express().use(express.json())",
    to: "express()",
  },
  {
    name: "affected_devices counts findings, not devices",
    file: "src/devices.ts",
    from: "affected_devices: new Set(Object.values(nonEmpty).flatMap((list) => list.map((issue) => issue.ieee_address))).size,",
    to: "affected_devices: Object.values(nonEmpty).flatMap((list) => list.map((issue) => issue.ieee_address)).length,",
  },
  {
    name: "coordinator check waits past Home Assistant's limit by default",
    file: "src/tools.ts",
    from: "{ min: 1, max: 60, fallback: 20 }",
    to: "{ min: 1, max: 60, fallback: 30 }",
  },
  {
    name: "coordinator check waits for the connection without a limit",
    file: "src/coordinator.ts",
    from: "return beforeDeadline(deadline, () => this.client.connect(), () => notConnected(limit));",
    to: "return this.client.connect();",
  },
  {
    name: "coordinator check joins a running check without connecting",
    file: "src/coordinator.ts",
    from: "    await this.connect(deadline, limit);\n",
    to: "    if (!run) await this.connect(deadline, limit);\n",
  },
  {
    name: "coordinator check asks the adapter again while one runs",
    file: "src/coordinator.ts",
    from: "run = this.running ?? this.start();",
    to: "run = this.start();",
  },
  {
    name: "coordinator checker made fresh for every call",
    file: "src/coordinator.ts",
    from: "let checker = checkers.get(client);",
    to: "let checker: CoordinatorChecker | undefined;",
  },
  {
    name: "kept coordinator answer returned more than once",
    file: "src/coordinator.ts",
    from: "    this.kept = undefined;\n",
    to: "",
  },
  {
    name: "kept coordinator answer used at five minutes old",
    file: "src/coordinator.ts",
    from: "now - kept.at >= KEEP_MS",
    to: "now - kept.at > KEEP_MS",
  },
  {
    name: "kept coordinator error dropped",
    file: "src/coordinator.ts",
    from: "if (!kept.outcome.ok) throw failure(kept.outcome.error, age);",
    to: "if (!kept.outcome.ok) return undefined;",
  },
  {
    name: "coordinator outcome kept though a call returned it",
    file: "src/coordinator.ts",
    from: "    if (outcome && this.kept?.outcome === outcome) this.kept = undefined;\n",
    to: "",
  },
  {
    name: "coordinator check ignores an answer that came in while it connected",
    file: "src/coordinator.ts",
    from: "      if (late) return late;\n",
    to: "",
  },
  {
    name: "coordinator check takes the running check only after connecting",
    file: "src/coordinator.ts",
    from: "    let run = this.running;\n",
    to: "    let run: Running | undefined;\n",
  },
  {
    name: "late answer of a timed-out coordinator check dropped",
    file: "src/coordinator.ts",
    from: "if (!settled.ok && settled.error instanceof RequestTimeoutError) this.listenLate(settled.error.transaction);",
    to: "",
  },
  {
    name: "newer coordinator check keeps listening for an older answer",
    file: "src/coordinator.ts",
    from: "    this.stopListening?.();\n",
    to: "",
  },
  {
    name: "coordinator check gives up after a minute again",
    file: "src/coordinator.ts",
    from: "export const CHECK_TIMEOUT_MS = 3 * 60_000;",
    to: "export const CHECK_TIMEOUT_MS = 60_000;",
  },
  {
    name: "coordinator check reports running as it gives up",
    file: "src/coordinator.ts",
    from: "Date.now() - run.startedAt >= CHECK_TIMEOUT_MS",
    to: "Date.now() - run.startedAt > CHECK_TIMEOUT_MS",
  },
  {
    name: "coordinator check timeout passed through unexplained",
    file: "src/coordinator.ts",
    from: "    error instanceof RequestTimeoutError\n",
    to: "    error instanceof RangeError\n",
  },
  {
    name: "registry check reads a missing version as published",
    file: "scripts/registry-has-version.sh",
    from: "  200)\n",
    to: "  200|404)\n",
  },
  {
    name: "registry check reads a registry error as a missing version",
    file: "scripts/registry-has-version.sh",
    from: "  404)\n",
    to: "  *)\n",
  },
  {
    name: "release step creates a release it cannot see",
    file: "scripts/github-release.sh",
    from: "if ! grep -qi 'release not found' <<<\"$out\"; then",
    to: "if false; then",
  },
  {
    name: "release step creates a release that already exists",
    file: "scripts/github-release.sh",
    from: "  exit 0\nfi",
    to: "  :\nfi",
  },  {
    name: "npm wait takes any answer for the version",
    file: "scripts/wait-for-npm.sh",
    from: 'if [ "$code" = 200 ]; then',
    to: 'if [ -n "$code" ]; then',
  },
  {
    name: "npm wait gives up after the first check",
    file: "scripts/wait-for-npm.sh",
    from: 'if [ "$waited" -ge "$deadline" ]; then break; fi',
    to: "break",
  },
];

const filter = process.argv[2];
const selected = filter ? MUTANTS.filter((m) => m.name.includes(filter)) : MUTANTS;
if (selected.length === 0) {
  console.error(`No mutant matches ${JSON.stringify(filter)}.`);
  process.exit(2);
}

// An inherited Z2M_* variable would change what the config tests observe.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("Z2M_")));

/** Set while a file is mutated, so an interrupt cannot leave the tree broken. */
let pending = null;
const restore = () => {
  if (pending) {
    writeFileSync(pending.path, pending.original);
    pending = null;
  }
};
/** The suite being run, in a process group of its own. */
let suite = null;
const stopSuite = () => {
  if (!suite) return;
  try {
    process.kill(-suite.pid, "SIGKILL");
  } catch {
    // The group has exited already.
  }
};
process.on("exit", () => {
  stopSuite();
  restore();
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    stopSuite();
    restore();
    process.exit(130);
  });
}

/** Runs the unit suite; a timeout ends every process it started. */
function runSuite() {
  return new Promise((resolve) => {
    const child = spawn("npm", ["test", "--", `--test-timeout=${TEST_TIMEOUT_MS}`], {
      cwd: ROOT,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    suite = child;
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.resume();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stopSuite();
    }, SUITE_TIMEOUT_MS);
    child.on("close", (code) => {
      clearTimeout(timer);
      suite = null;
      resolve({ passed: code === 0 && !timedOut, timedOut, out });
    });
  });
}

const killed = [];
const survived = [];

for (const mutant of selected) {
  const path = join(ROOT, mutant.file);
  const original = readFileSync(path, "utf8");
  const occurrences = original.split(mutant.from).length - 1;

  if (occurrences !== 1) {
    // The code moved on without the mutant being updated, so it proves nothing.
    console.log(`STALE     ${mutant.name} (anchor appears ${occurrences}x in ${mutant.file})`);
    survived.push(`${mutant.name} — stale anchor`);
    continue;
  }

  pending = { path, original };
  writeFileSync(path, original.replace(mutant.from, mutant.to));

  let detail = "";
  let detected = false;
  try {
    const { passed, timedOut, out } = await runSuite();
    if (!passed) {
      detected = true;
      const counts = out
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith("\u2139 fail") || (line.startsWith("\u2139 cancelled") && !line.endsWith(" 0")));
      if (timedOut) detail = `suite stopped after ${SUITE_TIMEOUT_MS / 60_000} minutes`;
      else detail = counts.length > 0 ? counts.join(", ") : "did not compile";
    }
  } finally {
    restore();
  }

  if (detected) {
    console.log(`killed    ${mutant.name}  (${detail})`);
    killed.push(mutant.name);
  } else {
    console.log(`SURVIVED  ${mutant.name}`);
    survived.push(mutant.name);
  }
}

console.log(`\nkilled ${killed.length}/${selected.length}`);
if (survived.length > 0) {
  console.log("\nsurviving mutants — this behavior is not covered by a test:");
  for (const name of survived) console.log(`  - ${name}`);
  process.exit(1);
}
console.log("every mutant was detected");
