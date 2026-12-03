'use strict';

// Server side of RFC 6455, limited to what the signaling protocol needs:
// text/binary messages, fragmentation, ping/pong and close. No extensions.

const crypto = require('crypto');
const EventEmitter = require('events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP = { CONTINUATION: 0, TEXT: 1, BINARY: 2, CLOSE: 8, PING: 9, PONG: 10 };

class WebSocketConnection extends EventEmitter {
    constructor(socket, options) {
        super();
        this.socket = socket;
        this.maxMessageSize = options.maxMessageSize;
        this.maxQueuedBytes = Math.max(options.maxMessageSize * 4, 16 * 1024 * 1024);
        this.chunks = [];
        this.chunksLength = 0;
        this.bytesNeeded = 2;
        this.fragments = [];
        this.fragmentsLength = 0;
        this.fragmentOpcode = null;
        this.closing = false;
        this.closed = false;

        socket.setNoDelay(true);
        socket.setTimeout(0);
        socket.on('data', (data) => this.receive(data));
        socket.on('end', () => this.destroy());
        socket.on('error', () => this.destroy());
        socket.on('close', () => this.destroy());
    }

    send(data) {
        if (this.closed || this.closing) return;
        if (typeof data === 'string') this.writeFrame(OP.TEXT, Buffer.from(data, 'utf8'));
        else this.writeFrame(OP.BINARY, data);
    }

    close(code) {
        if (this.closed || this.closing) return;
        const payload = Buffer.alloc(2);
        payload.writeUInt16BE(code || 1000, 0);
        this.writeFrame(OP.CLOSE, payload);
        this.closing = true;
        this.socket.end();
        this.closeTimer = setTimeout(() => this.destroy(), 3000);
    }

    destroy() {
        if (this.closed) return;
        this.closed = true;
        clearTimeout(this.closeTimer);
        this.chunks = [];
        this.fragments = [];
        this.socket.destroy();
        this.emit('close');
    }

    writeFrame(opcode, payload) {
        if (this.closed || this.closing || this.socket.destroyed) return;
        const length = payload.length;
        let header;
        if (length < 126) {
            header = Buffer.from([0x80 | opcode, length]);
        } else if (length < 65536) {
            header = Buffer.alloc(4);
            header[0] = 0x80 | opcode;
            header[1] = 126;
            header.writeUInt16BE(length, 2);
        } else {
            header = Buffer.alloc(10);
            header[0] = 0x80 | opcode;
            header[1] = 127;
            header.writeUInt32BE(Math.floor(length / 0x100000000), 2);
            header.writeUInt32BE(length >>> 0, 6);
        }
        this.socket.write(Buffer.concat([header, payload]));
        // A peer that stopped reading must not grow our memory without limit.
        if (this.socket.writableLength > this.maxQueuedBytes) this.destroy();
    }

    receive(data) {
        if (this.closed) return;
        this.chunks.push(data);
        this.chunksLength += data.length;
        while (!this.closed && this.chunksLength >= this.bytesNeeded) {
            const buffer = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.chunksLength);
            this.chunks = [buffer];
            if (!this.parseFrame(buffer)) return;
        }
    }

    // Returns false when more bytes are required or the connection failed.
    parseFrame(buffer) {
        const fin = (buffer[0] & 0x80) !== 0;
        const reserved = buffer[0] & 0x70;
        const opcode = buffer[0] & 0x0f;
        const masked = (buffer[1] & 0x80) !== 0;
        let length = buffer[1] & 0x7f;
        let offset = 2;

        if (length === 126) {
            offset = 4;
            if (buffer.length < offset) return this.need(offset);
            length = buffer.readUInt16BE(2);
        } else if (length === 127) {
            offset = 10;
            if (buffer.length < offset) return this.need(offset);
            length = buffer.readUInt32BE(2) * 0x100000000 + buffer.readUInt32BE(6);
        }

        if (reserved || !masked || (opcode >= 8 && (!fin || length > 125))) return this.fail(1002);
        if (length + this.fragmentsLength > this.maxMessageSize) return this.fail(1009);

        const total = offset + 4 + length;
        if (buffer.length < total) return this.need(total);

        const mask = buffer.subarray(offset, offset + 4);
        const payload = Buffer.from(buffer.subarray(offset + 4, total));
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];

        const rest = buffer.subarray(total);
        this.chunks = rest.length ? [rest] : [];
        this.chunksLength = rest.length;
        this.bytesNeeded = 2;

        this.handleFrame(fin, opcode, payload);
        return !this.closed;
    }

    need(bytes) {
        this.bytesNeeded = bytes;
        return false;
    }

    fail(code) {
        this.close(code);
        this.destroy();
        return false;
    }

    handleFrame(fin, opcode, payload) {
        if (opcode === OP.PING) return this.writeFrame(OP.PONG, payload);
        if (opcode === OP.PONG) return;
        if (opcode === OP.CLOSE) {
            this.close(1000);
            return this.destroy();
        }
        if (opcode === OP.TEXT || opcode === OP.BINARY) {
            if (this.fragmentOpcode !== null) return this.fail(1002);
            this.fragmentOpcode = opcode;
        } else if (opcode !== OP.CONTINUATION || this.fragmentOpcode === null) {
            return this.fail(1002);
        }

        this.fragments.push(payload);
        this.fragmentsLength += payload.length;
        if (!fin) return;

        const message = this.fragments.length === 1 ? this.fragments[0] : Buffer.concat(this.fragments, this.fragmentsLength);
        const isText = this.fragmentOpcode === OP.TEXT;
        this.fragments = [];
        this.fragmentsLength = 0;
        this.fragmentOpcode = null;
        this.emit('message', isText ? message.toString('utf8') : message);
    }
}

function reject(socket, status) {
    socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
}

// Completes the upgrade handshake. Returns null (and answers the client) if the request is invalid.
function accept(req, socket, head, options) {
    const key = req.headers['sec-websocket-key'];
    if (req.method !== 'GET' || String(req.headers.upgrade).toLowerCase() !== 'websocket' || !key) {
        reject(socket, '400 Bad Request');
        return null;
    }
    if (req.headers['sec-websocket-version'] !== '13') {
        reject(socket, '426 Upgrade Required\r\nSec-WebSocket-Version: 13');
        return null;
    }

    const acceptKey = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: ' + acceptKey + '\r\n\r\n');

    const connection = new WebSocketConnection(socket, options);
    // Deliver bytes that arrived with the request once the caller has attached its listeners.
    if (head && head.length) process.nextTick(() => connection.receive(head));
    return connection;
}

module.exports = { accept, reject };
