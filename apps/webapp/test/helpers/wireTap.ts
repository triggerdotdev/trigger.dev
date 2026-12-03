import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export type TappedRequest = {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
  /** The status the webapp answered with; undefined until it has. */
  status: number | undefined;
};

/**
 * A pass-through HTTP hop between an SDK client and the real webapp. It changes
 * nothing, answers nothing itself and is not told what to expect: every request
 * is forwarded as it came and every response (the real 401, 404, 409 or 200)
 * goes back untouched. It only keeps a log of what went over the wire.
 *
 * It exists for the one thing the webapp can't tell afterwards: what a refused
 * attempt carried. A 401 or 404 appends nothing, so `.in` shows only the attempt
 * that landed, never the part id an earlier, refused attempt was sent with, nor
 * how many attempts a failing client made.
 */
export class WireTap {
  readonly requests: TappedRequest[] = [];
  private server: Server | undefined;
  private url_: string | undefined;

  constructor(private readonly targetBaseUrl: string) {}

  static async start(targetBaseUrl: string): Promise<WireTap> {
    const tap = new WireTap(targetBaseUrl);
    await tap.listen();
    return tap;
  }

  /** The base URL a client points at instead of the webapp's. */
  get url(): string {
    if (!this.url_) throw new Error("WireTap is not listening");
    return this.url_;
  }

  /** `.in/append` calls, in the order they reached the webapp. */
  appends(): Array<{
    partId: string | undefined;
    authorization: string | undefined;
    status: number | undefined;
    body: any;
  }> {
    return this.requests
      .filter((r) => r.method === "POST" && /\/in\/append$/.test(r.path))
      .map((r) => ({
        partId: header(r.headers, "x-part-id"),
        authorization: header(r.headers, "authorization"),
        status: r.status,
        body: parseBody(r.body),
      }));
  }

  /** The `.out` SSE subscriptions a client opened (not its `.out/records` reads). */
  outSubscriptions(): TappedRequest[] {
    return this.requests.filter((r) => r.method === "GET" && /\/out(\?|$)/.test(r.path));
  }

  /** `.out/records` reads (the lookup and the read-back), as the webapp answered them. */
  outRecordReads(): Array<{ authorization: string | undefined; status: number | undefined }> {
    return this.requests
      .filter((r) => r.method === "GET" && /\/out\/records(\?|$)/.test(r.path))
      .map((r) => ({
        authorization: header(r.headers, "authorization"),
        status: r.status,
      }));
  }

  /** `POST /api/v1/sessions` calls: the session starts a client made. */
  sessionStarts(): TappedRequest[] {
    return this.requests.filter(
      (r) => r.method === "POST" && /^\/api\/v1\/sessions\/?$/.test(r.path)
    );
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async listen(): Promise<void> {
    const target = new URL(this.targetBaseUrl);
    this.server = createServer((req, res) => {
      const entry: TappedRequest = {
        method: req.method ?? "GET",
        path: req.url ?? "/",
        headers: req.headers,
        body: "",
        status: undefined,
      };
      this.requests.push(entry);

      const upstream = request(
        {
          host: target.hostname,
          port: target.port,
          method: req.method,
          path: req.url,
          headers: { ...req.headers, host: target.host },
          // A fresh connection per request: the webapp closes the one it answered early
          // (a 413 before the body was read), and a reused one would fail the next request.
          agent: false,
        },
        (upstreamRes) => {
          entry.status = upstreamRes.statusCode;
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
          upstreamRes.pipe(res);
        }
      );
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      // A client that goes away (an aborted SSE read) takes its upstream request with it.
      res.on("close", () => upstream.destroy());
      req.on("data", (chunk: Buffer) => {
        entry.body += chunk.toString("utf8");
      });
      req.pipe(upstream);
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.url_ = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
}

/** A request body, or undefined when it is not JSON: one the webapp refused unread arrives cut off. */
function parseBody(body: string): any {
  if (!body) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

function header(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}
