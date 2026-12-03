'use strict';

// Protocol tests that talk to the server the way the shipped clients do.
// Run with "npm test" (Node.js 22 or newer for the built-in WebSocket client).

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const net = require('net');
const path = require('path');
const { createApp } = require('../lib/app');

const ROOT = path.join(__dirname, '..');
const CONFIG = {
    server: { secure: false },
    rooms: { maxClients: 0 },
    stunservers: [{ url: 'stun:stun.example.org:3478' }],
    turnservers: [{ urls: ['turn:turn.example.org:3478'], secret: 'shared', expiry: 600 }]
};

async function startServer(overrides) {
    const errors = [];
    const app = createApp(Object.assign({}, CONFIG, overrides), {
        rootDir: ROOT,
        log: (line) => { if (/Error while/.test(line)) errors.push(line); }
    });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const host = '127.0.0.1:' + app.server.address().port;
    return { app, errors, host, http: 'http://' + host, ws: 'ws://' + host };
}

// Collects packets and hands them out in order.
function inbox() {
    const packets = [];
    const waiting = [];
    return {
        push(packet) {
            const index = waiting.findIndex((w) => w.match(packet));
            if (index >= 0) waiting.splice(index, 1)[0].resolve(packet);
            else packets.push(packet);
        },
        next(match, label) {
            const index = packets.findIndex(match);
            if (index >= 0) return Promise.resolve(packets.splice(index, 1)[0]);
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('No packet: ' + label)), 3000);
                waiting.push({ match, resolve: (packet) => { clearTimeout(timer); resolve(packet); } });
            });
        },
        packets
    };
}

function eventOf(packet) {
    return packet.startsWith('42') ? JSON.parse(packet.slice(2)) : null;
}

function wrap(socket) {
    const received = inbox();
    socket.addEventListener('message', (event) => received.push(event.data));
    const client = {
        socket,
        received,
        send: (packet) => socket.send(packet),
        emit: (...args) => socket.send('42' + JSON.stringify(args)),
        packet: (prefix) => received.next((p) => p.startsWith(prefix), prefix),
        async event(name, match) {
            const packet = await received.next((p) => {
                const event = eventOf(p);
                return !!event && event[0] === name && (!match || match(event[1]));
            }, name);
            return eventOf(packet)[1];
        },
        close() {
            socket.close();
        }
    };
    return client;
}

function opened(socket) {
    return new Promise((resolve, reject) => {
        socket.addEventListener('open', resolve);
        socket.addEventListener('error', () => reject(new Error('WebSocket failed')));
    });
}

// The current C++ client: websocket only, asks for EIO=4, behaves like version 3.
async function cppClient(server) {
    const socket = new WebSocket(server.ws + '/socket.io/?EIO=4&transport=websocket&t=1700000000');
    const client = wrap(socket);
    await opened(socket);
    const handshake = JSON.parse((await client.packet('0')).slice(1));
    assert.ok(handshake.sid && handshake.pingInterval > 0 && handshake.pingTimeout > 0);
    await client.packet('40');
    client.id = (await client.event('loggedin'))[0];
    return client;
}

async function member(server, room, info) {
    const client = await cppClient(server);
    client.emit('setinfo', JSON.stringify(info));
    client.emit('join', room);
    const members = await client.event('roommembers', (d) => d.clients.some((c) => c.name === info.nickName));
    client.id = members.clients.find((c) => c.name === info.nickName).id;
    return client;
}

test('C++ client: login, room, relay, time sync, ping and leave', async (t) => {
    const server = await startServer();
    t.after(() => server.app.close());

    const sender = await member(server, 'room', { nickName: 'sender', nickname: 'sender', mode: 'sender', peerType: 'cpp', vidEncoder: 'h264', vidBitrate: '2M' });
    const receiver = await member(server, 'room', { nickName: 'receiver', mode: 'receiver', peerType: 'cpp' });

    const joined = await sender.event('memberjoined');
    assert.deepStrictEqual(joined, { id: receiver.id, nickName: 'receiver', mode: 'receiver' });
    const members = await sender.event('roommembers', (d) => d.clients.length === 2);
    assert.strictEqual(members.clients[0].name, 'sender');

    // The C++ client sends messages as JSON strings.
    receiver.emit('message', JSON.stringify({ to: sender.id, sid: '42', type: 'offer', roomType: 'video', prefix: 'webkit', payload: { type: 'offer', sdp: 'v=0\r\n' } }));
    const offer = await sender.event('message');
    assert.strictEqual(offer.from, receiver.id);
    assert.strictEqual(offer.fromNickName, 'receiver');
    assert.strictEqual(offer.fromMode, 'receiver');
    assert.strictEqual(offer.fromRoom, 'room');
    assert.strictEqual(offer.sid, '42');
    assert.strictEqual(offer.payload.sdp, 'v=0\r\n');
    sender.emit('message', { to: receiver.id, type: 'answer', payload: { sdp: 'x' } });
    assert.strictEqual((await receiver.event('message')).vidBitrate, '2M');

    sender.emit('time_req', JSON.stringify({ time: '1' }));
    const time = await sender.event('time_resp');
    assert.strictEqual(time.time, '1');
    assert.strictEqual(time.current_room, 'room');
    assert.match(time.sync_time, /^\d{13}$/);

    sender.send('2');
    await sender.packet('3');

    receiver.emit('leave');
    assert.strictEqual((await sender.event('remove')).id, receiver.id);
    assert.strictEqual((await sender.event('memberleaved')).nickName, 'receiver');
    receiver.emit('time_req', '{}');
    await receiver.event('time_resp_not_in_room');

    receiver.close();
    sender.close();
    assert.deepStrictEqual(server.errors, []);
});

test('a dropped connection is reported to the room', async (t) => {
    const server = await startServer();
    t.after(() => server.app.close());
    const first = await member(server, 'r', { nickName: 'first' });
    const second = await member(server, 'r', { nickName: 'second' });
    second.close();
    assert.strictEqual((await first.event('remove')).id, second.id);
    await first.event('memberleaved');
    await first.event('roommembers', (d) => d.clients.length === 1);
    assert.strictEqual(server.app.signaling.peers.size, 1);
    first.close();
});

test('stun and TURN servers are announced with time limited credentials', async (t) => {
    const server = await startServer();
    t.after(() => server.app.close());
    const socket = new WebSocket(server.ws + '/socket.io/?EIO=3&transport=websocket');
    const client = wrap(socket);
    await opened(socket);
    assert.deepStrictEqual(await client.event('stunservers'), CONFIG.stunservers);
    const [turn] = await client.event('turnservers');
    assert.deepStrictEqual(turn.urls, ['turn:turn.example.org:3478']);
    assert.strictEqual(turn.credential, crypto.createHmac('sha1', 'shared').update(turn.username).digest('base64'));
    assert.ok(Number(turn.username) > Date.now() / 1000 + 500);
    const [id, issued] = await client.event('loggedin');
    assert.ok(id && /^\d{13}$/.test(issued));
    client.close();
});

// A member list of the given size as the client is told, by name.
async function membersByName(client, size) {
    client.emit('getroommembers');
    const list = await client.event('roommembers', (d) => d.clients.length === size);
    return Object.fromEntries(list.clients.map((c) => [c.nickName, c]));
}

const NO_TURN = { turn_server: '', turn_user: '', turn_password: '' };

test('C++ clients find TURN settings on members that have none', async (t) => {
    const server = await startServer();
    t.after(() => server.app.close());
    const cpp = await member(server, 'r', Object.assign({ nickName: 'cpp', peerType: 'cpp' }, NO_TURN));
    const web = await member(server, 'r', { nickName: 'web', peerType: 'web' });

    // The C++ client sees the TURN server of the signaling server on the others, in a form it reads.
    const seenByCpp = await membersByName(cpp, 2);
    const [shared] = JSON.parse(seenByCpp.web.turn_server);
    assert.deepStrictEqual(shared.urls, ['turn:turn.example.org:3478']);
    assert.strictEqual(shared.credential, crypto.createHmac('sha1', 'shared').update(shared.username).digest('base64'));
    assert.strictEqual(seenByCpp.cpp.turn_server, '');
    // Browsers get the real settings.
    const seenByWeb = await membersByName(web, 2);
    assert.strictEqual(seenByWeb.cpp.turn_server, '');
    assert.strictEqual(seenByWeb.web.turn_server, undefined);

    // A client with its own TURN server finds that one on members without settings.
    const own = { turn_server: 'turn:own.example.org:3478', turn_user: 'u', turn_password: 'p' };
    const configured = await member(server, 'r', Object.assign({ nickName: 'configured', peerType: 'cpp' }, own));
    const seenByConfigured = await membersByName(configured, 3);
    ['cpp', 'web'].forEach((name) => {
        assert.strictEqual(seenByConfigured[name].turn_server, own.turn_server);
        assert.strictEqual(seenByConfigured[name].turn_user, 'u');
        assert.strictEqual(seenByConfigured[name].turn_password, 'p');
    });
    // Published settings are never replaced.
    const updated = await membersByName(cpp, 3);
    assert.strictEqual(updated.configured.turn_server, own.turn_server);

    // The reply to "join" carries the same.
    const late = await cppClient(server);
    late.emit('setinfo', JSON.stringify(Object.assign({ nickName: 'late', peerType: 'cpp' }, NO_TURN)));
    late.send('420' + JSON.stringify(['join', 'r']));
    const reply = JSON.parse((await late.packet('430')).slice(3))[1].clients;
    assert.match(reply[web.id].turn_server, /turn\.example\.org/);
    assert.strictEqual(reply[configured.id].turn_server, own.turn_server);
    [cpp, web, configured, late].forEach((client) => client.close());
});

test('TURN settings are passed on unchanged if sharing is off or there is no TURN server', async (t) => {
    for (const overrides of [{ turnForSdkClients: false }, { turnservers: [] }]) {
        const server = await startServer(overrides);
        const cpp = await member(server, 'r', Object.assign({ nickName: 'cpp', peerType: 'cpp' }, NO_TURN));
        const web = await member(server, 'r', { nickName: 'web', peerType: 'web' });
        const seen = await membersByName(cpp, 2);
        assert.strictEqual(seen.web.turn_server, undefined);
        cpp.close();
        web.close();
        await server.app.close();
    }
});

test('chosen ids: kept, refused when taken, and usable as address', async (t) => {
    const server = await startServer();
    t.after(() => server.app.close());
    const first = await member(server, 'r', { nickName: 'first', id: 'my-id' });
    assert.strictEqual(first.id, 'my-id');

    const second = await cppClient(server);
    second.emit('setinfo', JSON.stringify({ nickName: 'second', id: 'my-id' }));
    assert.deepStrictEqual(await second.event('loginresult'), { result: 'failed', cause: 'idExists' });
    second.emit('join', 'r');
    second.emit('time_req', '{}');
    await second.event('time_resp_not_in_room');

    second.emit('setinfo', JSON.stringify({ nickName: 'second', id: 'other-id' }));
    second.emit('join', 'r');
    await second.event('roommembers', (d) => d.clients.some((c) => c.id === 'other-id'));
    second.emit('message', JSON.stringify({ to: 'my-id', type: 'candidate', payload: {} }));
    assert.strictEqual((await first.event('message')).from, 'other-id');
    first.close();
    second.close();
});

test('join acknowledgement, create and the room size limit', async (t) => {
    const server = await startServer({ rooms: { maxClients: 1 } });
    t.after(() => server.app.close());
    const first = await cppClient(server);
    first.send('420["join","small"]');
    assert.deepStrictEqual(JSON.parse((await first.packet('430')).slice(3)), [null, { clients: {} }]);
    first.send('421["join","small"]'); // joining again does not count twice
    assert.strictEqual(JSON.parse((await first.packet('431')).slice(3))[0], null);

    const second = await cppClient(server);
    second.send('420["join","small"]');
    assert.deepStrictEqual(JSON.parse((await second.packet('430')).slice(3)), ['full']);
    second.send('421["create","small"]');
    assert.deepStrictEqual(JSON.parse((await second.packet('431')).slice(3)), ['taken']);
    second.send('422["create"]');
    const created = JSON.parse((await second.packet('432')).slice(3));
    assert.strictEqual(created[0], null);
    assert.ok(created[1]);
    first.close();
    second.close();
});

test('legacy C++ client: one polling request, then websocket without a probe', async (t) => {
    const server = await startServer();
    t.after(() => server.app.close());
    const response = await fetch(server.http + '/socket.io/1/?EIO=2&transport=polling');
    const body = Buffer.from(await response.arrayBuffer()).toString('latin1');
    assert.ok(body.endsWith('}'), 'the client needs the open packet to end the response');
    const handshake = JSON.parse(body.slice(body.indexOf('{')));

    const socket = new WebSocket(server.ws + '/socket.io/1/websocket/?EIO=2&transport=websocket&sid=' + handshake.sid);
    const client = wrap(socket);
    await opened(socket);
    client.send('5');
    await client.packet('40');
    await client.event('stunservers');
    assert.strictEqual((await client.event('loggedin'))[0], handshake.sid);
    client.send('2');
    await client.packet('3');
    client.emit('join', 'r');
    await client.event('roommembers');
    client.close();
});

// <length>:<data> text payloads, as used by socket.io-client 1.x with b64.
function splitText(text) {
    const packets = [];
    while (text.length) {
        const colon = text.indexOf(':');
        const length = Number(text.slice(0, colon));
        packets.push(text.substr(colon + 1, length));
        text = text.slice(colon + 1 + length);
    }
    return packets;
}

function splitBinary(buffer) {
    const packets = [];
    let position = 0;
    while (position < buffer.length) {
        assert.strictEqual(buffer[position++], 0);
        let digits = '';
        while (buffer[position] !== 255) digits += buffer[position++];
        position++;
        packets.push(buffer.toString('utf8', position, position + Number(digits)));
        position += Number(digits);
    }
    return packets;
}

function encodeBinary(packet) {
    const data = Buffer.from(packet, 'utf8');
    return Buffer.concat([Buffer.from([0, ...String(data.length).split('').map(Number), 255]), data]);
}

for (const mode of ['binary', 'text']) {
    test('browser client: ' + mode + ' polling, messages in both directions, upgrade', async (t) => {
        const server = await startServer();
        t.after(() => server.app.close());
        const query = '/socket.io/?EIO=3&transport=polling' + (mode === 'text' ? '&b64=1' : '');
        const get = async (suffix) => {
            const response = await fetch(server.http + query + suffix, { headers: { Origin: 'http://page.example' } });
            assert.strictEqual(response.status, 200);
            assert.strictEqual(response.headers.get('access-control-allow-origin'), 'http://page.example');
            const body = Buffer.from(await response.arrayBuffer());
            return mode === 'text' ? splitText(body.toString('utf8')) : splitBinary(body);
        };
        const open = await get('');
        assert.strictEqual(open.length, 1);
        const { sid, upgrades } = JSON.parse(open[0].slice(1));
        assert.deepStrictEqual(upgrades, ['websocket']);

        const first = await get('&sid=' + sid);
        assert.strictEqual(first[0], '40');
        assert.deepStrictEqual(first.slice(1).map((p) => eventOf(p)[0]), ['stunservers', 'turnservers', 'loggedin']);

        const post = async (packet) => {
            let body;
            let type;
            if (mode === 'binary') {
                body = encodeBinary(packet);
                type = 'application/octet-stream';
            } else {
                // The old client UTF-8 encodes each packet before the browser does it again.
                const encoded = Buffer.from(packet, 'utf8').toString('latin1');
                body = encoded.length + ':' + encoded;
                type = 'text/plain;charset=UTF-8';
            }
            const response = await fetch(server.http + query + '&sid=' + sid, { method: 'POST', body, headers: { 'Content-Type': type } });
            assert.strictEqual(await response.text(), 'ok');
        };
        const nickName = 'Zoë Ωmega';
        await post('42' + JSON.stringify(['setinfo', { nickName }]));
        await post('420' + JSON.stringify(['join', 'r']));
        const answers = [];
        while (!answers.some((p) => p.includes('roommembers'))) answers.push(...await get('&sid=' + sid));
        const members = eventOf(answers.find((p) => p.includes('roommembers')))[1];
        assert.strictEqual(members.clients[0].name, nickName);

        // Upgrade while a poll is pending.
        const pending = get('&sid=' + sid);
        const socket = new WebSocket(server.ws + '/socket.io/?EIO=3&transport=websocket&sid=' + sid);
        const client = wrap(socket);
        await opened(socket);
        client.send('2probe');
        await client.packet('3probe');
        assert.deepStrictEqual(await pending, ['6']);
        client.send('5');
        client.emit('getroommembers');
        await client.event('roommembers');
        client.send('2');
        await client.packet('3');
        client.close();
        assert.deepStrictEqual(server.errors, []);
    });
}

test('malformed input does not stop the server', async (t) => {
    const server = await startServer();
    t.after(() => server.app.close());
    const bad = await cppClient(server);
    ['4', '42', '42garbage', '42[', '42{}', '42[1]', '420["join"]', '42/other,["join","r"]', '43', '45', 'zzz']
        .forEach((packet) => bad.send(packet));
    bad.emit('setinfo', '{not json');
    bad.emit('setinfo', 'null');
    bad.emit('setinfo');
    bad.emit('message', '{not json');
    bad.emit('message', null);
    bad.emit('message', { type: 'offer' });
    bad.emit('message', { to: 'janus', type: 'candidate' });
    bad.emit('time_req');
    bad.emit('time_req', 'garbage');
    bad.emit('join', { not: 'a string' });
    bad.emit('trace');
    bad.emit('disconnect');
    bad.emit('connection', {});
    bad.emit('setinfo', '{"__proto__":{"x":1},"nickName":"bad","id":"__proto__"}');
    bad.socket.send(new Uint8Array([1, 2, 3]));
    bad.send('2');
    await bad.packet('3');

    // A frame without a mask must close that connection only.
    await new Promise((resolve) => {
        const raw = net.connect(server.app.server.address().port, '127.0.0.1', () => {
            raw.write('GET /socket.io/?transport=websocket HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\n' +
                'Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
            setTimeout(() => raw.write(Buffer.from([0x81, 0x01, 0x32])), 50);
        });
        raw.on('data', () => {});
        raw.on('error', () => {});
        raw.on('close', resolve);
    });

    for (const url of ['/socket.io/?transport=polling&sid=unknown', '/socket.io/?transport=jsonp', '/socket.io/']) {
        assert.strictEqual((await fetch(server.http + url)).status, 400);
    }
    const good = await member(server, 'r', { nickName: 'good' });
    good.close();
    bad.close();
});

test('pages and assets', async (t) => {
    const server = await startServer();
    t.after(() => server.app.close());
    const page = async (url) => {
        const response = await fetch(server.http + url);
        assert.strictEqual(response.status, 200, url);
        return response.text();
    };
    const title = async (url) => /<title>([^<·]+)/.exec(await page(url))[1].trim();

    assert.strictEqual(await title('/'), 'Medialooks WebRTC 1.0 signaling server');
    assert.strictEqual(await title('/streamer?room=a'), 'Streamer');
    assert.strictEqual(await title('/room/nobody'), 'Viewer');
    assert.strictEqual(await title('/room/nobody?page=duplex'), 'Duplex');
    const peer = await member(server, 'room', { nickName: 'two way', mode: 'any' });
    assert.strictEqual(await title('/room/two%20way'), 'Duplex');
    assert.strictEqual(await title('/room/' + peer.id), 'Duplex');
    peer.close();

    for (const url of ['/ml-assets/app.css', '/ml-assets/ml-socket.js', '/ml-assets/ml-webrtc.js', '/ml-assets/ml-page.js']) {
        assert.ok((await page(url)).length > 100, url);
    }
    // The files of the former SimpleWebRTC pages are gone and must not be answered with a page.
    for (const url of ['/style.css', '/room/js/simplewebrtc.bundle.js', '/jquery.min.js']) {
        assert.strictEqual((await fetch(server.http + url)).status, 404, url);
    }
    // Nothing outside the listed files is reachable.
    for (const url of ['/ml-assets/../../config/development.json', '/config/%2e%2e/server.js', '/..%2f..%2fserver.js']) {
        assert.doesNotMatch(await (await fetch(server.http + url)).text(), /turnservers|createApp/);
    }
    assert.strictEqual((await fetch(server.http + '/favicon.ico')).status, 204);
    assert.strictEqual((await fetch(server.http + '/', { method: 'DELETE' })).status, 405);
});
