'use strict';

// The part of the Janus API that the bridge needs, over WebSocket (ws:, wss:) or HTTP (http:,
// https:), using only what Node.js has built in: one session with its plugin handles, requests,
// candidates and plugin events. The API is described at
// https://janus.conf.meetecho.com/docs/rest.html and .../docs/websockets.html

const crypto = require('crypto');

const REQUEST_TIMEOUT = 10000;
const KEEPALIVE_INTERVAL = 25000; // Janus drops a session after 60 seconds of silence
const POLL_TIMEOUT = 60000;
const POLL_PAUSE = 100;
const POLL_FAILURES = 3;
const REPLIES = ['success', 'ack', 'error'];

const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function openSocket(url, receive, lost) {
    if (typeof WebSocket !== 'function') {
        return Promise.reject(new Error('Janus over WebSocket needs Node.js 22 or newer'));
    }
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(url, 'janus-protocol');
        const pending = new Map(); // transaction -> finishes the request
        const timer = setTimeout(() => {
            socket.close();
            reject(new Error('No answer from ' + url));
        }, REQUEST_TIMEOUT);
        const transport = {
            request(body) {
                return new Promise((done, failed) => {
                    if (socket.readyState !== WebSocket.OPEN) return failed(new Error('The connection to Janus is closed'));
                    const timeout = setTimeout(() => finish(null, new Error('Janus does not answer')), REQUEST_TIMEOUT);
                    const finish = (reply, error) => {
                        clearTimeout(timeout);
                        pending.delete(body.transaction);
                        if (error) failed(error);
                        else done(reply);
                    };
                    pending.set(body.transaction, finish);
                    socket.send(JSON.stringify(body));
                });
            },
            close: () => socket.close()
        };

        socket.addEventListener('open', () => {
            clearTimeout(timer);
            resolve(transport);
        });
        socket.addEventListener('error', () => {
            clearTimeout(timer);
            reject(new Error('Cannot connect to ' + url));
        });
        socket.addEventListener('close', () => {
            Array.from(pending.values()).forEach((finish) => finish(null, new Error('The connection to Janus is closed')));
            lost();
        });
        socket.addEventListener('message', (event) => {
            let message;
            try {
                message = JSON.parse(event.data);
            } catch (error) {
                return;
            }
            const finish = pending.get(message.transaction);
            if (finish && REPLIES.includes(message.janus)) finish(message);
            else receive(message);
        });
    });
}

function openHttp(url, receive, lost) {
    if (typeof fetch !== 'function') return Promise.reject(new Error('Janus over HTTP needs Node.js 18 or newer'));
    const base = url.replace(/\/+$/, '');
    let open = true;
    let poll = null;

    async function exchange(address, options, controller, milliseconds) {
        const timer = setTimeout(() => controller.abort(), milliseconds);
        try {
            const response = await fetch(address, Object.assign({ signal: controller.signal }, options));
            return await response.json();
        } finally {
            clearTimeout(timer);
        }
    }

    // Events arrive through a long poll.
    async function listen(sessionId) {
        let failures = 0;
        while (open) {
            try {
                poll = new AbortController();
                const events = [].concat(await exchange(base + '/' + sessionId + '?maxev=10', {}, poll, POLL_TIMEOUT));
                if (events.some((event) => event.janus === 'error')) throw new Error('Janus refused the poll');
                failures = 0;
                events.forEach(receive);
            } catch (error) {
                if (!open) return;
                if (++failures >= POLL_FAILURES) return lost();
            }
            await pause(failures ? POLL_PAUSE * 5 : POLL_PAUSE);
        }
    }

    return Promise.resolve({
        request(body) {
            let address = base;
            if (body.session_id) address += '/' + body.session_id;
            if (body.handle_id) address += '/' + body.handle_id;
            return exchange(address, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            }, new AbortController(), REQUEST_TIMEOUT);
        },
        listen,
        close() {
            open = false;
            if (poll) poll.abort();
        }
    });
}

class JanusHandle {
    constructor(session, id, onEvent) {
        this.session = session;
        this.id = id;
        this.onEvent = onEvent;
    }

    // Resolves with the plugin's data for a request that is answered at once, and with null for
    // one that is only acknowledged: its result arrives as an event.
    async send(body, jsep) {
        const request = { janus: 'message', handle_id: this.id, body };
        if (jsep) request.jsep = jsep;
        const reply = await this.session.request(request);
        return reply.plugindata ? reply.plugindata.data : null;
    }

    trickle(candidate) {
        return this.session.request({ janus: 'trickle', handle_id: this.id, candidate });
    }
}

class JanusSession {
    static async connect(url, log) {
        const session = new JanusSession(log);
        const open = /^wss?:/i.test(url) ? openSocket : openHttp;
        session.transport = await open(url, (message) => session.receive(message), () => session.lost());
        try {
            session.id = (await session.request({ janus: 'create' })).data.id;
        } catch (error) {
            session.closed = true;
            session.transport.close();
            throw error;
        }
        session.keepalive = setInterval(() => {
            session.request({ janus: 'keepalive' }).catch((error) => log('Janus keep-alive failed: ' + error.message));
        }, KEEPALIVE_INTERVAL);
        if (session.transport.listen) session.transport.listen(session.id);
        return session;
    }

    constructor(log) {
        this.log = log;
        this.transport = null;
        this.id = null;
        this.handles = new Map();
        this.keepalive = null;
        this.closed = false;
    }

    async request(body) {
        if (this.closed) throw new Error('The Janus session is closed');
        const request = Object.assign({ transaction: crypto.randomBytes(12).toString('hex') },
            this.id ? { session_id: this.id } : {}, body);
        const reply = await this.transport.request(request);
        if (reply.janus === 'error') throw new Error((reply.error && reply.error.reason) || 'Janus reports an error');
        return reply;
    }

    async attach(plugin, opaqueId, onEvent) {
        const reply = await this.request({ janus: 'attach', plugin, opaque_id: opaqueId });
        const handle = new JanusHandle(this, reply.data.id, onEvent);
        this.handles.set(handle.id, handle);
        return handle;
    }

    receive(message) {
        if (message.janus === 'timeout') return this.lost();
        if (message.janus !== 'event' || !message.plugindata) return;
        const handle = this.handles.get(message.sender);
        if (!handle) return;
        try {
            handle.onEvent(message.plugindata.data || {}, message.jsep, handle);
        } catch (error) {
            this.log('Error while handling a Janus event: ' + error.stack);
        }
    }

    lost() {
        // Without a transport the connection never opened; connect() reports that.
        if (this.closed || !this.transport) return;
        this.stop();
        this.transport.close();
        this.log('The Janus session was lost');
    }

    stop() {
        this.closed = true;
        clearInterval(this.keepalive);
    }

    async destroy() {
        if (this.closed) return;
        this.stop();
        try {
            await this.transport.request({ janus: 'destroy', session_id: this.id, transaction: crypto.randomBytes(12).toString('hex') });
        } catch (error) {
            this.log('Cannot close the Janus session: ' + error.message);
        } finally {
            this.transport.close();
        }
    }
}

module.exports = { JanusSession };
