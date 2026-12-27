/**
 * A small Chrome DevTools Protocol client over Node's built-in WebSocket.
 * It speaks the "flat" session mode: one socket to the browser, a sessionId per attached page.
 */

import { withTimeout } from './util.js';

// Protocol payloads are untyped JSON; callers narrow what they read.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

type Listener = (params: Json) => void;

interface Pending {
  method: string;
  resolve: (value: Json) => void;
  reject: (error: Error) => void;
}

export class CdpError extends Error {
  readonly method: string;

  constructor(method: string, message: string) {
    super(`${method}: ${message}`);
    this.name = 'CdpError';
    this.method = method;
  }
}

export class Cdp {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private closedReason: string | null = null;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (event) => this.onMessage(String(event.data)));
    ws.addEventListener('close', () => this.onClose('the browser connection closed'));
    ws.addEventListener('error', () => this.onClose('the browser connection failed'));
  }

  static connect(wsUrl: string, timeoutMs = 15_000): Promise<Cdp> {
    const ws = new WebSocket(wsUrl);
    const opened = new Promise<Cdp>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(new Cdp(ws)), { once: true });
      ws.addEventListener('error', () => reject(new Error(`could not connect to ${wsUrl}`)), { once: true });
    });
    return withTimeout(opened, timeoutMs, 'connecting to the browser');
  }

  get isClosed(): boolean {
    return this.closedReason !== null;
  }

  send<T = Json>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    if (this.closedReason !== null) return Promise.reject(new CdpError(method, this.closedReason));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }

  /** Subscribes to one event; pass a sessionId for page events, none for browser events. */
  on(method: string, listener: Listener, sessionId = ''): () => void {
    const key = `${sessionId}|${method}`;
    let set = this.listeners.get(key);
    if (!set) this.listeners.set(key, (set = new Set()));
    set.add(listener);
    return () => set.delete(listener);
  }

  session(sessionId: string): Session {
    return new Session(this, sessionId);
  }

  close(): void {
    this.onClose('the connection was closed');
    try {
      this.ws.close();
    } catch {
      // Already closed.
    }
  }

  private onMessage(data: string): void {
    const message = JSON.parse(data) as Json;
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new CdpError(pending.method, message.error.message ?? 'unknown error'));
      else pending.resolve(message.result);
      return;
    }
    const set = this.listeners.get(`${message.sessionId ?? ''}|${message.method}`);
    if (set) for (const listener of [...set]) listener(message.params);
  }

  private onClose(reason: string): void {
    if (this.closedReason !== null) return;
    this.closedReason = reason;
    for (const pending of this.pending.values()) pending.reject(new CdpError(pending.method, reason));
    this.pending.clear();
  }
}

/** One attached page (or other target). */
export class Session {
  readonly cdp: Cdp;
  readonly id: string;

  constructor(cdp: Cdp, id: string) {
    this.cdp = cdp;
    this.id = id;
  }

  send<T = Json>(method: string, params: object = {}): Promise<T> {
    return this.cdp.send<T>(method, params, this.id);
  }

  on(method: string, listener: Listener): () => void {
    return this.cdp.on(method, listener, this.id);
  }

  /** Resolves with the params of the next matching event. */
  waitFor(method: string, timeoutMs: number, predicate: (params: Json) => boolean = () => true): Promise<Json> {
    let off: () => void = () => {};
    const seen = new Promise<Json>((resolve) => {
      off = this.on(method, (params) => {
        if (predicate(params)) resolve(params);
      });
    });
    return withTimeout(seen, timeoutMs, `waiting for ${method}`).finally(() => off());
  }

  /** Runs an expression in the page and returns its JSON-serialisable value. */
  async evaluate<T = unknown>(expression: string, options: { awaitPromise?: boolean; timeoutMs?: number } = {}): Promise<T> {
    const call = this.send('Runtime.evaluate', {
      expression,
      awaitPromise: options.awaitPromise ?? false,
      returnByValue: true,
    });
    const result = await (options.timeoutMs ? withTimeout(call, options.timeoutMs, 'evaluating in the page') : call);
    if (result.exceptionDetails) {
      const details = result.exceptionDetails;
      throw new Error(details.exception?.description ?? details.text ?? 'the page threw an exception');
    }
    return result.result.value as T;
  }
}
