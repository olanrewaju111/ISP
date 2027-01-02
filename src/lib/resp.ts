// Minimal RESP2 (Redis serialization protocol) client — dependency-free.
// Used by the production rate-limit store (src/lib/rate-limit.ts) so the
// platform can front its counters with Redis (TRD §16.2/§16.4: Redis is the
// cache/task broker; the authoritative store remains PostgreSQL via Prisma).
//
// Scope kept deliberately small: one lazily-connected TCP session, strict
// request→response pairing (Redis answers in order), the handful of commands
// the rate limiter needs (AUTH/PING/INCR/PEXPIRE/PTTL/GET/SET/DEL/QUIT).
// Replies parsed per RESP2: simple string, error, integer, bulk string, array.
import { createConnection, type Socket } from "node:net";

export type RedisUrl = { host: string; port: number; password?: string; db?: number };

/** Parse a redis://[user[:password]@]host[:port][/db] URL. */
export function parseRedisUrl(raw: string): RedisUrl {
  const u = new URL(raw);
  if (u.protocol !== "redis:" && u.protocol !== "rediss:") throw new Error(`Unsupported Redis URL scheme: ${u.protocol}`);
  if (u.protocol === "rediss:") throw new Error("TLS Redis (rediss:) is not supported by this client — use a plain redis:// sidecar");
  return {
    host: u.hostname || "127.0.0.1",
    port: Number(u.port) || 6379,
    password: u.password || undefined,
    db: u.pathname && u.pathname.length > 1 ? Number(u.pathname.slice(1)) : undefined,
  };
}

// ---------------------------------------------------------------- encoding
export function encodeCommand(args: (string | number | Buffer)[]): Buffer {
  const bufs: Buffer[] = [Buffer.from(`*${args.length}\r\n`)];
  for (const a of args) {
    const b = Buffer.isBuffer(a) ? a : Buffer.from(String(a));
    bufs.push(Buffer.from(`$${b.length}\r\n`), b, Buffer.from("\r\n"));
  }
  return Buffer.concat(bufs);
}

// ---------------------------------------------------------------- parsing
export type RedisReply = string | number | Buffer | RedisReply[] | null | Error;

export class RespParser {
  private buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  /** Feed raw socket bytes; call drain() afterwards. */
  push(chunk: Buffer): void {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
  }
  /** Parse as many complete replies as currently buffered. */
  drain(): RedisReply[] {
    const out: RedisReply[] = [];
    for (;;) {
      const [reply, consumed] = this.tryParse(this.buf, 0);
      if (reply === undefined) break;
      out.push(reply);
      this.buf = this.buf.subarray(consumed);
    }
    return out;
  }
  get pending(): number {
    return this.buf.length;
  }
  /** Returns [reply, bytesConsumed] or [undefined, 0] when more bytes are needed. */
  private tryParse(b: Buffer, start: number): [RedisReply | undefined, number] {
    if (start >= b.length) return [undefined, 0];
    const t = b[start];
    const nl = b.indexOf("\r\n", start);
    if (nl === -1) return [undefined, 0];
    const head = b.subarray(start + 1, nl).toString("ascii");
    switch (t) {
      case 0x2b: return [head, nl + 2 - start]; // +simple
      case 0x2d: return [new Error(head), nl + 2 - start]; // -error
      case 0x3a: return [Number(head), nl + 2 - start]; // :integer
      case 0x24: { // $bulk
        const len = Number(head);
        if (len === -1) return [null, nl + 2 - start];
        const end = nl + 2 + len;
        if (b.length < end + 2) return [undefined, 0];
        return [b.subarray(nl + 2, end), end + 2 - start];
      }
      case 0x2a: { // *array
        const n = Number(head);
        if (n === -1) return [null, nl + 2 - start];
        let pos = nl + 2;
        const items: RedisReply[] = [];
        for (let i = 0; i < n; i++) {
          const [item, used] = this.tryParse(b, pos);
          if (item === undefined) return [undefined, 0];
          items.push(item);
          pos += used;
        }
        return [items, pos - start];
      }
      default:
        throw new Error(`Malformed RESP payload at byte ${start} (0x${t.toString(16)})`);
    }
  }
}

// ---------------------------------------------------------------- client
type Queued = { resolve: (v: RedisReply) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };

export class RedisClient {
  private sock: Socket | null = null;
  private parser = new RespParser();
  private queue: Queued[] = [];
  private connecting: Promise<void> | null = null;
  private readonly commandTimeoutMs: number;
  readonly url: RedisUrl;
  closed = false;

  constructor(url: string | RedisUrl, commandTimeoutMs = 5000) {
    if (!Number.isSafeInteger(commandTimeoutMs) || commandTimeoutMs < 1) {
      throw new Error("Redis command timeout must be a positive safe integer");
    }
    this.url = typeof url === "string" ? parseRedisUrl(url) : url;
    this.commandTimeoutMs = commandTimeoutMs;
  }

  /**
   * A timed-out RESP command makes request/response pairing ambiguous: its
   * reply may still arrive after the caller has moved on. Abort the entire
   * socket and reject every queued command rather than reusing that stream.
   */
  private abortConnection(err: Error, expectedSocket?: Socket): void {
    // An old socket can emit "close" after a timeout has already started a
    // replacement connection. Never let that stale event tear down the new
    // socket, parser, connect promise or its queued commands.
    if (expectedSocket && this.sock !== expectedSocket) {
      if (!expectedSocket.destroyed) expectedSocket.destroy();
      return;
    }
    const sock = this.sock;
    this.sock = null;
    this.connecting = null;
    this.parser = new RespParser();
    const pending = this.queue.splice(0);
    for (const q of pending) {
      clearTimeout(q.timer);
      q.reject(err);
    }
    if (sock && !sock.destroyed) sock.destroy();
  }

  /** Establish (or reuse) the connection; sends AUTH/SELECT once. */
  private connect(): Promise<void> {
    if (this.sock && !this.sock.destroyed) return Promise.resolve();
    if (this.sock?.destroyed) {
      // A request may arrive between socket destruction and its asynchronous
      // close event. Clear the stale resolved connect promise synchronously.
      this.abortConnection(new Error("Redis connection is closed"), this.sock);
    }
    if (this.connecting) return this.connecting;
    this.connecting = new Promise<void>((resolve, reject) => {
      const sock = createConnection({ host: this.url.host, port: this.url.port }, () => {
        const hello: Promise<void>[] = [];
        if (this.url.password) hello.push(this.raw(["AUTH", this.url.password]).then(() => undefined));
        if (this.url.db) hello.push(this.raw(["SELECT", this.url.db]).then(() => undefined));
        Promise.all(hello).then(() => resolve()).catch(reject);
      });
      sock.on("data", (chunk: Buffer) => {
        this.parser.push(chunk);
        for (const reply of this.parser.drain()) {
          const q = this.queue.shift();
          if (!q) continue;
          clearTimeout(q.timer);
          if (reply instanceof Error) q.reject(reply);
          else q.resolve(reply);
        }
      });
      let failed = false;
      const fail = (err: Error) => {
        if (failed) return;
        failed = true;
        this.abortConnection(err, sock);
        reject(err);
      };
      sock.on("error", fail);
      sock.on("close", () => fail(new Error("Redis connection closed")));
      this.sock = sock;
    });
    return this.connecting;
  }

  private raw(args: (string | number)[]): Promise<RedisReply> {
    if (this.closed) return Promise.reject(new Error("Redis client closed"));
    return this.connect().then(
      () =>
        new Promise<RedisReply>((resolve, reject) => {
          const q: Queued = { resolve, reject, timer: setTimeout(() => {
            // Do not remove only this queue entry: a late reply would then be
            // consumed by the next command and silently desynchronise RESP.
            this.abortConnection(new Error(`Redis command timed out: ${args[0]}`), this.sock ?? undefined);
          }, this.commandTimeoutMs) };
          this.queue.push(q);
          this.sock!.write(encodeCommand(args));
        }),
    );
  }

  /** Close the socket (end-of-life for the store). */
  close(): void {
    this.closed = true;
    this.abortConnection(new Error("Redis client closed"), this.sock ?? undefined);
  }

  // typed command helpers (throw on -error replies)
  incr(key: string): Promise<number> { return this.raw(["INCR", key]) as Promise<number>; }
  pexpire(key: string, ms: number): Promise<number> { return this.raw(["PEXPIRE", key, Math.max(1, Math.floor(ms))]) as Promise<number>; }
  pttl(key: string): Promise<number> { return this.raw(["PTTL", key]) as Promise<number>; }
  get(key: string): Promise<Buffer | string | null> { return this.raw(["GET", key]) as Promise<Buffer | string | null>; }
  set(key: string, value: string, pxMs?: number): Promise<string> {
    const args = pxMs ? ["SET", key, value, "PX", Math.floor(pxMs)] : ["SET", key, value];
    return this.raw(args) as Promise<string>;
  }
  del(key: string): Promise<number> { return this.raw(["DEL", key]) as Promise<number>; }
  ping(): Promise<string> { return this.raw(["PING"]) as Promise<string>; }
  eval(script: string, keys: string[], args: (string | number)[] = []): Promise<RedisReply> { return this.raw(["EVAL", script, keys.length, ...keys, ...args]); }
}
