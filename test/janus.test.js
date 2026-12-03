'use strict';

// Multicast through Janus. A stand-in answers like the videoroom plugin of a Janus server, over
// WebSocket and over HTTP, and records what the signaling server asks of it.

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const path = require('path');
const { createApp } = require('../lib/app');
const websocket = require('../lib/websocket');

const ROOT = path.join(__dirname, '..');

function waiter() {
    const items = [];
    const waiting = [];
    return {
        push(item) {
            const index = waiting.findIndex((w) => w.match(item));
            if (index >= 0) waiting.splice(index, 1)[0].resolve(item);
            else items.push(item);
        },
        next(match, label) {
            const index = items.findIndex(match);
            if (index >= 0) return Promise.resolve(items.splice(index, 1)[0]);
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('Timed out: ' + label)), 4000);
                waiting.push({ match, resolve: (item) => { clearTimeout(timer); resolve(item); } });
            });
        }
    };
}

// The protocol of Janus, independent of the transport. "push" delivers an event to the session.
function videoRoom() {
    const requests = waiter();
    const rooms = new Map(); // number -> publishers
    const sessions = new Set();
    let nextId = 1000;
    function answer(request, push) {
        requests.push(request);
        const transaction = request.transaction;
        const success = (extra) => Object.assign({ janus: 'success', transaction }, extra);
        const ack = { janus: 'ack', transaction };
        if (request.janus === 'create') {
            sessions.add(++nextId);
            return success({ data: { id: nextId } });
        }
        if (request.janus === 'attach') return success({ data: { id: ++nextId } });
        if (request.janus === 'destroy') {
            sessions.delete(request.session_id);
            return success({});
        }
        if (request.janus !== 'message') return ack;
        const body = request.body;
        const now = (data) => success({ sender: request.handle_id, plugindata: { data } });
        const later = (data, jsep) => {
            setTimeout(() => push({ janus: 'event', transaction, sender: request.handle_id, plugindata: { data }, jsep }), 20);
            return ack;
        };
        if (body.request === 'create') {
            rooms.set(body.room, []);
            return now({ videoroom: 'created', room: body.room });
        }
        if (body.request === 'exists') return now({ videoroom: 'success', exists: rooms.has(body.room) });
        if (body.request === 'destroy') {
            rooms.delete(body.room);
            return now({ videoroom: 'destroyed' });
        }
        if (body.request === 'join' && body.ptype === 'publisher') {
            const publishers = rooms.get(body.room).slice();
            rooms.get(body.room).push({ id: ++nextId, display: body.display });
            return later({ videoroom: 'joined', private_id: 77, publishers });
        }
        if (body.request === 'join') return later({ videoroom: 'attached' }, { type: 'offer', sdp: 'janus offer' });
        if (body.request === 'configure') return later({ videoroom: 'event', configured: 'ok' }, { type: 'answer', sdp: 'janus answer' });
        return later({ videoroom: 'event' });
    }
    return { answer, requests, rooms, sessions };
}

async function listen(server) {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return '127.0.0.1:' + server.address().port;
}

async function socketJanus() {
    const room = videoRoom();
    const server = http.createServer();
    const connections = [];
    server.on('upgrade', (request, socket, head) => {
        assert.strictEqual(request.headers['sec-websocket-protocol'], 'janus-protocol');
        const write = socket.write.bind(socket);
        socket.write = (data) => {
            socket.write = write;
            return write(String(data).replace('\r\n\r\n', '\r\nSec-WebSocket-Protocol: janus-protocol\r\n\r\n'));
        };
        const connection = websocket.accept(request, socket, head, { maxMessageSize: 1 << 20 });
        connections.push(connection);
        const push = (message) => connection.send(JSON.stringify(message));
        connection.on('message', (data) => push(room.answer(JSON.parse(data), push)));
    });
    const url = 'ws://' + await listen(server);
    const close = () => {
        connections.forEach((connection) => connection.destroy());
        server.close();
    };
    return Object.assign(room, { url, close });
}

async function restJanus() {
    const room = videoRoom();
    const queues = new Map(); // session -> events not yet polled
    const server = http.createServer((request, response) => {
        const [, , session, handle] = request.url.split('?')[0].split('/').map((part, i) => (i > 1 ? Number(part) : part));
        const reply = (body) => response.end(JSON.stringify(body));
        if (request.method === 'GET') {
            return setTimeout(() => {
                const events = (queues.get(session) || []).splice(0);
                reply(events.length ? events : [{ janus: 'keepalive' }]);
            }, 30);
        }
        let text = '';
        request.on('data', (data) => { text += data; });
        request.on('end', () => {
            const body = Object.assign(JSON.parse(text), session ? { session_id: session } : {}, handle ? { handle_id: handle } : {});
            reply(room.answer(body, (event) => {
                if (!queues.has(session)) queues.set(session, []);
                queues.get(session).push(event);
            }));
        });
    });
    const url = 'http://' + await listen(server) + '/janus';
    return Object.assign(room, { url, close: () => { server.closeAllConnections(); server.close(); } });
}

async function signalingServer(janusservers) {
    const lines = [];
    const app = createApp({ server: { secure: false }, rooms: {}, stunservers: [], turnservers: [], janusservers },
        { rootDir: ROOT, log: (line) => lines.push(line) });
    return { app, lines, ws: 'ws://' + await listen(app.server) };
}

// A member of a room that talks the way the C++ client does.
async function member(signaling, room, info) {
    const socket = new WebSocket(signaling.ws + '/socket.io/?EIO=3&transport=websocket');
    const events = waiter();
    socket.addEventListener('message', (event) => {
        if (event.data.startsWith('42')) events.push(JSON.parse(event.data.slice(2)));
    });
    const event = async (name, match) => (await events.next((e) => e[0] === name && (!match || match(e[1])), name))[1];
    const emit = (...args) => socket.send('42' + JSON.stringify(args));
    const id = (await event('loggedin'))[0];
    emit('setinfo', JSON.stringify(info));
    emit('join', room);
    return { id, event, emit, close: () => socket.close() };
}

for (const [transport, start] of [['WebSocket', socketJanus], ['HTTP', restJanus]]) {
    test('Janus over ' + transport + ': publish, listen and clean up', async (t) => {
        const janus = await start();
        const signaling = await signalingServer([{ url: janus.url }]);
        t.after(async () => {
            await signaling.app.close();
            janus.close();
        });
        const asked = (label, match) => janus.requests.next(match, label);
        const body = (name) => asked(name, (r) => r.janus === 'message' && r.body.request === name);

        const sender = await member(signaling, 'r', {
            nickName: 'cam1', mode: 'sender', multicastType: 'janus', multicastServer: janus.url, vidEncoder: 'h264', vidBitrate: '1500000'
        });
        const created = (await body('create')).body;
        assert.strictEqual(created.videocodec, 'h264');
        assert.strictEqual(created.bitrate, 1500000);
        await sender.event('loginjanusrequest');
        assert.strictEqual(janus.rooms.get(created.room)[0].display, 'cam1');

        sender.emit('message', JSON.stringify({ to: 'janus', type: 'offer', payload: { type: 'offer', sdp: 'sender offer' } }));
        assert.strictEqual((await body('configure')).jsep.sdp, 'sender offer');
        const answer = await sender.event('message');
        assert.strictEqual(answer.from, 'janus');
        assert.strictEqual(answer.payload.sdp, 'janus answer');
        sender.emit('message', { to: 'janus', type: 'candidate', payload: { candidate: { candidate: 'c1', sdpMid: '0', sdpMLineIndex: 0 } } });
        assert.strictEqual((await asked('candidate', (r) => r.janus === 'trickle')).candidate.candidate, 'c1');

        const receiver = await member(signaling, 'r', { nickName: 'viewer1', mode: 'receiver' });
        await receiver.event('roommembers', (d) => d.clients.length === 2);
        receiver.emit('message', { to: sender.id, toName: 'cam1', type: 'januslistner' });
        const subscribe = (await asked('subscribe', (r) => r.janus === 'message' && r.body.ptype === 'subscriber')).body;
        assert.strictEqual(subscribe.room, created.room);
        assert.strictEqual(subscribe.private_id, 77);
        const offer = await receiver.event('message', (m) => m.type === 'offer');
        assert.strictEqual(offer.from, sender.id);
        assert.strictEqual(offer.payload.sdp, 'janus offer');
        receiver.emit('message', { to: sender.id, type: 'answer', payload: { type: 'answer', sdp: 'viewer answer' } });
        assert.strictEqual((await body('start')).jsep.sdp, 'viewer answer');

        receiver.close();
        sender.close();
        assert.strictEqual((await body('destroy')).body.room, created.room);
        for (let i = 0; i < 100 && janus.sessions.size; i++) await new Promise((resolve) => setTimeout(resolve, 20));
        assert.strictEqual(janus.sessions.size, 0, 'every session is closed');
        assert.deepStrictEqual(signaling.lines.filter((line) => /^Janus|Error while/.test(line)), []);
    });
}

test('only configured Janus servers are contacted', async (t) => {
    const configured = await socketJanus();
    const foreign = await socketJanus();
    const signaling = await signalingServer([{ url: configured.url }]);
    const without = await signalingServer([]);
    t.after(async () => {
        await signaling.app.close();
        await without.app.close();
        configured.close();
        foreign.close();
    });
    const info = { nickName: 'cam1', mode: 'sender', multicastType: 'janus', multicastServer: foreign.url };

    const sender = await member(signaling, 'r', info);
    await sender.event('loginjanusrequest');
    assert.ok(signaling.lines.some((line) => /not in the configuration/.test(line)));

    // Without a configured server the sender is a normal member of its room.
    const plain = await member(without, 'r', info);
    await plain.event('roommembers');
    assert.ok(without.lines.some((line) => /no Janus server is configured/.test(line)));
    await assert.rejects(foreign.requests.next(() => true, 'nothing'), /Timed out/);
    sender.close();
    plain.close();
});

test('an unreachable Janus server does not keep the room from learning about a sender', async (t) => {
    const signaling = await signalingServer([{ url: 'ws://127.0.0.1:1' }]);
    t.after(() => signaling.app.close());
    const sender = await member(signaling, 'r', { nickName: 'cam1', mode: 'sender', multicastType: 'janus' });
    await sender.event('roommembers');
    for (let i = 0; i < 100 && !signaling.lines.some((line) => /^Janus: Cannot connect/.test(line)); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(signaling.lines.some((line) => /^Janus: Cannot connect/.test(line)), signaling.lines.join('\n'));
    sender.close();
});
