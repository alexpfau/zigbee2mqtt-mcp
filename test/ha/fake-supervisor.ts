import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface SeenRequest {
  method: string;
  path: string;
  authorization?: string;
  body?: unknown;
}

export interface FakeSupervisorOptions {
  /** Reply to GET /services/mqtt, or an HTTP status to fail with. */
  mqtt?: Record<string, unknown> | number;
  /** Reply to GET /addons/self/info. */
  info?: Record<string, unknown>;
  /** Status for POST /discovery; 200 by default. */
  discoveryStatus?: number;
  /** When set over TCP, requests without this Bearer token get 401. */
  token?: string;
}

export interface FakeSupervisor {
  requests: SeenRequest[];
  /** The base URL over TCP, when listening on a port. */
  url?: string;
  close(): Promise<void>;
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : undefined;
}

/** A stand-in for the few Supervisor endpoints the app calls. */
export async function fakeSupervisor(
  options: FakeSupervisorOptions = {},
  listenOn: { socketPath: string } | { port: 0 } = { port: 0 },
): Promise<FakeSupervisor> {
  const requests: SeenRequest[] = [];
  const server: Server = createServer(async (req, res) => {
    const seen: SeenRequest = { method: req.method ?? "", path: req.url ?? "", authorization: req.headers.authorization };
    seen.body = await body(req);
    requests.push(seen);
    const reply = (status: number, payload: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    if (options.token && req.headers.authorization !== `Bearer ${options.token}`) {
      return reply(401, { result: "error", message: "Unauthorized" });
    }
    if (seen.method === "GET" && seen.path === "/services/mqtt") {
      if (typeof options.mqtt === "number") return reply(options.mqtt, { result: "error", message: "Service not enabled" });
      return reply(200, { result: "ok", data: options.mqtt ?? {} });
    }
    if (seen.method === "GET" && seen.path === "/addons/self/info") {
      return reply(200, { result: "ok", data: options.info ?? {} });
    }
    if (seen.method === "POST" && seen.path === "/discovery") {
      const status = options.discoveryStatus ?? 200;
      return status === 200
        ? reply(200, { result: "ok", data: { uuid: "0123456789abcdef" } })
        : reply(status, { result: "error", message: "Apps must list services they provide via discovery in their config!" });
    }
    reply(404, { result: "error", message: "Not found" });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    if ("socketPath" in listenOn) server.listen(listenOn.socketPath, resolve);
    else server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return {
    requests,
    url: address && typeof address === "object" ? `http://127.0.0.1:${(address as AddressInfo).port}` : undefined,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
