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

/** Per queried node, when no earlier scan says how long one takes: 10 nodes took 12.7 s on a real mesh. */
const MS_PER_NODE = 1_500;

/** Shown while the device list that the estimate needs is still loading. */
const DEFAULT_EXPECTED_MS = 30_000;

/** The shortest "ask again in", so a client polling on it does not hammer the server. */
const MIN_ASK_AGAIN_MS = 10_000;

/**
 * How long a scan whose request timed out is assumed to keep running in
 * Zigbee2MQTT, at least, unless its answer arrives first. Zigbee2MQTT does not
 * cancel a scan, and a second one at the same time doubles the load on the mesh.
 */
const MIN_STUCK_MS = 10 * 60_000;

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

export interface NodeSummary {
  friendly_name: string;
  ieee_address: string;
  type?: string;
  /**
   * End devices: the router that lists them as a child, or null if none does.
   * Routers: their strongest neighbor.
   */
  parent: string | null;
  linkquality?: number;
  depth?: number;
  neighbour_count: number;
  route_count: number;
}

export interface MapSummary {
  total_nodes: number;
  node_count: number;
  truncated?: string;
  link_count: number;
  orphans: NodeSummary[];
  weak: NodeSummary[];
  scan_failed: { friendly_name: string; ieee_address: string; failed: string[] }[];
  unknown_neighbors: { ieee_address: string; seen_by: string[] }[];
  nodes: NodeSummary[];
}

const strongest = (edges: Edge[]): Edge | undefined =>
  [...edges].sort((a, b) => (b.lqi ?? 0) - (a.lqi ?? 0))[0];

/**
 * Reads parents, link quality and orphans from the raw map. Only routers are
 * scanned, so an end device appears only as the `source` of its parent's row.
 */
export function summarizeNetworkMap(
  value: RawNetworkMap | undefined,
  { maxNodes, weakLinkThreshold }: { maxNodes: number; weakLinkThreshold: number },
): MapSummary {
  const allNodes = Array.isArray(value?.nodes) ? value.nodes : [];
  const links = Array.isArray(value?.links) ? value.links : [];
  const known = new Map(allNodes.map((n) => [n.ieeeAddr, n]));
  const name = (address: string | undefined) => (address && known.get(address)?.friendlyName) || address || "unknown";

  const edges: Edge[] = links.map((l) => ({
    source: l.source?.ieeeAddr ?? l.sourceIeeeAddr,
    target: l.target?.ieeeAddr ?? l.targetIeeeAddr,
    lqi: l.lqi ?? l.linkquality,
    depth: l.depth,
    relationship: l.relationship,
    routes: Array.isArray(l.routes) ? l.routes.length : 0,
  }));

  const summary = allNodes.map((node): NodeSummary => {
    const address = node.ieeeAddr;
    const coordinator = node.type === "Coordinator";
    const touching = edges.filter((e) => e.source === address || e.target === address);
    const other = (e: Edge) => (e.source === address ? e.target : e.source);

    // Either a router lists this node as its child, or this node lists its parent.
    const asChild = touching.filter(
      (e) =>
        (e.source === address && e.relationship === NEIGHBOR_IS_CHILD) ||
        (e.target === address && e.relationship === NEIGHBOR_IS_PARENT),
    );
    const relays = node.type === "Router" || coordinator;
    // A router's mesh link is its strongest one. Anything else has a parent
    // only if a router lists it as a child; being heard is not enough.
    const link = relays ? strongest(touching) : strongest(asChild);

    // The rows routers keep about this node carry its own depth, and a stale
    // child entry carries an old one, so an end device takes its parent's row.
    const depthRows = relays ? touching : link ? [link] : [];
    const depths = depthRows
      .filter((e) => e.source === address && e.depth !== undefined && e.depth < UNKNOWN_DEPTH)
      .map((e) => e.depth!);

    return {
      friendly_name: node.friendlyName ?? address,
      ieee_address: address,
      type: node.type,
      parent: coordinator || !link ? null : name(other(link)),
      linkquality: link?.lqi,
      depth: coordinator ? 0 : depths.length > 0 ? Math.min(...depths) : undefined,
      neighbour_count: new Set(touching.map(other)).size,
      route_count: touching.filter((e) => e.target === address).reduce((sum, e) => sum + e.routes, 0),
    };
  });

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

  const nodes = summary.slice(0, maxNodes);
  return {
    total_nodes: allNodes.length,
    node_count: nodes.length,
    ...(nodes.length < allNodes.length
      ? { truncated: `Showing ${nodes.length} of ${allNodes.length} nodes; raise max_nodes to see more.` }
      : {}),
    link_count: links.length,
    orphans: summary.filter((n) => n.type !== "Coordinator" && n.neighbour_count === 0),
    weak: summary.filter((n) => n.linkquality !== undefined && n.linkquality < weakLinkThreshold),
    scan_failed: allNodes
      .filter((n) => Array.isArray(n.failed) && n.failed.length > 0)
      .map((n) => ({ friendly_name: n.friendlyName ?? n.ieeeAddr, ieee_address: n.ieeeAddr, failed: n.failed! })),
    unknown_neighbors: [...unknown].map(([address, seenBy]) => ({ ieee_address: address, seen_by: [...seenBy] })),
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
  /** Bounds a scan this call starts. */
  timeoutMs: number;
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

  private start(routes: boolean, timeoutMs: number): void {
    const scan: Scan = { routes, startedAt: this.now() };
    // Set before anything is awaited, so concurrent calls share this scan.
    this.running = scan;
    scan.done = (async () => {
      try {
        const { devices } = await this.client.snapshot();
        scan.expectedMs = this.estimate(routes, devices as RawDevice[]);
        const data = await this.client.request<{ value?: RawNetworkMap } | undefined>(
          "networkmap",
          { type: "raw", routes },
          timeoutMs,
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
          this.stuck = { transaction: error.transaction, until: at + Math.max(timeoutMs, MIN_STUCK_MS) };
        }
      } finally {
        if (this.running === scan) this.running = undefined;
      }
    })();
  }

  private estimate(routes: boolean, devices: RawDevice[]): number {
    const known = this.lastDuration.get(routes);
    if (known !== undefined) return known;
    // Zigbee2MQTT queries the coordinator and every enabled router.
    const queried = devices.filter((d) => (d.type === "Router" || d.type === "Coordinator") && d.disabled !== true);
    return Math.max(1, queried.length) * MS_PER_NODE * (routes ? 2 : 1);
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
  /** Removes credentials from error text. */
  scrub: (message: string) => string;
}

function ago(ms: number): string {
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"} ago`;
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 90) return unit(seconds, "second");
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return unit(minutes, "minute");
  return unit(Math.round(minutes / 60), "hour");
}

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

  notes.push(map ? `Map scanned ${ago(now - map.scannedAt)}.` : "No map yet.");
  if (map && options.routes && !map.routes) notes.push("It has no routes.");

  if (running) {
    const expectedMs = NetworkMapScanner.expectedMs(running);
    const askAgainMs = Math.max(MIN_ASK_AGAIN_MS, running.startedAt + expectedMs - now);
    result.scan = {
      started_at: iso(running.startedAt),
      includes_routes: running.routes,
      expected_seconds: Math.ceil(expectedMs / 1000),
      ask_again_in_seconds: Math.ceil(askAgainMs / 1000),
    };
    notes.push(
      `A scan${running.routes ? " with routes" : ""} is running, started ${ago(now - running.startedAt)} and ` +
        `expected to take about ${Math.ceil(expectedMs / 1000)} seconds. Call again in about ` +
        `${Math.ceil(askAgainMs / 1000)} seconds for ${map ? "the new" : "the"} map.`,
    );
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
  if (map && options.raw) body = { map: map.value };
  else if (map) {
    const summary = summarizeNetworkMap(map.value, options);
    if (summary.scan_failed.length > 0) {
      notes.push("Routers in scan_failed did not answer, so their children can show up as orphans.");
    }
    body = { ...summary };
  }

  result.note = notes.join(" ");
  return { ...result, ...body };
}
