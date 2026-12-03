'use strict';

// The subset of Socket.IO (Engine.IO protocol 3) that WebRTC 1.0 signaling clients use.
// It replaces socket.io 1.3.7 and has to keep serving these clients unchanged:
//  - current C++ client: websocket only; it asks for "EIO=4" but behaves like protocol 3
//    (it sends the pings and waits for the server to open the "/" namespace);
//  - legacy C++ client: one polling handshake, then websocket and "5" without a probe;
//  - SimpleWebRTC pages (socket.io-client 1.x): polling first, then a websocket upgrade.
// The EIO query value is therefore ignored, as socket.io 1.3.7 did.

const crypto = require('crypto');
const EventEmitter = require('events');
const websocket = require('./websocket');

const ENGINE = { OPEN: '0', CLOSE: '1', PING: '2', PONG: '3', MESSAGE: '4', UPGRADE: '5', NOOP: '6' };
const SOCKET = { CONNECT: '0', DISCONNECT: '1', EVENT: '2', ACK: '3' };
const RESERVED_EVENTS = ['connect', 'connection', 'disconnect', 'error'];
const MAX_QUEUED_PACKETS = 2000;

class ClientSocket {
    constructor(server, request, query, transport) {
        this.server = server;
        this.id = crypto.randomBytes(15).toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
        this.handshake = {
            headers: request.headers,
            address: request.socket.remoteAddress,
            query: Object.fromEntries(query),
            issued: Date.now()
        };
        this.transport = transport;
        this.connection = null;
        this.probe = null;
        this.poll = null;
        this.queue = [];
        this.handlers = new Map();
        this.closed = false;
        this.resetPingTimer();
    }

    on(event, handler) {
        this.handlers.set(event, handler);
    }

    emit(event, ...args) {
        this.sendPacket(ENGINE.MESSAGE + SOCKET.EVENT + JSON.stringify([event, ...args]));
    }

    disconnect() {
        this.sendPacket(ENGINE.MESSAGE + SOCKET.DISCONNECT);
        this.close('server namespace disconnect');
    }

    dispatch(event, args) {
        const handler = this.handlers.get(event);
        if (!handler) return;
        // One malformed message must never take the server down.
        try {
            handler(...args);
        } catch (error) {
            this.server.log('Error while handling "' + event + '" from ' + this.id + ': ' + (error.stack || error));
        }
    }

    sendPacket(packet) {
        if (this.closed) return;
        this.queue.push(packet);
        if (this.queue.length > MAX_QUEUED_PACKETS) return this.close('send queue overflow');
        this.flush();
    }

    flush() {
        if (!this.queue.length) return;
        if (this.transport === 'websocket') {
            if (!this.connection) return;
            const packets = this.queue.splice(0);
            packets.forEach((packet) => this.connection.send(packet));
        } else if (this.poll) {
            this.finishPoll(this.queue.splice(0));
        }
    }

    finishPoll(packets) {
        const poll = this.poll;
        if (!poll) return;
        this.poll = null;
        sendPayload(poll.request, poll.response, packets, poll.binary);
    }

    addPoll(request, response, binary) {
        if (this.transport !== 'polling' || this.poll) {
            sendError(request, response, 3, 'Bad request');
            return this.close('transport error');
        }
        const poll = { request, response, binary };
        this.poll = poll;
        response.on('close', () => {
            if (this.poll === poll) {
                this.poll = null;
                this.close('transport close');
            }
        });
        this.flush();
        // While a websocket probe is running the client waits for this poll to end.
        if (this.probe && this.poll) this.finishPoll([ENGINE.NOOP]);
    }

    attachWebSocket(connection) {
        this.connection = connection;
        connection.on('message', (data) => {
            if (typeof data === 'string') this.receivePacket(data);
            else this.resetPingTimer(); // binary attachments are not part of this protocol
        });
        connection.on('close', () => this.close('transport close'));
    }

    // Move a polling session to websocket.
    upgrade(connection) {
        if (this.probe) this.probe.destroy();
        this.probe = connection;
        let upgraded = false;
        connection.on('message', (data) => {
            if (typeof data !== 'string') return;
            if (upgraded) return this.receivePacket(data);
            if (data === ENGINE.PING + 'probe') {
                this.resetPingTimer();
                connection.send(ENGINE.PONG + 'probe');
                this.finishPoll([ENGINE.NOOP]);
            } else if (data.charAt(0) === ENGINE.UPGRADE) {
                upgraded = true;
                this.probe = null;
                this.transport = 'websocket';
                this.connection = connection;
                this.finishPoll([ENGINE.NOOP]);
                this.resetPingTimer();
                this.flush();
            } else {
                connection.close(1002);
            }
        });
        connection.on('close', () => {
            if (upgraded) this.close('transport close');
            else if (this.probe === connection) this.probe = null;
        });
    }

    resetPingTimer() {
        clearTimeout(this.pingTimer);
        this.pingTimer = setTimeout(() => this.close('ping timeout'), this.server.pingInterval + this.server.pingTimeout);
    }

    receivePacket(packet) {
        if (this.closed) return;
        this.resetPingTimer();
        const type = packet.charAt(0);
        if (type === ENGINE.PING) this.sendPacket(ENGINE.PONG + packet.slice(1));
        else if (type === ENGINE.MESSAGE) this.receiveMessage(packet.slice(1));
        else if (type === ENGINE.CLOSE) this.close('transport close');
    }

    receiveMessage(message) {
        const type = message.charAt(0);
        if (type === SOCKET.DISCONNECT) return this.close('client namespace disconnect');
        // A repeated CONNECT for "/" needs no answer; binary events are ignored.
        if (type !== SOCKET.EVENT) return;

        let position = 1;
        if (message.charAt(position) === '/') {
            const comma = message.indexOf(',', position);
            if (comma < 0 || message.slice(position, comma) !== '/') return;
            position = comma + 1;
        }
        const idStart = position;
        while (message.charAt(position) >= '0' && message.charAt(position) <= '9') position++;
        const ackId = message.slice(idStart, position);

        let data;
        try {
            data = JSON.parse(message.slice(position));
        } catch (error) {
            return;
        }
        if (!Array.isArray(data) || typeof data[0] !== 'string' || RESERVED_EVENTS.includes(data[0])) return;

        const args = data.slice(1);
        if (ackId) {
            let answered = false;
            args.push((...result) => {
                if (answered) return;
                answered = true;
                this.sendPacket(ENGINE.MESSAGE + SOCKET.ACK + ackId + JSON.stringify(result));
            });
        }
        this.dispatch(data[0], args);
    }

    close(reason) {
        if (this.closed) return;
        this.closed = true;
        clearTimeout(this.pingTimer);
        this.server.sockets.delete(this.id);
        this.finishPoll([ENGINE.CLOSE]);
        if (this.probe) this.probe.destroy();
        if (this.connection) this.connection.close(1000);
        this.queue = [];
        this.dispatch('disconnect', [reason]);
    }
}

class SocketServer extends EventEmitter {
    constructor(options) {
        super();
        this.pingInterval = options.pingInterval || 25000;
        this.pingTimeout = options.pingTimeout || 60000;
        this.maxMessageSize = options.maxMessageSize || 5 * 1024 * 1024;
        this.log = options.log || console.log;
        this.sockets = new Map();
    }

    // Both "/socket.io/?..." and the legacy client's "/socket.io/1/websocket/?..." belong here.
    matches(pathname) {
        return pathname === '/socket.io' || pathname.startsWith('/socket.io/');
    }

    createSocket(request, query, transport) {
        const socket = new ClientSocket(this, request, query, transport);
        this.sockets.set(socket.id, socket);
        return socket;
    }

    openPacket(socket, upgrades) {
        return ENGINE.OPEN + JSON.stringify({
            sid: socket.id,
            upgrades,
            pingInterval: this.pingInterval,
            pingTimeout: this.pingTimeout
        });
    }

    // Opens the "/" namespace and hands the socket to the application.
    start(socket) {
        socket.sendPacket(ENGINE.MESSAGE + SOCKET.CONNECT);
        try {
            this.emit('connection', socket);
        } catch (error) {
            this.log('Error while accepting ' + socket.id + ': ' + (error.stack || error));
            socket.close('server error');
        }
    }

    handleRequest(request, response, url) {
        setCorsHeaders(request, response);
        if (request.method === 'OPTIONS') {
            response.writeHead(200, { 'Access-Control-Allow-Headers': 'Content-Type', 'Content-Length': 0 });
            return response.end();
        }
        const query = url.searchParams;
        if (query.get('transport') !== 'polling' || query.has('j')) return sendError(request, response, 0, 'Transport unknown');

        const sid = query.get('sid');
        const binary = !query.get('b64');
        if (!sid) {
            if (request.method !== 'GET') return sendError(request, response, 2, 'Bad handshake method');
            const socket = this.createSocket(request, query, 'polling');
            // The legacy C++ client requires a first response that ends with the open packet.
            sendPayload(request, response, [this.openPacket(socket, ['websocket'])], binary);
            return this.start(socket);
        }

        const socket = this.sockets.get(sid);
        if (!socket) return sendError(request, response, 1, 'Session ID unknown');
        if (request.method === 'GET') return socket.addPoll(request, response, binary);
        if (request.method !== 'POST') return sendError(request, response, 3, 'Bad request');
        this.readPackets(request, response, socket);
    }

    readPackets(request, response, socket) {
        const chunks = [];
        let length = 0;
        request.on('data', (chunk) => {
            length += chunk.length;
            if (length > this.maxMessageSize) request.destroy();
            else chunks.push(chunk);
        });
        request.on('end', () => {
            let packets;
            try {
                packets = decodePayload(Buffer.concat(chunks, length), request.headers['content-type']);
            } catch (error) {
                sendError(request, response, 3, 'Bad request');
                return socket.close('parse error');
            }
            response.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': 2 });
            response.end('ok');
            packets.forEach((packet) => socket.receivePacket(packet));
        });
    }

    handleUpgrade(request, tcpSocket, head, url) {
        const query = url.searchParams;
        const transport = query.get('transport');
        if (transport && transport !== 'websocket') return websocket.reject(tcpSocket, '400 Bad Request');

        const sid = query.get('sid');
        const existing = sid ? this.sockets.get(sid) : null;
        if (sid && (!existing || existing.transport !== 'polling')) return websocket.reject(tcpSocket, '400 Bad Request');

        const connection = websocket.accept(request, tcpSocket, head, { maxMessageSize: this.maxMessageSize });
        if (!connection) return;
        if (existing) return existing.upgrade(connection);

        const socket = this.createSocket(request, query, 'websocket');
        socket.attachWebSocket(connection);
        connection.send(this.openPacket(socket, []));
        this.start(socket);
    }

    close() {
        Array.from(this.sockets.values()).forEach((socket) => socket.close('server shutting down'));
    }
}

function setCorsHeaders(request, response) {
    const origin = request.headers.origin;
    if (origin) {
        response.setHeader('Access-Control-Allow-Origin', origin);
        response.setHeader('Access-Control-Allow-Credentials', 'true');
    } else {
        response.setHeader('Access-Control-Allow-Origin', '*');
    }
    response.setHeader('Cache-Control', 'no-store');
}

function sendError(request, response, code, message) {
    const body = JSON.stringify({ code, message });
    response.writeHead(400, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    response.end(body);
}

function sendPayload(request, response, packets, binary) {
    const body = binary ? encodeBinaryPayload(packets) : Buffer.from(encodeTextPayload(packets), 'utf8');
    response.writeHead(200, {
        'Content-Type': binary ? 'application/octet-stream' : 'text/plain; charset=UTF-8',
        'Content-Length': body.length
    });
    response.end(body);
}

// <0><length digits as bytes><255><utf-8 data>, one entry per packet
function encodeBinaryPayload(packets) {
    const parts = [];
    packets.forEach((packet) => {
        const data = Buffer.from(packet, 'utf8');
        const digits = String(data.length).split('').map(Number);
        parts.push(Buffer.from([0, ...digits, 255]), data);
    });
    return Buffer.concat(parts);
}

// <length>:<data>. Non-ASCII characters only occur inside JSON strings, so escaping them
// keeps the payload valid for clients with either way of decoding text.
function encodeTextPayload(packets) {
    return packets.map((packet) => {
        const ascii = packet.replace(/[\u0080-￿]/g, (c) => '\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4));
        return ascii.length + ':' + ascii;
    }).join('');
}

function decodePayload(body, contentType) {
    const packets = [];
    if (/application\/octet-stream/i.test(contentType || '')) {
        let position = 0;
        while (position < body.length) {
            const isText = body[position++] === 0;
            let digits = '';
            while (position < body.length && body[position] !== 255 && digits.length <= 10) digits += body[position++];
            if (body[position++] !== 255 || !/^\d{1,10}$/.test(digits)) throw new Error('Bad payload');
            const end = position + Number(digits);
            if (end > body.length) throw new Error('Bad payload');
            if (isText) packets.push(body.toString('utf8', position, end));
            position = end;
        }
        return packets;
    }

    const text = body.toString('utf8');
    let position = 0;
    while (position < text.length) {
        const colon = text.indexOf(':', position);
        const digits = colon < 0 ? '' : text.slice(position, colon);
        if (!/^\d{1,10}$/.test(digits)) throw new Error('Bad payload');
        const packet = text.substr(colon + 1, Number(digits));
        if (packet.length !== Number(digits)) throw new Error('Bad payload');
        position = colon + 1 + packet.length;
        if (packet.charAt(0) !== 'b') packets.push(decodeUtf8Characters(packet));
    }
    return packets;
}

// socket.io-client 1.x UTF-8 encodes polling packets before the browser encodes them again.
function decodeUtf8Characters(text) {
    if (!/[\u0080-ÿ]/.test(text) || /[^\u0000-ÿ]/.test(text)) return text;
    const decoded = Buffer.from(text, 'latin1').toString('utf8');
    return decoded.includes('�') ? text : decoded;
}

module.exports = { SocketServer };
