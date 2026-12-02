import { createHash, timingSafeEqual } from "node:crypto";
import type { Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, { type NextFunction, type Request, type Response } from "express";
import { DEFAULT_HTTP_PATH, type Config, type Logger } from "./config.js";

export const MCP_PATH = DEFAULT_HTTP_PATH;

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

/** Errors for an IPv6 listen on a host without IPv6. */
const NO_IPV6 = new Set(["EAFNOSUPPORT", "EADDRNOTAVAIL"]);

export function isLoopback(host: string): boolean {
  return LOOPBACK.has(host);
}

export interface HttpHandle {
  /** The bound port, which differs from the configured one when that is 0. */
  port: number;
  /** The address listened on: the configured host, or 0.0.0.0 after falling back from `::`. */
  host: string;
  close(): Promise<void>;
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * Checks a presented token against the one configured token. Both are hashed
 * first so the comparison takes the same time whatever their lengths.
 */
export function staticTokenVerifier(expected: string): OAuthTokenVerifier {
  const want = digest(expected);
  return {
    async verifyAccessToken(token) {
      if (!timingSafeEqual(digest(token), want)) {
        throw new InvalidTokenError("Invalid token");
      }
      // A configured token never expires, but the SDK's middleware rejects
      // tokens without an expiry, so report one an hour past each check.
      return {
        token,
        clientId: "static-token",
        scopes: [],
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      };
    },
  };
}

function jsonRpcError(res: Response, status: number, code: number, message: string): void {
  res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id: null });
}

/**
 * Matches a request path against the configured one exactly, case included,
 * allowing one trailing slash. Express routing ignores case and, under
 * `app.use`, matches longer paths too, which would widen a path that may be
 * the only credential. Comparing digests keeps the time taken independent of
 * how much of a guess was right.
 */
export function pathMatcher(expected: string): (path: string) => boolean {
  const want = digest(expected);
  return (path) => {
    const trimmed = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
    return timingSafeEqual(digest(trimmed), want);
  };
}

/**
 * Serves MCP over Streamable HTTP at the configured path, `/mcp` by default.
 * It is stateless: every request gets its own server and transport from
 * `createServer`, so there are no sessions to expire and any number of
 * clients can share the one process.
 */
export interface HttpOptions {
  /**
   * Accept any Host header on a non-loopback bind with no Host list. The Home
   * Assistant app sets this: it is reached under names it cannot know (its own
   * hostname, the Home Assistant address, a proxy or tunnel), and DNS
   * rebinding gains nothing there because a rebinding page still needs the
   * secret path, and the token if one is set. It only skips the SDK's warning
   * for that bind; loopback binds and explicit Host lists keep their check.
   */
  anyHost?: boolean;
}

export async function startHttp(
  config: Config,
  createServer: () => Server,
  log: Logger,
  { anyHost = false }: HttpOptions = {},
): Promise<HttpHandle> {
  const app =
    anyHost && !config.httpAllowedHosts && !isLoopback(config.httpHost)
      ? express().use(express.json())
      : // With no explicit list the SDK only checks the Host header on
        // loopback binds, which is where DNS rebinding applies.
        createMcpExpressApp({ host: config.httpHost, allowedHosts: config.httpAllowedHosts });

  const isMcpPath = pathMatcher(config.httpPath);
  // Ahead of authentication, so no other path reveals whether a token is set.
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (isMcpPath(req.path)) return next();
    jsonRpcError(res, 404, -32000, "Not found");
  });

  if (config.httpAuthToken) {
    app.use(requireBearerAuth({ verifier: staticTokenVerifier(config.httpAuthToken) }));
  } else if (!isLoopback(config.httpHost) && config.httpPath === DEFAULT_HTTP_PATH) {
    log.warn(
      `listening on ${config.httpHost} without Z2M_HTTP_AUTH_TOKEN: anyone who can reach ` +
        `the port can use every tool in write mode '${config.writeMode}'`,
    );
  }

  app.post(/.*/, async (req: Request, res: Response) => {
    const server = createServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      log.error(`http request failed: ${(error as Error).message}`);
      if (!res.headersSent) jsonRpcError(res, 500, -32603, "Internal server error");
    }
  });

  // Stateless servers have no stream to open with GET and no session to end
  // with DELETE.
  app.use((_req: Request, res: Response) => {
    res.set("Allow", "POST");
    jsonRpcError(res, 405, -32000, "Method not allowed");
  });

  // Express would otherwise answer a malformed body with an HTML page.
  app.use((error: Error & { status?: number }, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(error);
    const status = error.status && error.status >= 400 && error.status < 500 ? error.status : 500;
    jsonRpcError(res, status, status === 500 ? -32603 : -32700, status === 500 ? "Internal server error" : "Invalid request body");
  });

  const listen = (host: string) =>
    new Promise<HttpServer>((resolve, reject) => {
      const started = app.listen(config.httpPort, host);
      started.once("listening", () => resolve(started));
      started.once("error", reject);
    });
  let host = config.httpHost;
  const listener = await listen(host).catch((error: NodeJS.ErrnoException) => {
    // `::` also takes IPv4, but only where the kernel supports IPv6.
    if (host !== "::" || !NO_IPV6.has(error.code ?? "")) throw error;
    log.warn("IPv6 is not available here, so listening on IPv4 only (0.0.0.0)");
    host = "0.0.0.0";
    return listen(host);
  });

  return {
    port: (listener.address() as AddressInfo).port,
    host,
    close: () =>
      new Promise<void>((resolve) => {
        listener.close(() => resolve());
        // Idle keep-alive sockets would otherwise hold the listener open.
        listener.closeAllConnections();
      }),
  };
}
