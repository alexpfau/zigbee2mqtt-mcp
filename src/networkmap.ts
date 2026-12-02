import { RequestTimeoutError, type BridgeResponse, type Z2MClient } from "./client.js";
import type { RawDevice } from "./devices.js";

/**
 * Zigbee2MQTT's network map scan queries every router one after another, which
 * takes from seconds to minutes and slows the mesh while it runs. MCP clients
 * stop waiting long before that (Home Assistant after 30 seconds), so the scan
 * runs in the background here: a call answers within its wait budget with the
 * newest finished map and its age, and at most one scan runs per process.
 */

/** A map older than this is rescanned on the next call. */
export const STALE_AFTER_MS = 60 * 60_000;

/**
 * Per queried node that answers, when no earlier scan of the same kind says how
 * long one takes. On a real mesh 10 nodes took 12.7 s without routes and 13.7 s
 * with them: most of it is the second Zigbee2MQTT pauses before each node.
 */
const MS_PER_NODE = 1_500;

/** Shown while the device list that the estimate needs is still loading. */
const DEFAULT_EXPECTED_MS = 30_000;

/** The shortest "ask again in", so a client polling on it does not hammer the server. */
const MIN_ASK_AGAIN_MS = 10_000;

/** The longest "ask again in", once a scan has run past its estimate. */
const MAX_ASK_AGAIN_MS = 60_000;

/**
 * What Zigbee2MQTT spends on a node that does not answer: it pauses a second
 * before each node, and a request without an answer times out (after 10
 * seconds on Z-Stack, 15 on Ember) and is asked again once, 5 seconds later.
 * The neighbor table is one request, and routes add the routing table.
 */
const PAUSE_PER_NODE_MS = 1_000;
const UNANSWERED_REQUEST_MS = 35_000;

/** The default timeout: how long the scan takes if no router answers, within these bounds. */
const MIN_TIMEOUT_MS = 10 * 60_000;
const MAX_TIMEOUT_MS = 30 * 60_000;

/**
 * A scan whose request timed out is assumed to keep running in Zigbee2MQTT,
 * unless its answer arrives first, until no node could still be holding it up
 * (counted from its start, an hour at most) and for at least 10 minutes after
 * the timeout. Zigbee2MQTT does not cancel a scan, and a second one at the same
 * time doubles the load on the mesh. The hour caps how long an answer that
 * never comes, as after a Zigbee2MQTT restart, blocks mapping; only a mesh
 * where nearly all of a hundred routers fail could still be scanning then.
 */
const MIN_STUCK_MS = 10 * 60_000;
const MAX_SCAN_MS = 60 * 60_000;

// ------------------------------------------------------------------ raw shape

/** The parts of Zigbee2MQTT's raw network map this server reads. */
export interface RawNode {
  ieeeAddr: string;
  friendlyName?: string;
  type?: string;
  /** Requests the router did not answer during the scan, such as "lqi". */
  failed?: string[];
}

/**
 * One row of a scanned router's neighbor table: `target` is the router that
 * was asked, `source` the neighbor it listed. Zigbee2MQTT 1.x only has the
 * flat address fields.
 */
export interface RawLink {
  source?: { ieeeAddr?: string };
  target?: { ieeeAddr?: string };
  sourceIeeeAddr?: string;
  targetIeeeAddr?: string;
  lqi?: number;
  linkquality?: number;
  depth?: number;
  relationship?: number;
  routes?: unknown[];
}

export interface RawNetworkMap {
  nodes?: RawNode[];
  links?: RawLink[];
}

// -------------------------------------------------------------------- summary

/** Zigbee's neighbor-table relationships, from the scanned router's point of view. */
const NEIGHBOR_IS_PARENT = 0;
const NEIGHBOR_IS_CHILD = 1;

/** What the neighbor is to a device, by relationship, when the device's own table lists it. */
const LISTED_NEIGHBOR_IS = ["parent", "child", "sibling", "unrelated"] as const;
/** The same when the neighbor's table lists the device, which turns parent and child around. */
const LISTING_NEIGHBOR_IS = ["child", "parent", "sibling", "unrelated"] as const;

/** The depth a router reports for a neighbor whose depth it does not know. */
const UNKNOWN_DEPTH = 15;

interface Edge {
  source?: string;
  target?: string;
  lqi?: number;
  depth?: number;
  relationship?: number;
  routes: number;
}

const toEdge = (l: RawLink): Edge => ({
  source: l.source?.ieeeAddr ?? l.sourceIeeeAddr,
  target: l.target?.ieeeAddr ?? l.targetIeeeAddr,
  lqi: l.lqi ?? l.linkquality,
  depth: l.depth,
  relationship: l.relationship,
  routes: Array.isArray(l.routes) ? l.routes.length : 0,
});

const touches = (e: Edge, address: string) => e.source === address || e.target === address;

export interface NodeSummary {
  friendly_name: string;
  ieee_address: string;
  type?: string;
  /**
   * End devices: the router that lists them as a child, or null if none does.
   * Routers: their strongest neighbor among the routers and the coordinator,
   * or null if they have none.
   */
  parent: string | null;
  linkquality?: number;
  depth?: number;
  neighbour_count: number;
  route_count: number;
}

/** One row of a neighbor table that names the device, seen from the device. */
export interface DeviceLink {
  neighbor: string;
  ieee_address: string;
  neighbor_is?: (typeof LISTED_NEIGHBOR_IS)[number];
  linkquality?: number;
  /** The router whose neighbor table has the row: the device or the neighbor. */
  listed_by: string;
  /** Routes in listed_by's routing table whose next hop is the other one. */
  route_count: number;
}

export interface MapSummary {
  total_nodes: number;
  node_count: number;
  truncated?: string;
  link_count: number;
  /** Devices no router lists, while every router answered or only the device itself did not. */
  orphans: NodeSummary[];
  /** Devices no router lists, which may be children of a router in scan_failed. */
  unconfirmed_orphans: NodeSummary[];
  weak: NodeSummary[];
  scan_failed: { friendly_name: string; ieee_address: string; failed: string[] }[];
  unknown_neighbors: { ieee_address: string; seen_by: string[] }[];
  /** With a device filter: the device, and the rows that name it. */
  device?: NodeSummary;
  links?: DeviceLink[];
  nodes: NodeSummary[];
}

const strongest = (edges: Edge[]): Edge | undefined =>
  [...edges].sort((a, b) => (b.lqi ?? 0) - (a.lqi ?? 0))[0];

const isRelay = (type: string | undefined) => type === "Router" || type === "Coordinator";

/** The device and every address on a row that names it. */
function neighborhood(edges: Edge[], address: string): Set<string> {
  const near = new Set([address]);
  for (const e of edges) {
    if (!touches(e, address)) continue;
    for (const end of [e.source, e.target]) if (end) near.add(end);
  }
  return near;
}

/** A device the map does not have: a newer map may. */
export class NotInMapError extends Error {}

/**
 * The address of the node `id` names, matched the way other tools match
 * devices: an exact friendly_name or ieee_address, else a unique part of a
 * friendly_name. An address that only routers report also matches.
 */
export function findMapNode(value: RawNetworkMap, id: string): string {
  const needle = id.trim().toLowerCase();
  if (!needle) throw new Error("device must be a friendly_name or ieee_address.");
  const nodes = Array.isArray(value.nodes) ? value.nodes : [];
  const exact = nodes.find((n) => n.ieeeAddr.toLowerCase() === needle || n.friendlyName?.toLowerCase() === needle);
  if (exact) return exact.ieeeAddr;
  for (const e of (Array.isArray(value.links) ? value.links : []).map(toEdge)) {
    for (const end of [e.source, e.target]) if (end?.toLowerCase() === needle) return end;
  }
  const partial = nodes.filter((n) => n.friendlyName?.toLowerCase().includes(needle));
  if (partial.length === 1) return partial[0]!.ieeeAddr;
  if (partial.length > 1) {
    throw new Error(
      `'${id}' matches ${partial.length} devices in the network map: ${partial
        .slice(0, 10)
        .map((n) => n.friendlyName)
        .join(", ")}. Use an exact friendly_name or ieee_address.`,
    );
  }
  throw new NotInMapError(
    `No device in the network map matches '${id}'. The map leaves out disabled and Green Power devices, and ` +
      "devices that joined after it was scanned.",
  );
}

/** The device, its neighbors and the rows that name it, in Zigbee2MQTT's shape. */
export function filterRawMap(value: RawNetworkMap, address: string): RawNetworkMap {
  const links = (Array.isArray(value.links) ? value.links : []).filter((l) => touches(toEdge(l), address));
  const near = neighborhood(links.map(toEdge), address);
  return { nodes: (Array.isArray(value.nodes) ? value.nodes : []).filter((n) => near.has(n.ieeeAddr)), links };
}

/**
 * Reads parents, link quality and orphans from the raw map. Only routers are
 * scanned, so an end device appears only as the `source` of its parent's row.
 * With `device`, an address from findMapNode, the lists other than scan_failed
 * keep only that device and its neighbors, and the rows that name it are listed
 * as seen from it.
 */
export function summarizeNetworkMap(
  value: RawNetworkMap | undefined,
  { maxNodes, weakLinkThreshold, device }: { maxNodes: number; weakLinkThreshold: number; device?: string },
): MapSummary {
  const allNodes = Array.isArray(value?.nodes) ? value.nodes : [];
  const links = Array.isArray(value?.links) ? value.links : [];
  const known = new Map(allNodes.map((n) => [n.ieeeAddr, n]));
  const name = (address: string | undefined) => (address && known.get(address)?.friendlyName) || address || "unknown";
  const edges = links.map(toEdge);

  const describe = (address: string, node: RawNode | undefined): NodeSummary => {
    const coordinator = node?.type === "Coordinator";
    const touching = edges.filter((e) => touches(e, address));
    const other = (e: Edge) => (e.source === address ? e.target : e.source);

    // Either a router lists this node as its child, or this node lists its parent.
    const asChild = touching.filter(
      (e) =>
        (e.source === address && e.relationship === NEIGHBOR_IS_CHILD) ||
        (e.target === address && e.relationship === NEIGHBOR_IS_PARENT),
    );
    const relays = isRelay(node?.type);
    // A router's mesh link is its strongest one to another router or the
    // coordinator; the rows it keeps about its own end devices do not count.
    // Anything else has a parent only if a router lists it as a child; being
    // heard is not enough.
    const relayLinks = touching.filter((e) => isRelay(known.get(other(e) ?? "")?.type));
    const link = relays ? strongest(relayLinks) : strongest(asChild);

    // The rows routers keep about this node carry its own depth, and a stale
    // child entry carries an old one, so an end device takes its parent's row.
    const depthRows = relays ? touching : link ? [link] : [];
    const depths = depthRows
      .filter((e) => e.source === address && e.depth !== undefined && e.depth < UNKNOWN_DEPTH)
      .map((e) => e.depth!);

    return {
      friendly_name: node?.friendlyName ?? address,
      ieee_address: address,
      type: node?.type,
      parent: coordinator || !link ? null : name(other(link)),
      linkquality: link?.lqi,
      depth: coordinator ? 0 : depths.length > 0 ? Math.min(...depths) : undefined,
      neighbour_count: new Set(touching.map(other)).size,
      route_count: touching.filter((e) => e.target === address).reduce((sum, e) => sum + e.routes, 0),
    };
  };
  const summary = allNodes.map((node) => describe(node.ieeeAddr, node));

  const unknown = new Map<string, Set<string>>();
  for (const e of edges) {
    for (const [address, seenBy] of [
      [e.source, e.target],
      [e.target, e.source],
    ]) {
      if (!address || known.has(address)) continue;
      if (!unknown.has(address)) unknown.set(address, new Set());
      unknown.get(address)!.add(name(seenBy));
    }
  }

  // A router that did not list its neighbors leaves its children without
  // links, so while one is in scan_failed, any other device without links may
  // be its child rather than an orphan.
  const unlisted = allNodes.filter((n) => Array.isArray(n.failed) && n.failed.includes("lqi")).map((n) => n.ieeeAddr);
  const linkless = summary.filter((n) => n.type !== "Coordinator" && n.neighbour_count === 0);
  const unconfirmed = (n: NodeSummary) => unlisted.some((address) => address !== n.ieee_address);

  const near = device === undefined ? undefined : neighborhood(edges, device);
  const keep = <T extends { ieee_address: string }>(list: T[]) =>
    near ? list.filter((n) => near.has(n.ieee_address)) : list;

  const listed = keep(summary);
  const nodes = listed.slice(0, maxNodes);
  return {
    total_nodes: allNodes.length,
    node_count: nodes.length,
    ...(nodes.length < listed.length
      ? { truncated: `Showing ${nodes.length} of ${listed.length} nodes; raise max_nodes to see more.` }
      : {}),
    link_count: links.length,
    orphans: keep(linkless.filter((n) => !unconfirmed(n))),
    unconfirmed_orphans: keep(linkless.filter(unconfirmed)),
    weak: keep(summary.filter((n) => n.linkquality !== undefined && n.linkquality < weakLinkThreshold)),
    // Kept whole: a router that did not answer explains devices without links anywhere.
    scan_failed: allNodes
      .filter((n) => Array.isArray(n.failed) && n.failed.length > 0)
      .map((n) => ({ friendly_name: n.friendlyName ?? n.ieeeAddr, ieee_address: n.ieeeAddr, failed: n.failed! })),
    unknown_neighbors: keep(
      [...unknown].map(([address, seenBy]) => ({ ieee_address: address, seen_by: [...seenBy] })),
    ),
    ...(device === undefined
      ? {}
      : {
          device: describe(device, known.get(device)),
          links: edges
            .filter((e) => touches(e, device))
            .map((e): DeviceLink => {
              const listedHere = e.target === device;
              const neighbor = (listedHere ? e.source : e.target) ?? "unknown";
              return {
                neighbor: name(neighbor),
                ieee_address: neighbor,
                neighbor_is:
                  e.relationship === undefined
                    ? undefined
                    : (listedHere ? LISTED_NEIGHBOR_IS : LISTING_NEIGHBOR_IS)[e.relationship],
                linkquality: e.lqi,
                listed_by: name(e.target),
                route_count: e.routes,
              };
            }),
        }),
    nodes,
  };
}

// -------------------------------------------------------------------- scanner

export interface StoredMap {
  value: RawNetworkMap;
  routes: boolean;
  scannedAt: number;
}

export interface RunningScan {
  routes: boolean;
  startedAt: number;
  /** Known once the device list is in. */
  expectedMs?: number;
  /** When this server stops waiting for the answer; known once the request is sent. */
  timesOutAt?: number;
}

interface Scan extends RunningScan {
  /** Settles when the scan ends; never rejects. */
  done?: Promise<void>;
  error?: { value: unknown };
}

export interface ScanFailure {
  error: unknown;
  at: number;
  /** A later scan succeeded; the failure is kept until a call has reported it. */
  superseded?: boolean;
  reported?: boolean;
}

/** A scan whose request timed out and that Zigbee2MQTT may still be running. */
interface StuckScan {
  transaction: string;
  until: number;
}

export interface ScanRequest {
  routes: boolean;
  refresh: boolean;
  /** How long the call may wait for a running scan, counted from the call. */
  waitMs: number;
  /** Bounds a scan this call starts; left out, it scales with the mesh. */
  timeoutMs?: number;
}

export interface ScanState {
  calledAt: number;
  now: number;
  /** The newest map that fits the request, or else the newest map. */
  map?: StoredMap;
  running?: RunningScan;
  failure?: ScanFailure;
  /** No scan starts before this, refresh included, unless the timed-out scan answers first. */
  stuckUntil?: number;
}

export interface ScannerOptions {
  now?: () => number;
}

export class NetworkMapScanner {
  private plain: StoredMap | undefined;
  private withRoutes: StoredMap | undefined;
  private running: Scan | undefined;
  private failure: ScanFailure | undefined;
  private stuck: StuckScan | undefined;
  /** How long the last scan of each kind took, for the estimate. */
  private readonly lastDuration = new Map<boolean, number>();
  private readonly now: () => number;

  constructor(
    private readonly client: Z2MClient,
    { now = Date.now }: ScannerOptions = {},
  ) {
    this.now = now;
    // Every map is stored from here, in the order Zigbee2MQTT sent them: this
    // server's own, a late answer to one that timed out, and one another
    // client asked for, such as Zigbee2MQTT's frontend.
    client.onResponse("networkmap", (response) => this.received(response));
  }

  async get(request: ScanRequest): Promise<ScanState> {
    const calledAt = this.now();
    this.startIfNeeded(request);

    const waitedOn = this.running;
    if (waitedOn) await within(waitedOn.done!, calledAt + request.waitMs - this.now());

    const map = this.fitting(request.routes) ?? this.newest();
    const failure = this.failure;
    if (failure) {
      failure.reported = true;
      if (failure.superseded) this.failure = undefined;
    }
    // Nothing to show but the failure this call waited for: fail like any tool.
    if (!map && waitedOn?.error) throw waitedOn.error.value;

    const now = this.now();
    const stuckUntil = this.stuck && now < this.stuck.until ? this.stuck.until : undefined;
    return { calledAt, now, map, running: this.running, failure, stuckUntil };
  }

  private fitting(routes: boolean): StoredMap | undefined {
    return routes ? this.withRoutes : this.newest();
  }

  private newest(): StoredMap | undefined {
    const { plain, withRoutes } = this;
    if (!plain || !withRoutes) return plain ?? withRoutes;
    return plain.scannedAt > withRoutes.scannedAt ? plain : withRoutes;
  }

  private startIfNeeded({ routes, refresh, timeoutMs }: ScanRequest): void {
    if (this.running) return;
    const now = this.now();
    if (this.stuck && now < this.stuck.until) return;
    if (!refresh) {
      const map = this.fitting(routes);
      if (map && now - map.scannedAt <= STALE_AFTER_MS) return;
    }
    this.start(routes, timeoutMs);
  }

  private start(routes: boolean, timeoutMs: number | undefined): void {
    const scan: Scan = { routes, startedAt: this.now() };
    // Set before anything is awaited, so concurrent calls share this scan.
    this.running = scan;
    scan.done = (async () => {
      // How long Zigbee2MQTT takes if no router answers.
      let worstMs = 0;
      try {
        const { devices } = await this.client.snapshot();
        // Zigbee2MQTT queries every enabled device that is neither an end device
        // nor Green Power: the coordinator, routers, and devices of unknown type.
        const queried = Math.max(
          1,
          (devices as RawDevice[]).filter(
            (d) => d.type !== "EndDevice" && d.type !== "GreenPower" && d.disabled !== true,
          ).length,
        );
        worstMs = queried * (PAUSE_PER_NODE_MS + UNANSWERED_REQUEST_MS * (routes ? 2 : 1));
        scan.expectedMs = this.estimate(routes, queried);
        const timeout = timeoutMs ?? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, worstMs));
        scan.timesOutAt = this.now() + timeout;
        const data = await this.client.request<{ value?: RawNetworkMap } | undefined>(
          "networkmap",
          { type: "raw", routes },
          timeout,
        );
        // received() has stored the map already; only an answer without one is left to catch.
        if (!Array.isArray(data?.value?.nodes)) {
          throw new Error("Zigbee2MQTT answered the network map request without a map.");
        }
        this.lastDuration.set(routes, this.now() - scan.startedAt);
      } catch (error) {
        const at = this.now();
        scan.error = { value: error };
        this.failure = { error, at };
        if (error instanceof RequestTimeoutError) {
          const until = Math.max(at + MIN_STUCK_MS, scan.startedAt + Math.min(worstMs, MAX_SCAN_MS));
          this.stuck = { transaction: error.transaction, until };
        }
      } finally {
        if (this.running === scan) this.running = undefined;
      }
    })();
  }

  private estimate(routes: boolean, queried: number): number {
    const known = this.lastDuration.get(routes);
    if (known !== undefined) return known;
    // Nodes that answer cost about the same with routes or without; each
    // request a node does not answer costs a timeout. The newest map says which
    // failed, and a node that did not send its neighbor table is taken to fail
    // its routing table too.
    const failedRequests = (this.newest()?.value.nodes ?? []).reduce((sum, n) => {
      const failed = Array.isArray(n.failed) ? n.failed : [];
      if (failed.includes("lqi")) return sum + (routes ? 2 : 1);
      return sum + (routes && failed.includes("routingTable") ? 1 : 0);
    }, 0);
    const requests = queried * (routes ? 2 : 1);
    return queried * MS_PER_NODE + Math.min(failedRequests, requests) * UNANSWERED_REQUEST_MS;
  }

  private received(response: BridgeResponse): void {
    const data = response.data as { routes?: unknown; value?: RawNetworkMap } | undefined;
    if (this.stuck && response.transaction === this.stuck.transaction) {
      // The scan that timed out has finished after all, so another may start.
      this.stuck = undefined;
      if (response.status !== "ok") {
        this.failure = { error: new Error(response.error ?? "Zigbee2MQTT could not map the network."), at: this.now() };
      }
    }
    // Graphviz and PlantUML maps are text, so this also keeps only raw ones.
    if (response.status !== "ok" || !Array.isArray(data?.value?.nodes)) return;
    const map = { value: data.value, routes: data.routes === true, scannedAt: this.now() };
    if (map.routes) this.withRoutes = map;
    else this.plain = map;
    if (this.failure?.reported) this.failure = undefined;
    else if (this.failure) this.failure.superseded = true;
  }

  /** For the note: the running scan's estimate, or a default until it is known. */
  static expectedMs(scan: RunningScan): number {
    return scan.expectedMs ?? DEFAULT_EXPECTED_MS;
  }
}

/** Resolves when `promise` settles or `ms` pass, whichever is first. */
async function within(promise: Promise<void>, ms: number): Promise<void> {
  if (ms <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([promise, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

const scanners = new WeakMap<Z2MClient, NetworkMapScanner>();

/** The scanner for this MQTT client, shared by every call and every MCP client in the process. */
export function networkMapScanner(client: Z2MClient): NetworkMapScanner {
  let scanner = scanners.get(client);
  if (!scanner) {
    scanner = new NetworkMapScanner(client);
    scanners.set(client, scanner);
  }
  return scanner;
}

// ------------------------------------------------------------------- response

export interface PresentOptions {
  routes: boolean;
  raw: boolean;
  maxNodes: number;
  weakLinkThreshold: number;
  /** Only this device and its neighbors: a friendly_name or ieee_address. */
  device?: string;
  /** Removes credentials from error text. */
  scrub: (message: string) => string;
}

/** "12 seconds", "4 minutes", "2 hours". */
function span(ms: number): string {
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 90) return unit(seconds, "second");
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return unit(minutes, "minute");
  return unit(Math.round(minutes / 60), "hour");
}

const ago = (ms: number) => (Math.round(ms / 1000) < 5 ? "just now" : `${span(ms)} ago`);

const iso = (ms: number) => new Date(ms).toISOString();

/** The tool's answer: the map's age and the scan's state, then the map itself. */
export function presentNetworkMap(state: ScanState, options: PresentOptions): Record<string, unknown> {
  const { map, running, failure, now, calledAt, stuckUntil } = state;
  const notes: string[] = [];
  const result: Record<string, unknown> = {
    note: "",
    scanned_at: map ? iso(map.scannedAt) : null,
    age_seconds: map ? Math.round((now - map.scannedAt) / 1000) : null,
    includes_routes: map ? map.routes : null,
  };
  // A name the map does not have fails the call, unless a running scan may bring it.
  let device: string | undefined;
  let notFound: string | undefined;
  if (map && options.device) {
    try {
      device = findMapNode(map.value, options.device);
    } catch (error) {
      if (!running || !(error instanceof NotInMapError)) throw error;
      notFound = (error as Error).message;
    }
  }

  notes.push(map ? `Map scanned ${ago(now - map.scannedAt)}.` : "No map yet.");
  if (map && options.routes && !map.routes) notes.push("It has no routes.");

  if (running) {
    const expectedMs = NetworkMapScanner.expectedMs(running);
    const elapsedMs = now - running.startedAt;
    const overdueMs = elapsedMs - expectedMs;
    // Past its estimate, nothing says when a scan ends, so the longer it has
    // run, the less often a client is asked to look.
    const askAgainMs =
      overdueMs > 0
        ? Math.min(MAX_ASK_AGAIN_MS, Math.max(MIN_ASK_AGAIN_MS, elapsedMs / 4))
        : Math.max(MIN_ASK_AGAIN_MS, expectedMs - elapsedMs);
    const askAgain = Math.ceil(askAgainMs / 1000);
    const expected = Math.ceil(expectedMs / 1000);
    result.scan = {
      started_at: iso(running.startedAt),
      includes_routes: running.routes,
      expected_seconds: expected,
      ...(overdueMs > 0 ? { overdue_seconds: Math.ceil(overdueMs / 1000) } : {}),
      ...(running.timesOutAt !== undefined ? { times_out_at: iso(running.timesOutAt) } : {}),
      ask_again_in_seconds: askAgain,
    };
    const scan = `A scan${running.routes ? " with routes" : ""} is running, started ${ago(elapsedMs)}`;
    const callAgain = `Call again in about ${askAgain} seconds for ${map ? "the new" : "the"} map.`;
    if (overdueMs > 0) {
      notes.push(
        `${scan}. It was expected to take about ${expected} seconds and has run ${span(overdueMs)} longer: ` +
          "Zigbee2MQTT spends up to half a minute on each router that does not answer, and a minute with " +
          "routes." +
          (running.timesOutAt !== undefined ? ` This server waits for it until ${iso(running.timesOutAt)}.` : "") +
          ` ${callAgain}`,
      );
    } else {
      notes.push(`${scan} and expected to take about ${expected} seconds. ${callAgain}`);
    }
    if (options.routes && !running.routes) {
      notes.push("It scans without routes; call again with include_routes once it has finished to scan with routes.");
    }
  } else if (map && map.scannedAt < calledAt && stuckUntil === undefined) {
    notes.push("Pass refresh: true to scan again now; a scan slows the network while it runs.");
  }

  if (failure) {
    const message = options.scrub(String((failure.error as Error)?.message ?? failure.error));
    result.last_error = { message, at: iso(failure.at) };
    notes.push(
      failure.superseded
        ? `An earlier scan failed ${ago(now - failure.at)}: ${message} A later one succeeded.`
        : `The latest scan failed ${ago(now - failure.at)}: ${message}`,
    );
  }
  if (stuckUntil !== undefined) {
    notes.push(
      `A scan that timed out may still be running in Zigbee2MQTT, so no new scan starts, refresh included, ` +
        `until it answers or until ${iso(stuckUntil)} at the latest. Its map is used if it arrives.`,
    );
  }

  let body: Record<string, unknown> = {};
  if (notFound !== undefined) {
    notes.push(`${notFound} Call again once the running scan has finished.`);
  } else if (map && options.raw) {
    const value = device === undefined ? map.value : filterRawMap(map.value, device);
    if (device !== undefined) notes.push(neighborsNote(map.value, device, value.links!.length));
    body = { map: value };
  } else if (map) {
    const summary = summarizeNetworkMap(map.value, { ...options, device });
    if (device !== undefined) notes.push(neighborsNote(map.value, device, summary.links!.length));
    if (summary.unconfirmed_orphans.length > 0) {
      notes.push(
        "Routers in scan_failed did not list their neighbors, so the devices in unconfirmed_orphans may be " +
          "their children rather than orphans.",
      );
    }
    body = { ...summary };
  }

  result.note = notes.join(" ");
  return { ...result, ...body };
}

function neighborsNote(value: RawNetworkMap, device: string, count: number): string {
  const name = value.nodes?.find((n) => n.ieeeAddr === device)?.friendlyName ?? device;
  return `Showing ${name} and the ${count} ${count === 1 ? "row that names" : "rows that name"} it.`;
}
