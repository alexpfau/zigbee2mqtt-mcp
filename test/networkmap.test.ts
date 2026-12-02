import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RequestTimeoutError, type BridgeResponse, type Z2MClient } from "../src/client.js";
import type { RawDevice } from "../src/devices.js";
import {
  NetworkMapScanner,
  STALE_AFTER_MS,
  networkMapScanner,
  presentNetworkMap,
  summarizeNetworkMap,
  type RawNetworkMap,
  type ScanRequest,
} from "../src/networkmap.js";
import { selectTools } from "../src/tools.js";
import { config } from "./helpers.js";

interface Pending {
  transaction: string;
  subTopic: string;
  payload: Record<string, unknown>;
  timeoutMs?: number;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

/** An MQTT client whose requests stay open until the test answers them. */
class FakeClient {
  devices: RawDevice[] = [
    { ieee_address: "0xc", type: "Coordinator", friendly_name: "Coordinator" },
    { ieee_address: "0x1", type: "Router", friendly_name: "R1" },
    { ieee_address: "0x2", type: "Router", friendly_name: "R2" },
    { ieee_address: "0x3", type: "Router", friendly_name: "R3", disabled: true },
    { ieee_address: "0xe", type: "EndDevice", friendly_name: "E1" },
  ];
  connectError?: Error;
  readonly requests: Pending[] = [];
  readonly listeners: ((response: BridgeResponse) => void)[] = [];

  async snapshot() {
    if (this.connectError) throw this.connectError;
    return { devices: this.devices };
  }

  request(subTopic: string, payload: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    const transaction = `mcp-${this.requests.length + 1}`;
    return new Promise((resolve, reject) =>
      this.requests.push({ transaction, subTopic, payload, timeoutMs, resolve, reject }),
    );
  }

  /** Answers a request the way the real client does: listeners first, then the waiting request. */
  respond(pending: Pending, data: unknown) {
    this.broadcast({ status: "ok", data, transaction: pending.transaction });
    pending.resolve(data);
  }

  onResponse(subTopic: string, listener: (response: BridgeResponse) => void) {
    assert.equal(subTopic, "networkmap");
    this.listeners.push(listener);
    return () => undefined;
  }

  /** A networkmap response as it arrives on the broker. */
  broadcast(response: BridgeResponse) {
    for (const listener of this.listeners) listener(response);
  }

  get client(): Z2MClient {
    return this as unknown as Z2MClient;
  }
}

const MAP: RawNetworkMap = { nodes: [{ ieeeAddr: "0xc", friendlyName: "Coordinator", type: "Coordinator" }], links: [] };
const OTHER_MAP: RawNetworkMap = { nodes: [{ ieeeAddr: "0x1", friendlyName: "R1", type: "Router" }], links: [] };

/** Lets queued promise callbacks run, such as the scan reaching its request. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

function setup() {
  const fake = new FakeClient();
  const clock = { t: 1_000_000 };
  const scanner = new NetworkMapScanner(fake.client, { now: () => clock.t });
  const get = (overrides: Partial<ScanRequest> = {}) =>
    scanner.get({ routes: false, refresh: false, waitMs: 0, timeoutMs: 600_000, ...overrides });
  /** Answers the latest request, once the scan has reached it. */
  const answer = async (value: RawNetworkMap = MAP, routes = false) => {
    await settle();
    fake.respond(fake.requests.at(-1)!, { type: "raw", routes, value });
    await settle();
  };
  const fail = async (error: unknown) => {
    await settle();
    fake.requests.at(-1)!.reject(error);
    await settle();
  };
  /** The latest request times out in this server; Zigbee2MQTT may still be scanning. */
  const timeOut = async () => {
    await settle();
    const pending = fake.requests.at(-1)!;
    pending.reject(new RequestTimeoutError("Timed out", pending.transaction));
    await settle();
  };
  return { fake, clock, scanner, get, answer, fail, timeOut };
}

describe("network map scanner", () => {
  it("starts one raw scan, and calls made while it runs share it", async () => {
    const { fake, get } = setup();
    const states = await Promise.all([get(), get(), get({ refresh: true })]);
    await settle();
    await get();
    assert.equal(fake.requests.length, 1, "concurrent calls started more than one scan");
    assert.equal(fake.requests[0]!.subTopic, "networkmap");
    assert.deepEqual(fake.requests[0]!.payload, { type: "raw", routes: false });
    assert.equal(fake.requests[0]!.timeoutMs, 600_000);
    for (const state of states) {
      assert.equal(state.map, undefined);
      assert.ok(state.running, "the answer did not say a scan is running");
    }
  });

  it("returns the new map when the scan finishes within the wait", async () => {
    const { get, answer } = setup();
    const pending = get({ waitMs: 5_000 });
    await answer();
    const state = await pending;
    assert.deepEqual(state.map?.value, MAP);
    assert.equal(state.running, undefined);
  });

  it("answers when the wait is over while the scan keeps running, and uses its map later", async () => {
    const { fake, get, answer } = setup();
    const started = Date.now();
    const state = await get({ waitMs: 30 });
    assert.ok(Date.now() - started < 1_000, "the call waited for the whole scan");
    assert.equal(state.map, undefined);
    assert.ok(state.running);
    await answer();
    const later = await get();
    assert.deepEqual(later.map?.value, MAP);
    assert.equal(fake.requests.length, 1, "a finished map was not reused");
  });

  it("reuses a map for an hour, then scans again", async () => {
    const { fake, clock, get, answer } = setup();
    await get();
    await answer();
    clock.t += STALE_AFTER_MS;
    assert.equal((await get()).running, undefined, "a map exactly an hour old was rescanned");
    clock.t += 1;
    const state = await get();
    assert.ok(state.running, "a map older than an hour was not rescanned");
    assert.deepEqual(state.map?.value, MAP, "the old map was not shown while the new scan runs");
    assert.equal(fake.requests.length, 2);
  });

  it("scans again on refresh, but never twice at once", async () => {
    const { fake, get, answer } = setup();
    await get();
    await answer();
    await get({ refresh: true });
    await get({ refresh: true });
    assert.equal(fake.requests.length, 2);
  });

  it("serves a call without routes from a map with routes, but not the other way around", async () => {
    const { fake, clock, get, answer } = setup();
    await get();
    await answer(MAP);
    clock.t += 1_000;
    const withRoutes = await get({ routes: true });
    assert.equal(fake.requests.length, 2, "a map without routes was taken for one with routes");
    assert.deepEqual(fake.requests[1]!.payload, { type: "raw", routes: true });
    assert.equal(withRoutes.map?.routes, false, "the map without routes was not shown in the meantime");
    await answer(OTHER_MAP, true);
    clock.t += 1_000;
    const plain = await get();
    assert.equal(fake.requests.length, 2, "a newer map with routes did not serve a call without");
    assert.deepEqual(plain.map?.value, OTHER_MAP);
  });

  it("fails a call that has nothing to show but the failure it waited for", async () => {
    const { get, fail } = setup();
    const failed = assert.rejects(get({ waitMs: 5_000 }), /Zigbee2MQTT says no/);
    await fail(new Error("Zigbee2MQTT says no"));
    await failed;
  });

  it("fails a call when the broker cannot be reached and there is no map", async () => {
    const { fake, get } = setup();
    fake.connectError = new Error("connect ECONNREFUSED");
    await assert.rejects(get({ waitMs: 5_000 }), /ECONNREFUSED/);
    assert.equal(fake.requests.length, 0);
  });

  it("reports a failure on later calls until a scan succeeds", async () => {
    const { fake, get, answer, fail } = setup();
    await get();
    await fail(new Error("Zigbee2MQTT says no"));
    const next = await get();
    assert.match(String((next.failure?.error as Error)?.message), /says no/, "the failure was lost");
    assert.equal(fake.requests.length, 2, "a failed scan was not retried on the next call");
    await answer();
    assert.equal((await get()).failure, undefined, "a failure outlived a newer map");
  });

  it("shows the cached map with the failure of a newer scan", async () => {
    const { get, answer, fail } = setup();
    await get();
    await answer();
    const pending = get({ refresh: true, waitMs: 5_000 });
    await fail(new Error("Zigbee2MQTT says no"));
    const state = await pending;
    assert.deepEqual(state.map?.value, MAP);
    assert.ok(state.failure);
  });

  it("starts no scan, refresh included, while a timed-out scan may still run, and uses its late map", async () => {
    const { fake, clock, get, timeOut } = setup();
    await get({ timeoutMs: 5_000 });
    await timeOut();
    clock.t += 60_000;
    const stuck = await get({ refresh: true });
    assert.equal(fake.requests.length, 1, "a scan started while the timed-out one may still run");
    assert.ok(stuck.stuckUntil, "the answer did not say why no scan starts");
    fake.broadcast({ status: "ok", data: { type: "raw", routes: false, value: MAP }, transaction: "mcp-1" });
    const late = await get();
    assert.deepEqual(late.map?.value, MAP, "the late answer was not used");
    assert.equal(late.failure, undefined, "the timeout outlived the map that answered it");
    assert.equal(late.stuckUntil, undefined);
    await get({ refresh: true });
    assert.equal(fake.requests.length, 2, "the late answer did not end the wait");
  });

  it("starts a scan again once a timed-out scan answers with an error, and reports that error", async () => {
    const { fake, get, timeOut } = setup();
    await get({ timeoutMs: 5_000 });
    await timeOut();
    fake.broadcast({ status: "error", error: "Failed to execute LQI", data: {}, transaction: "mcp-other" });
    assert.equal((await get()).stuckUntil !== undefined, true, "another client's answer ended the wait");
    fake.broadcast({ status: "error", error: "Failed to execute LQI", data: {}, transaction: "mcp-1" });
    const state = await get();
    assert.equal(fake.requests.length, 2);
    assert.match(String((state.failure?.error as Error)?.message), /Failed to execute LQI/);
  });

  it("gives up on a timed-out scan after timeout_ms, ten minutes at least", async () => {
    for (const [timeoutMs, waitMs] of [
      [5_000, 10 * 60_000],
      [20 * 60_000, 20 * 60_000],
    ] as const) {
      const { fake, clock, get, timeOut } = setup();
      await get({ timeoutMs });
      await timeOut();
      clock.t += waitMs - 1;
      await get();
      assert.equal(fake.requests.length, 1, `a scan started ${waitMs - 1} ms after a ${timeoutMs} ms timeout`);
      clock.t += 1;
      await get();
      assert.equal(fake.requests.length, 2, `no scan started ${waitMs} ms after a ${timeoutMs} ms timeout`);
    }
  });

  it("reports a failure no call has seen, even when the next scan succeeds", async () => {
    const { get, answer, fail } = setup();
    await get();
    await fail(new Error("Zigbee2MQTT says no"));
    const pending = get({ waitMs: 5_000 });
    await answer();
    const state = await pending;
    assert.deepEqual(state.map?.value, MAP);
    assert.match(String((state.failure?.error as Error)?.message), /says no/, "the failure was never reported");
    assert.equal(state.failure?.superseded, true);
    assert.equal((await get()).failure, undefined, "a reported failure stayed after a newer map");
  });

  it("fails a scan that Zigbee2MQTT answers without a map", async () => {
    const { fake, get } = setup();
    const failed = assert.rejects(get({ waitMs: 5_000 }), /without a map/);
    await settle();
    fake.respond(fake.requests[0]!, { type: "raw", routes: false, value: { links: [] } });
    await failed;
  });

  it("stores maps in the order Zigbee2MQTT sent them", async () => {
    const { fake, get } = setup();
    await get();
    await settle();
    // This server's answer, then another client's, in one burst of messages.
    const ours = fake.requests[0]!;
    fake.broadcast({ status: "ok", data: { type: "raw", routes: false, value: MAP }, transaction: ours.transaction });
    fake.broadcast({ status: "ok", data: { type: "raw", routes: false, value: OTHER_MAP }, transaction: "frontend-3" });
    ours.resolve({ type: "raw", routes: false, value: MAP });
    await settle();
    assert.deepEqual((await get()).map?.value, OTHER_MAP, "an older map replaced a newer one");
  });

  it("adopts only successful raw maps that no request claimed", async () => {
    const { fake, clock, get } = setup();
    // A raw map with routes, as Zigbee2MQTT's frontend may request.
    fake.broadcast({ status: "ok", data: { type: "raw", routes: true, value: MAP } });
    clock.t += 1_000;
    fake.broadcast({ status: "error", error: "busy", data: {} });
    fake.broadcast({ status: "ok", data: { type: "graphviz", routes: false, value: "digraph G {}" } });
    fake.broadcast({ status: "ok", data: { type: "raw", routes: false, value: { links: [] } } });
    const state = await get();
    assert.deepEqual(state.map?.value, MAP, "something other than a raw map was adopted");
    assert.equal(state.map?.routes, true);
    await get({ routes: true });
    assert.equal(fake.requests.length, 0, "an adopted map did not count");
  });

  it("estimates from the coordinator and enabled routers, then from the last scan", async () => {
    const { clock, get, answer } = setup();
    const first = await get();
    await settle();
    assert.equal(first.running!.expectedMs, 3 * 1_500, "three nodes answer a scan: the coordinator and two routers");
    clock.t += 20_000;
    await answer();
    await get({ refresh: true });
    await settle();
    assert.equal((await get()).running!.expectedMs, 20_000, "the last scan's duration was not used");
    const withRoutes = new NetworkMapScanner(new FakeClient().client, { now: () => clock.t });
    const state = await withRoutes.get({ routes: true, refresh: false, waitMs: 0, timeoutMs: 1_000 });
    await settle();
    assert.equal(state.running!.expectedMs, 2 * 3 * 1_500, "routes double the estimate");
  });

  it("keeps one scanner per MQTT client", () => {
    const a = new FakeClient().client;
    assert.equal(networkMapScanner(a), networkMapScanner(a));
    assert.notEqual(networkMapScanner(a), networkMapScanner(new FakeClient().client));
  });
});

// Shaped like Zigbee2MQTT's raw map: each link is a row of the `target`
// router's neighbor table and names the neighbor as its `source`. End devices
// are never scanned, so they appear only as sources.
const C = "0x00124b0000000000";
const R1 = "0x0017880100000001";
const R2 = "0x0017880100000002";
const R3 = "0x0017880100000003";
const E1 = "0x00158d0000000001";
const E2 = "0x00158d0000000002";
const E3 = "0x00158d0000000003";
const E4 = "0x00158d0000000004";
const GONE = "0x00158d00000000ff";

const link = (source: string, target: string, relationship: number, lqi: number, depth: number, routes = 0) => ({
  source: { ieeeAddr: source },
  target: { ieeeAddr: target },
  sourceIeeeAddr: source,
  targetIeeeAddr: target,
  relationship,
  lqi,
  linkquality: lqi,
  depth,
  routes: Array.from({ length: routes }, () => ({})),
});

const MESH: RawNetworkMap = {
  nodes: [
    { ieeeAddr: C, friendlyName: "Coordinator", type: "Coordinator", failed: [] },
    { ieeeAddr: R1, friendlyName: "Hall Plug", type: "Router", failed: [] },
    { ieeeAddr: R2, friendlyName: "Kitchen Plug", type: "Router", failed: [] },
    { ieeeAddr: R3, friendlyName: "Garage Plug", type: "Router", failed: ["lqi"] },
    { ieeeAddr: E1, friendlyName: "Hall Sensor", type: "EndDevice" },
    { ieeeAddr: E2, friendlyName: "Kitchen Sensor", type: "EndDevice" },
    { ieeeAddr: E3, friendlyName: "Lost Sensor", type: "EndDevice" },
    { ieeeAddr: E4, friendlyName: "Far Sensor", type: "EndDevice" },
  ],
  links: [
    link(R1, C, 2, 120, 1),
    link(C, R1, 0, 100, 0),
    link(R2, R1, 2, 90, 15, 2),
    link(R1, R2, 2, 200, 15, 1),
    link(R3, R1, 2, 50, 15),
    link(E1, R1, 1, 150, 2),
    // A stale child entry on the coordinator, weaker than the real parent.
    link(E2, C, 1, 10, 1),
    link(E2, R2, 1, 20, 2),
    // Heard by R1, but not its child.
    link(E2, R1, 3, 90, 15),
    // Heard by R1, but no router lists it as a child, as when its parent did not answer.
    link(E4, R1, 3, 80, 15),
    // A child the router still lists after the device was removed.
    link(GONE, R2, 1, 166, 2),
  ],
};

const summarize = (value: RawNetworkMap = MESH, maxNodes = 200) =>
  summarizeNetworkMap(value, { maxNodes, weakLinkThreshold: 30 });
const node = (summary: ReturnType<typeof summarize>, name: string) =>
  summary.nodes.find((n) => n.friendly_name === name)!;

describe("network map summary", () => {
  it("names an end device's parent from the router that lists it as a child", () => {
    const summary = summarize();
    assert.equal(node(summary, "Hall Sensor").parent, "Hall Plug");
    assert.equal(node(summary, "Hall Sensor").linkquality, 150);
    assert.equal(node(summary, "Hall Sensor").depth, 2);
    const kitchen = node(summary, "Kitchen Sensor");
    assert.equal(kitchen.parent, "Kitchen Plug", "a stale child entry or a non-child neighbor was taken for the parent");
    assert.equal(kitchen.linkquality, 20);
    assert.equal(kitchen.depth, 2, "the depth came from the stale child entry");
  });

  it("gives an end device no parent when no router lists it as a child", () => {
    const far = node(summarize(), "Far Sensor");
    assert.equal(far.parent, null, "a neighbor that only heard it was taken for its parent");
    assert.equal(far.linkquality, undefined);
    assert.equal(far.neighbour_count, 1);
  });

  it("lists only devices that no router lists as orphans", () => {
    const summary = summarize();
    assert.deepEqual(
      summary.orphans.map((n) => n.friendly_name),
      ["Lost Sensor"],
    );
  });

  it("names a router's strongest neighbor in either direction, and its own depth", () => {
    const summary = summarize();
    const hall = node(summary, "Hall Plug");
    assert.equal(hall.parent, "Kitchen Plug");
    assert.equal(hall.linkquality, 200);
    assert.equal(hall.depth, 1, "the depth its neighbors report for it");
    assert.equal(hall.neighbour_count, 6);
    assert.equal(node(summary, "Kitchen Plug").depth, undefined, "depth 15 means unknown");
    const coordinator = node(summary, "Coordinator");
    assert.equal(coordinator.parent, null);
    assert.equal(coordinator.depth, 0);
  });

  it("counts the routes in a router's own routing table", () => {
    assert.equal(node(summarize(), "Hall Plug").route_count, 2);
  });

  it("lists weak links, routers that did not answer, and neighbors Zigbee2MQTT does not know", () => {
    const summary = summarize();
    assert.deepEqual(
      summary.weak.map((n) => n.friendly_name),
      ["Kitchen Sensor"],
    );
    assert.deepEqual(summary.scan_failed, [{ friendly_name: "Garage Plug", ieee_address: R3, failed: ["lqi"] }]);
    assert.deepEqual(summary.unknown_neighbors, [{ ieee_address: GONE, seen_by: ["Kitchen Plug"] }]);
    assert.equal(summary.link_count, 11);
  });

  it("reads Zigbee2MQTT 1.x links, which have only the flat address fields", () => {
    const summary = summarize({
      nodes: [
        { ieeeAddr: R1, friendlyName: "Plug", type: "Router" },
        { ieeeAddr: E1, friendlyName: "Sensor", type: "EndDevice" },
      ],
      links: [{ sourceIeeeAddr: E1, targetIeeeAddr: R1, linkquality: 99, relationship: 1, depth: 2 }],
    });
    assert.equal(node(summary, "Sensor").parent, "Plug");
    assert.equal(node(summary, "Sensor").linkquality, 99);
  });

  it("says so when the node list is capped, and still finds orphans beyond the cap", () => {
    const summary = summarize(MESH, 2);
    assert.equal(summary.total_nodes, 8);
    assert.equal(summary.node_count, 2);
    assert.match(summary.truncated!, /2 of 8 nodes/);
    assert.deepEqual(
      summary.orphans.map((n) => n.friendly_name),
      ["Lost Sensor"],
    );
    assert.equal(summarize().truncated, undefined, "nothing was capped, so no notice belongs here");
  });
});

describe("network map answer", () => {
  const options = {
    routes: false,
    raw: false,
    maxNodes: 200,
    weakLinkThreshold: 30,
    scrub: (message: string) => message,
  };

  it("gives the map's age and how long to wait for the running scan", () => {
    const now = 10_000_000;
    const out = presentNetworkMap(
      {
        calledAt: now,
        now,
        map: { value: MESH, routes: false, scannedAt: now - 12 * 60_000 },
        running: { routes: false, startedAt: now - 5_000, expectedMs: 45_000 },
      },
      options,
    ) as any;
    assert.equal(out.age_seconds, 720);
    assert.equal(out.scanned_at, new Date(now - 720_000).toISOString());
    assert.equal(out.includes_routes, false);
    assert.equal(out.scan.expected_seconds, 45);
    assert.equal(out.scan.ask_again_in_seconds, 40);
    assert.match(out.note, /12 minutes ago/);
    assert.match(out.note, /Call again in about 40 seconds/);
    assert.equal(out.total_nodes, 8);
  });

  it("never asks to call again sooner than in ten seconds", () => {
    const now = 10_000_000;
    const out = presentNetworkMap(
      { calledAt: now, now, running: { routes: false, startedAt: now - 60_000, expectedMs: 45_000 } },
      options,
    ) as any;
    assert.equal(out.scan.ask_again_in_seconds, 10);
    assert.equal(out.scanned_at, null);
    assert.equal(out.nodes, undefined);
  });

  it("returns the unsummarized graph under map when raw is set", () => {
    const now = 10_000_000;
    const out = presentNetworkMap(
      { calledAt: now, now, map: { value: MESH, routes: false, scannedAt: now } },
      { ...options, raw: true },
    ) as any;
    assert.deepEqual(out.map, MESH);
    assert.equal(out.nodes, undefined);
  });

  it("says when no scan can start while a timed-out one may still run", () => {
    const now = 10_000_000;
    const out = presentNetworkMap(
      { calledAt: now, now, failure: { error: new Error("Timed out"), at: now - 1_000 }, stuckUntil: now + 60_000 },
      options,
    ) as any;
    assert.equal(out.last_error.message, "Timed out");
    assert.match(out.note, /no new scan starts, refresh included/);
  });
});

describe("z2m_network_map", () => {
  const tool = selectTools("off").find((t) => t.name === "z2m_network_map")!;

  it("answers with the map from a scan that finishes within the default wait", async () => {
    const fake = new FakeClient();
    const pending = tool.handler({}, { client: fake.client, config: config() });
    await settle();
    fake.respond(fake.requests[0]!, { type: "raw", routes: false, value: MESH });
    const out = (await pending) as any;
    assert.equal(fake.requests[0]!.timeoutMs, 600_000);
    assert.equal(out.age_seconds, 0);
    assert.equal(out.orphans.length, 1);
  });

  it("removes credentials from a scan failure it reports", async () => {
    const fake = new FakeClient();
    const ctx = { client: fake.client, config: config({ password: "hunter2" }) };
    const first = tool.handler({}, ctx);
    await settle();
    fake.respond(fake.requests[0]!, { type: "raw", routes: false, value: MESH });
    await first;
    const second = tool.handler({ refresh: true }, ctx);
    await settle();
    fake.requests[1]!.reject(new Error("refused for user:hunter2"));
    const out = (await second) as any;
    assert.ok(out.last_error, "the failure was not reported");
    assert.doesNotMatch(JSON.stringify(out), /hunter2/);
  });

  it("refuses a negative wait", async () => {
    const fake = new FakeClient();
    await assert.rejects(
      tool.handler({ wait_seconds: -1 }, { client: fake.client, config: config() }),
      /wait_seconds must be between 0 and 600/,
    );
  });
});
