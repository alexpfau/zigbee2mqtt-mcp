import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RequestTimeoutError, type BridgeResponse, type Z2MClient } from "../src/client.js";
import type { RawDevice } from "../src/devices.js";
import {
  NetworkMapScanner,
  STALE_AFTER_MS,
  filterRawMap,
  findMapNode,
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

/** A device list with the coordinator and `routers` enabled routers, plus a disabled router and an end device. */
const mesh = (routers: number): RawDevice[] => [
  { ieee_address: "0xc", type: "Coordinator", friendly_name: "Coordinator" },
  ...Array.from({ length: routers }, (_, i) => ({ ieee_address: `0x${i + 1}`, type: "Router", friendly_name: `R${i + 1}` })),
  { ieee_address: "0xd", type: "Router", friendly_name: "Off", disabled: true },
  { ieee_address: "0xe", type: "EndDevice", friendly_name: "E1" },
];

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

  it("gives up on a timed-out scan once no node could still hold it up, an hour at most, ten minutes after the timeout at least", async () => {
    // [routers, routes, timeout_ms, how long after the start the request times out, block from the timeout]
    const cases: [number, boolean, number | undefined, number, number][] = [
      // Three nodes take 108 s at worst, so ten minutes after the timeout, however long timeout_ms was.
      [2, false, 5_000, 5_000, 10 * 60_000],
      [2, false, 20 * 60_000, 20 * 60_000, 10 * 60_000],
      // 41 nodes take 1,476 s at worst without routes, which is also the default timeout.
      [40, false, undefined, 1_476_000, 10 * 60_000],
      [40, false, 5_000, 5_000, 1_476_000 - 5_000],
      // 2,911 s with routes; the default timeout stops at 30 minutes, and the block ends at the worst case.
      [40, true, undefined, 30 * 60_000, 2_911_000 - 30 * 60_000],
      [40, true, 5_000, 5_000, 2_911_000 - 5_000],
      // 101 nodes would take two hours with routes: no scan is waited for longer than an hour.
      [100, true, 5_000, 5_000, 60 * 60_000 - 5_000],
      [100, true, undefined, 30 * 60_000, 30 * 60_000],
    ];
    for (const [routers, routes, timeoutMs, timesOutAfter, blockMs] of cases) {
      const label = `${routers} routers${routes ? " with routes" : ""}, timeout_ms ${timeoutMs ?? "default"}`;
      const { fake, clock, get, timeOut } = setup();
      fake.devices = mesh(routers);
      await get({ routes, timeoutMs });
      await settle();
      assert.equal(fake.requests[0]!.timeoutMs, timeoutMs ?? timesOutAfter, `${label}: wrong timeout`);
      clock.t += timesOutAfter;
      await timeOut();
      clock.t += blockMs - 1;
      await get({ routes });
      assert.equal(fake.requests.length, 1, `${label}: a scan started ${blockMs - 1} ms after the timeout`);
      clock.t += 1;
      await get({ routes });
      assert.equal(fake.requests.length, 2, `${label}: no scan started ${blockMs} ms after the timeout`);
    }
  });

  it("sizes the default timeout to the scan if no router answers, between ten and thirty minutes", async () => {
    // Zigbee2MQTT also queries devices of unknown type, but not Green Power devices.
    const extras: RawDevice[] = [
      { ieee_address: "0xu", type: "Unknown", friendly_name: "Not interviewed" },
      { ieee_address: "0xg", type: "GreenPower", friendly_name: "Switch" },
    ];
    for (const [routers, routes, timeoutMs] of [
      [2, false, 10 * 60_000],
      [2, true, 10 * 60_000],
      [20, true, 22 * 71_000],
      [40, false, 42 * 36_000],
      [40, true, 30 * 60_000],
    ] as const) {
      const { fake, clock, get } = setup();
      fake.devices = [...mesh(routers), ...extras];
      await get({ routes, timeoutMs: undefined });
      await settle();
      assert.equal(fake.requests[0]!.timeoutMs, timeoutMs, `${routers} routers${routes ? " with routes" : ""}`);
      assert.equal((await get()).running!.timesOutAt, clock.t + timeoutMs, "the answer does not say when it times out");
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
    assert.equal(state.running!.expectedMs, 3 * 1_500, "routes cost nodes that answer next to nothing");
  });

  it("adds a timeout per request for each node the newest map says did not answer", async () => {
    const failed = (count: number, failure = "lqi") =>
      Array.from({ length: count }, (_, i) => ({ ieeeAddr: `0x${failure}${i}`, type: "Router", failed: [failure] }));
    const { clock, get, answer } = setup();
    await get();
    await answer({ nodes: [...failed(1), ...failed(1, "routingTable")] });
    clock.t += 1_000;
    await get({ routes: true });
    await settle();
    assert.equal(
      (await get({ routes: true })).running!.expectedMs,
      3 * 1_500 + 3 * 35_000,
      "with routes, a node that did not list its neighbors costs two timeouts, one that only lacked routes one",
    );

    const plain = setup();
    plain.fake.broadcast({ status: "ok", data: { type: "raw", routes: true, value: { nodes: failed(2, "routingTable") } } });
    await plain.get({ refresh: true });
    await settle();
    assert.equal((await plain.get()).running!.expectedMs, 3 * 1_500, "routing tables cost a scan without routes");

    const other = setup();
    other.fake.broadcast({ status: "ok", data: { type: "raw", routes: true, value: { nodes: failed(5) } } });
    await other.get({ refresh: true });
    await settle();
    assert.equal(
      (await other.get()).running!.expectedMs,
      3 * 1_500 + 3 * 35_000,
      "more nodes counted as silent than are queried",
    );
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

  it("lists devices with no links as unconfirmed orphans while a router did not list its neighbors", () => {
    const summary = summarize();
    assert.deepEqual(summary.orphans, [], "a device that may be Garage Plug's child was called an orphan");
    assert.deepEqual(
      summary.unconfirmed_orphans.map((n) => n.friendly_name),
      ["Lost Sensor"],
    );
  });

  it("lists devices that no router lists as orphans when every router answered", () => {
    const answered = { ...MESH, nodes: MESH.nodes!.map((n) => ({ ...n, failed: [] })) };
    const summary = summarize(answered);
    assert.deepEqual(
      summary.orphans.map((n) => n.friendly_name),
      ["Lost Sensor"],
    );
    assert.deepEqual(summary.unconfirmed_orphans, []);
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
      summary.unconfirmed_orphans.map((n) => n.friendly_name),
      ["Lost Sensor"],
    );
    assert.equal(summarize().truncated, undefined, "nothing was capped, so no notice belongs here");
  });
});

describe("network map summary: routers", () => {
  // Shaped like the reports in #23: a router's rows about its own end devices
  // can be stronger than any link it has to another router.
  const R4 = "0x0017880100000004";
  const ROUTERS: RawNetworkMap = {
    nodes: [
      { ieeeAddr: C, friendlyName: "Coordinator", type: "Coordinator", failed: [] },
      { ieeeAddr: R1, friendlyName: "USB Plug", type: "Router", failed: [] },
      { ieeeAddr: R2, friendlyName: "Lamp", type: "Router", failed: [] },
      { ieeeAddr: R3, friendlyName: "Shed Plug", type: "Router", failed: [] },
      { ieeeAddr: R4, friendlyName: "Attic Plug", type: "Router", failed: [] },
      { ieeeAddr: E1, friendlyName: "Button", type: "EndDevice" },
      { ieeeAddr: E2, friendlyName: "Contact Sensor", type: "EndDevice" },
      { ieeeAddr: E3, friendlyName: "Shed Sensor", type: "EndDevice" },
    ],
    links: [
      link(E1, R1, 1, 255, 2),
      link(R1, R2, 2, 120, 15),
      link(R1, C, 2, 90, 1),
      link(E2, R2, 1, 227, 2),
      link(R2, C, 2, 150, 1),
      // The coordinator's own child, stronger than any router it hears.
      link(E3, C, 1, 250, 1),
      // Shed Plug knows only its end device; nothing lists it.
      link(E3, R3, 3, 255, 15),
      // Attic Plug is listed by the coordinator only.
      link(R4, C, 2, 60, 1),
      link(E2, R4, 3, 240, 15),
    ],
  };
  const summary = summarize(ROUTERS);

  it("names a router's strongest link to another router or the coordinator, never one of its end devices", () => {
    assert.equal(node(summary, "USB Plug").parent, "Lamp", "an end device was taken for a router's parent");
    assert.equal(node(summary, "USB Plug").linkquality, 120);
    assert.equal(node(summary, "Lamp").parent, "Coordinator");
    assert.equal(node(summary, "Lamp").linkquality, 150);
    assert.equal(node(summary, "Attic Plug").parent, "Coordinator", "a device it only hears was taken for its parent");
    assert.equal(node(summary, "Coordinator").linkquality, 150, "the coordinator's link quality came from an end device");
  });

  it("gives a router with only end-device links no parent, and does not call it an orphan", () => {
    const shed = node(summary, "Shed Plug");
    assert.equal(shed.parent, null);
    assert.equal(shed.linkquality, undefined);
    assert.equal(shed.neighbour_count, 1);
    assert.deepEqual(summary.orphans, []);
    assert.deepEqual(summary.weak, [], "a router without a parent was listed as weak");
  });

  it("leaves end devices' parents as they were", () => {
    assert.equal(node(summary, "Button").parent, "USB Plug");
    assert.equal(node(summary, "Contact Sensor").parent, "Lamp");
    assert.equal(node(summary, "Contact Sensor").linkquality, 227);
    assert.equal(node(summary, "Shed Sensor").parent, "Coordinator");
  });
});

describe("network map summary: routers that did not answer", () => {
  const nodes = (failed: Record<string, string[]>): RawNetworkMap => ({
    nodes: [
      { ieeeAddr: C, friendlyName: "Coordinator", type: "Coordinator", failed: failed[C] ?? [] },
      { ieeeAddr: R1, friendlyName: "Hall Plug", type: "Router", failed: failed[R1] ?? [] },
      { ieeeAddr: R2, friendlyName: "Kitchen Plug", type: "Router", failed: failed[R2] ?? [] },
      { ieeeAddr: E1, friendlyName: "Hall Sensor", type: "EndDevice" },
    ],
    links: [link(R2, C, 2, 100, 1)],
  });
  const names = (list: { friendly_name: string }[]) => list.map((n) => n.friendly_name);

  it("keeps a router that is the only one not to answer as an orphan when nothing lists it", () => {
    const summary = summarize(nodes({ [R1]: ["lqi"] }));
    assert.deepEqual(names(summary.orphans), ["Hall Plug"]);
    assert.deepEqual(names(summary.unconfirmed_orphans), ["Hall Sensor"]);
  });

  it("lists every device without links as unconfirmed while another router did not answer", () => {
    const summary = summarize(nodes({ [R1]: ["lqi"], [R2]: ["lqi", "routingTable"] }));
    assert.deepEqual(names(summary.orphans), []);
    assert.deepEqual(names(summary.unconfirmed_orphans), ["Hall Plug", "Hall Sensor"]);
  });

  it("counts the coordinator not answering", () => {
    const summary = summarize(nodes({ [C]: ["lqi"] }));
    assert.deepEqual(names(summary.unconfirmed_orphans), ["Hall Plug", "Hall Sensor"]);
  });

  it("confirms orphans when routers only failed to send their routing tables", () => {
    const summary = summarize(nodes({ [R2]: ["routingTable"] }));
    assert.deepEqual(names(summary.orphans), ["Hall Plug", "Hall Sensor"]);
    assert.deepEqual(summary.unconfirmed_orphans, []);
    assert.equal(summary.scan_failed.length, 1);
  });
});

describe("network map summary: one device", () => {
  const forDevice = (id: string, maxNodes = 200) =>
    summarizeNetworkMap(MESH, { maxNodes, weakLinkThreshold: 30, device: findMapNode(MESH, id) });

  it("keeps the device and its neighbors, and lists its rows as seen from the device", () => {
    const summary = forDevice("hall sensor");
    assert.equal(summary.device?.friendly_name, "Hall Sensor");
    assert.equal(summary.device?.parent, "Hall Plug");
    assert.deepEqual(
      summary.nodes.map((n) => n.friendly_name),
      ["Hall Plug", "Hall Sensor"],
    );
    assert.deepEqual(summary.links, [
      {
        neighbor: "Hall Plug",
        ieee_address: R1,
        neighbor_is: "parent",
        linkquality: 150,
        listed_by: "Hall Plug",
        route_count: 0,
      },
    ]);
    assert.equal(summary.total_nodes, 8, "the map's size was replaced by the device's");
    assert.equal(summary.link_count, 11);
  });

  it("reads rows in both directions for a router", () => {
    const summary = forDevice(R1);
    const row = (neighbor: string, listedBy: string) =>
      summary.links!.find((l) => l.neighbor === neighbor && l.listed_by === listedBy);
    assert.equal(summary.links!.length, 8);
    assert.equal(row("Coordinator", "Hall Plug")?.neighbor_is, "parent");
    assert.equal(row("Coordinator", "Coordinator")?.neighbor_is, "sibling");
    assert.equal(row("Hall Sensor", "Hall Plug")?.neighbor_is, "child");
    assert.equal(row("Far Sensor", "Hall Plug")?.neighbor_is, "unrelated");
    assert.equal(row("Kitchen Plug", "Hall Plug")?.route_count, 2);
    assert.equal(row("Kitchen Plug", "Kitchen Plug")?.route_count, 1);
    assert.deepEqual(
      summary.nodes.map((n) => n.friendly_name),
      ["Coordinator", "Hall Plug", "Kitchen Plug", "Garage Plug", "Hall Sensor", "Kitchen Sensor", "Far Sensor"],
    );
    assert.deepEqual(summary.scan_failed.map((n) => n.friendly_name), ["Garage Plug"]);
    assert.deepEqual(summary.weak.map((n) => n.friendly_name), ["Kitchen Sensor"]);
    assert.deepEqual(summary.unknown_neighbors, [], "an address Hall Plug never named was kept");
    assert.deepEqual(summary.unconfirmed_orphans, [], "a device that is not a neighbor was kept");
  });

  it("turns parent and child around when the neighbor's table lists the device", () => {
    const summary = forDevice("Kitchen Sensor");
    const coordinator = summary.links!.find((l) => l.neighbor === "Coordinator")!;
    assert.equal(coordinator.neighbor_is, "parent");
    assert.equal(coordinator.listed_by, "Coordinator");
    const plug = forDevice("Kitchen Plug").links!.find((l) => l.neighbor === "Kitchen Sensor")!;
    assert.equal(plug.neighbor_is, "child");
  });

  it("caps the device's neighbors at max_nodes", () => {
    const summary = forDevice(R1, 3);
    assert.equal(summary.node_count, 3);
    assert.match(summary.truncated!, /3 of 7 nodes/);
  });

  it("keeps every router that did not answer, to explain an unconfirmed orphan", () => {
    const summary = forDevice("Lost Sensor");
    assert.deepEqual(summary.nodes.map((n) => n.friendly_name), ["Lost Sensor"]);
    assert.deepEqual(summary.links, []);
    assert.deepEqual(summary.unconfirmed_orphans.map((n) => n.friendly_name), ["Lost Sensor"]);
    assert.deepEqual(summary.scan_failed.map((n) => n.friendly_name), ["Garage Plug"]);
  });

  it("traces an address that only routers report", () => {
    const summary = forDevice(GONE.toUpperCase().replace("0X", "0x"));
    assert.equal(summary.device?.friendly_name, GONE);
    assert.equal(summary.device?.parent, "Kitchen Plug");
    assert.deepEqual(summary.unknown_neighbors, [{ ieee_address: GONE, seen_by: ["Kitchen Plug"] }]);
  });

  it("matches a unique part of a name, and refuses an ambiguous or unknown one", () => {
    assert.equal(findMapNode(MESH, "garage"), R3);
    assert.equal(findMapNode(MESH, " HALL PLUG "), R1);
    assert.throws(() => findMapNode(MESH, "Plug"), /matches 3 devices in the network map: Hall Plug, Kitchen Plug/);
    assert.throws(() => findMapNode(MESH, "Porch"), /No device in the network map matches 'Porch'/);
    assert.throws(() => findMapNode(MESH, " "), /device must be/);
  });

  it("cuts the raw graph to the device, its neighbors and its rows", () => {
    const raw = filterRawMap(MESH, E2);
    assert.deepEqual(
      raw.nodes!.map((n) => n.friendlyName),
      ["Coordinator", "Hall Plug", "Kitchen Plug", "Kitchen Sensor"],
    );
    assert.deepEqual(raw.links, [MESH.links![6], MESH.links![7], MESH.links![8]]);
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
      { calledAt: now, now, running: { routes: false, startedAt: now - 40_000, expectedMs: 45_000 } },
      options,
    ) as any;
    assert.equal(out.scan.ask_again_in_seconds, 10);
    assert.equal(out.scanned_at, null);
    assert.equal(out.nodes, undefined);
  });

  it("is not overdue at its estimate", () => {
    const now = 10_000_000;
    const out = presentNetworkMap(
      { calledAt: now, now, running: { routes: false, startedAt: now - 45_000, expectedMs: 45_000 } },
      options,
    ) as any;
    assert.equal(out.scan.overdue_seconds, undefined);
    assert.equal(out.scan.ask_again_in_seconds, 10);
    assert.doesNotMatch(out.note, /longer/);
  });

  it("says when a scan has run past its estimate, and asks less often the longer it runs", () => {
    const now = 10_000_000;
    const running = (elapsedMs: number) =>
      presentNetworkMap(
        {
          calledAt: now,
          now,
          running: { routes: true, startedAt: now - elapsedMs, expectedMs: 129_000, timesOutAt: now + 600_000 },
        },
        options,
      ) as any;
    const out = running(300_000);
    assert.equal(out.scan.expected_seconds, 129);
    assert.equal(out.scan.overdue_seconds, 171);
    assert.equal(out.scan.times_out_at, new Date(now + 600_000).toISOString());
    assert.equal(out.scan.ask_again_in_seconds, 60, "an overdue scan was polled more than once a minute");
    assert.match(out.note, /expected to take about 129 seconds and has run 3 minutes longer/);
    assert.match(out.note, /router that does not answer/);
    assert.match(out.note, new RegExp(`waits for it until ${new Date(now + 600_000).toISOString()}`));
    assert.match(out.note, /Call again in about 60 seconds/);
    assert.equal(running(140_000).scan.ask_again_in_seconds, 35, "a quarter of the time it has run");
    assert.equal(running(130_000).scan.ask_again_in_seconds, 33);
    const early = presentNetworkMap(
      { calledAt: now, now, running: { routes: false, startedAt: now - 31_000, expectedMs: 30_000 } },
      options,
    ) as any;
    assert.equal(early.scan.overdue_seconds, 1);
    assert.equal(early.scan.ask_again_in_seconds, 10, "an overdue scan was polled more than every ten seconds");
    assert.equal(early.scan.times_out_at, undefined, "a time-out was given before the request was sent");
    assert.doesNotMatch(early.note, /waits for it until/);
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

  it("cuts the answer to one device in the summary and the raw graph", () => {
    const now = 10_000_000;
    const state = { calledAt: now, now, map: { value: MESH, routes: false, scannedAt: now } };
    const summary = presentNetworkMap(state, { ...options, device: "Hall Sensor" }) as any;
    assert.equal(summary.device.friendly_name, "Hall Sensor");
    assert.equal(summary.links.length, 1);
    assert.equal(summary.node_count, 2);
    assert.match(summary.note, /Showing Hall Sensor and the 1 row that names it/);
    const raw = presentNetworkMap(state, { ...options, raw: true, device: "kitchen sensor" }) as any;
    assert.deepEqual(raw.map, filterRawMap(MESH, E2));
    assert.match(raw.note, /Showing Kitchen Sensor and the 3 rows that name it/);
    assert.throws(() => presentNetworkMap(state, { ...options, device: "Porch" }), /No device in the network map/);
  });

  it("waits for a running scan before failing on a device the map does not have", () => {
    const now = 10_000_000;
    const out = presentNetworkMap(
      {
        calledAt: now,
        now,
        map: { value: MESH, routes: false, scannedAt: now - 60_000 },
        running: { routes: false, startedAt: now, expectedMs: 4_500 },
      },
      { ...options, device: "Porch" },
    ) as any;
    assert.match(out.note, /No device in the network map matches 'Porch'.* Call again once the running scan has finished/);
    assert.equal(out.scan.ask_again_in_seconds, 10);
    assert.equal(out.nodes, undefined, "the whole map came back for a device it does not have");
    assert.equal(out.map, undefined);
    for (const [id, error] of [
      [" ", /device must be/],
      ["Plug", /matches 3 devices/],
    ] as const) {
      assert.throws(
        () =>
          presentNetworkMap(
            {
              calledAt: now,
              now,
              map: { value: MESH, routes: false, scannedAt: now - 60_000 },
              running: { routes: false, startedAt: now, expectedMs: 4_500 },
            },
            { ...options, device: id },
          ),
        error,
        `a running scan cannot fix '${id}'`,
      );
    }
  });

  it("answers without a map, and without complaint, when a device is asked for before one exists", () => {
    const now = 10_000_000;
    const out = presentNetworkMap(
      { calledAt: now, now, running: { routes: false, startedAt: now, expectedMs: 4_500 } },
      { ...options, device: "Porch" },
    ) as any;
    assert.equal(out.scanned_at, null);
    assert.match(out.note, /^No map yet/);
  });

  it("says why devices are unconfirmed orphans, only when there are some", () => {
    const now = 10_000_000;
    const note = (value: RawNetworkMap) =>
      (presentNetworkMap({ calledAt: now, now, map: { value, routes: false, scannedAt: now } }, options) as any).note;
    assert.match(note(MESH), /did not list their neighbors, so the devices in unconfirmed_orphans/);
    const routingOnly = { ...MESH, nodes: MESH.nodes!.map((n) => (n.failed?.length ? { ...n, failed: ["routingTable"] } : n)) };
    assert.doesNotMatch(note(routingOnly), /unconfirmed_orphans/);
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
    assert.equal(out.unconfirmed_orphans.length, 1);
  });

  it("sizes the timeout to the mesh unless timeout_ms is given, and passes device on", async () => {
    const ctx = (fake: FakeClient) => ({ client: fake.client, config: config() });
    const sized = new FakeClient();
    sized.devices = mesh(40);
    void tool.handler({ timeout_ms: "", wait_seconds: 0 }, ctx(sized));
    await settle();
    assert.equal(sized.requests[0]!.timeoutMs, 41 * 36_000);
    const given = new FakeClient();
    given.devices = mesh(40);
    void tool.handler({ timeout_ms: 5_000, wait_seconds: 0 }, ctx(given));
    await settle();
    assert.equal(given.requests[0]!.timeoutMs, 5_000);
    const pending = tool.handler({ device: "Hall Sensor", wait_seconds: 5 }, ctx(given));
    given.respond(given.requests[0]!, { type: "raw", routes: false, value: MESH });
    const out = (await pending) as any;
    assert.equal(out.device.friendly_name, "Hall Sensor");
    assert.equal(out.links.length, 1);
  });

  it("says how to narrow a raw map that is too large", () => {
    assert.match(tool.narrowHint!, /pass device/);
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
