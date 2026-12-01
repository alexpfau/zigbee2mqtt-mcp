import { request, type RequestOptions } from "node:http";

/** The Home Assistant Supervisor's REST API, as seen from inside an app. */
export interface Supervisor {
  /** Returns the `data` object of a successful reply. */
  get(path: string): Promise<Record<string, unknown>>;
  post(path: string, body: unknown): Promise<Record<string, unknown>>;
}

export class SupervisorError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "SupervisorError";
  }
}

export interface SupervisorTarget {
  /** Unix socket the Supervisor mounts in the app; no token is sent over it. */
  socketPath?: string;
  /** Sent as a Bearer token when there is no socket. */
  token?: string;
  /** Where the API listens over TCP, `http://supervisor` in an app. */
  baseUrl?: string;
  timeoutMs?: number;
}

/**
 * Supervisor 2026.11.1 mounts a socket in each app and deprecates the token
 * over TCP, so the socket wins when both are there. Returns undefined outside
 * an app, where neither is set.
 */
export function supervisorFromEnv(env: NodeJS.ProcessEnv = process.env): Supervisor | undefined {
  const socketPath = env.SUPERVISOR_SOCKET || undefined;
  const token = env.SUPERVISOR_TOKEN || undefined;
  if (!socketPath && !token) return undefined;
  return createSupervisor(socketPath ? { socketPath } : { token });
}

export function createSupervisor(target: SupervisorTarget): Supervisor {
  const base = new URL(target.baseUrl ?? "http://supervisor");
  const timeout = target.timeoutMs ?? 10_000;

  const call = (method: "GET" | "POST", path: string, body?: unknown) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const headers: Record<string, string> = { Accept: "application/json" };
      if (payload !== undefined) headers["Content-Type"] = "application/json";
      const options: RequestOptions = { method, path, headers, timeout };
      if (target.socketPath) {
        options.socketPath = target.socketPath;
        headers.Host = "supervisor";
      } else {
        options.hostname = base.hostname;
        options.port = base.port || 80;
        if (target.token) headers.Authorization = `Bearer ${target.token}`;
      }

      const req = request(options, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          let reply: { result?: string; message?: string; data?: unknown } = {};
          try {
            reply = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            // A proxy error page or an empty reply: reported by status below.
          }
          if (status < 200 || status >= 300 || reply.result === "error") {
            const reason = typeof reply.message === "string" && reply.message ? reply.message : `HTTP ${status}`;
            reject(new SupervisorError(`${method} ${path}: ${reason}`, status));
            return;
          }
          resolve(reply.data && typeof reply.data === "object" ? (reply.data as Record<string, unknown>) : {});
        });
      });
      req.on("timeout", () => req.destroy(new SupervisorError(`${method} ${path}: no reply within ${timeout} ms`)));
      req.on("error", (error) =>
        reject(error instanceof SupervisorError ? error : new SupervisorError(`${method} ${path}: ${error.message}`)),
      );
      req.end(payload);
    });

  return {
    get: (path) => call("GET", path),
    post: (path, body) => call("POST", path, body),
  };
}
