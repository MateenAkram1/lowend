/**
 * A small Chrome DevTools Protocol client over Node's built-in WebSocket.
 * It speaks the "flat" session mode: one socket to the browser, a sessionId per attached page.
 */
import { withTimeout } from './util.js';
export class CdpError extends Error {
    method;
    constructor(method, message) {
        super(`${method}: ${message}`);
        this.name = 'CdpError';
        this.method = method;
    }
}
export class Cdp {
    ws;
    nextId = 1;
    pending = new Map();
    listeners = new Map();
    closedReason = null;
    constructor(ws) {
        this.ws = ws;
        ws.addEventListener('message', (event) => this.onMessage(String(event.data)));
        ws.addEventListener('close', () => this.onClose('the browser connection closed'));
        ws.addEventListener('error', () => this.onClose('the browser connection failed'));
    }
    static connect(wsUrl, timeoutMs = 15_000) {
        const ws = new WebSocket(wsUrl);
        const opened = new Promise((resolve, reject) => {
            ws.addEventListener('open', () => resolve(new Cdp(ws)), { once: true });
            ws.addEventListener('error', () => reject(new Error(`could not connect to ${wsUrl}`)), { once: true });
        });
        return withTimeout(opened, timeoutMs, 'connecting to the browser');
    }
    get isClosed() {
        return this.closedReason !== null;
    }
    send(method, params = {}, sessionId) {
        if (this.closedReason !== null)
            return Promise.reject(new CdpError(method, this.closedReason));
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { method, resolve, reject });
            this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
        });
    }
    /** Subscribes to one event; pass a sessionId for page events, none for browser events. */
    on(method, listener, sessionId = '') {
        const key = `${sessionId}|${method}`;
        let set = this.listeners.get(key);
        if (!set)
            this.listeners.set(key, (set = new Set()));
        set.add(listener);
        return () => set.delete(listener);
    }
    session(sessionId) {
        return new Session(this, sessionId);
    }
    close() {
        this.onClose('the connection was closed');
        try {
            this.ws.close();
        }
        catch {
            // Already closed.
        }
    }
    onMessage(data) {
        const message = JSON.parse(data);
        if (typeof message.id === 'number') {
            const pending = this.pending.get(message.id);
            if (!pending)
                return;
            this.pending.delete(message.id);
            if (message.error)
                pending.reject(new CdpError(pending.method, message.error.message ?? 'unknown error'));
            else
                pending.resolve(message.result);
            return;
        }
        const set = this.listeners.get(`${message.sessionId ?? ''}|${message.method}`);
        if (set)
            for (const listener of [...set])
                listener(message.params);
    }
    onClose(reason) {
        if (this.closedReason !== null)
            return;
        this.closedReason = reason;
        for (const pending of this.pending.values())
            pending.reject(new CdpError(pending.method, reason));
        this.pending.clear();
    }
}
/** One attached page (or other target). */
export class Session {
    cdp;
    id;
    constructor(cdp, id) {
        this.cdp = cdp;
        this.id = id;
    }
    send(method, params = {}) {
        return this.cdp.send(method, params, this.id);
    }
    on(method, listener) {
        return this.cdp.on(method, listener, this.id);
    }
    /** Resolves with the params of the next matching event. */
    waitFor(method, timeoutMs, predicate = () => true) {
        let off = () => { };
        const seen = new Promise((resolve) => {
            off = this.on(method, (params) => {
                if (predicate(params))
                    resolve(params);
            });
        });
        return withTimeout(seen, timeoutMs, `waiting for ${method}`).finally(() => off());
    }
    /** Runs an expression in the page and returns its JSON-serialisable value. */
    async evaluate(expression, options = {}) {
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
        return result.result.value;
    }
}
