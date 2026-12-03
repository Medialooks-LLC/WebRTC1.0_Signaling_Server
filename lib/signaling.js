'use strict';

// The signaling protocol of Medialooks WebRTC 1.0 (derived from SignalMaster): rooms, peer
// information and the relay of offers, answers and candidates. The event names, the single
// argument of every event and their order are what the shipped C++ clients rely on.

const crypto = require('crypto');
const ice = require('./ice');
const { JanusBridge } = require('./multicast/janus-bridge');
const { WowzaBridge } = require('./multicast/wowza');

class Peer {
    constructor(socket) {
        this.socket = socket;
        this.id = socket.id;
        this.resources = { screen: false, video: true, audio: false };
        this.props = {};
        this.room = undefined;
        this.invalidId = false;
        this.leaving = false;
    }

    emit(event, data) {
        this.socket.emit(event, data);
    }
}

function isText(value) {
    return typeof value === 'string' && value.length > 0;
}

// The C++ clients send JSON strings, the browser clients send objects.
function parseObject(value) {
    if (typeof value === 'string') {
        try {
            value = JSON.parse(value);
        } catch (error) {
            return null;
        }
    }
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function copyProps(source) {
    const props = {};
    Object.keys(source).forEach((key) => {
        if (key !== '__proto__') props[key] = source[key];
    });
    return props;
}

// A member without TURN settings of its own gets the given ones, if any.
function withTurn(info, turn) {
    return turn && !info.turn_server ? Object.assign({}, info, turn) : info;
}

class Signaling {
    constructor(socketServer, config, log) {
        this.config = config;
        this.log = log;
        this.peers = new Map(); // id -> Peer
        this.rooms = new Map(); // name -> Set of Peer
        this.janus = new JanusBridge(this, config, log);
        this.wowza = new WowzaBridge(this, config, log);
        socketServer.on('connection', (socket) => this.accept(socket));
    }

    accept(socket) {
        const peer = new Peer(socket);
        this.peers.set(peer.id, peer);

        socket.on('nickname', (nickName) => {
            if (!nickName || nickName === peer.props.nickName) return;
            peer.props.nickName = nickName;
            this.log('Client ' + peer.id + ' sets its name to: ' + nickName);
        });
        socket.on('setinfo', (info) => this.setInfo(peer, info));
        socket.on('getroommembers', () => this.notifyRoomMembers(peer.room));
        socket.on('message', (details) => this.relay(peer, details));
        socket.on('shareScreen', () => { peer.resources.screen = true; });
        socket.on('unshareScreen', () => {
            peer.resources.screen = false;
            this.leaveRoom(peer, 'screen');
        });
        socket.on('time_req', (request) => this.timeRequest(peer, request));
        socket.on('join', (name, callback) => this.join(peer, name, callback));
        socket.on('create', (name, callback) => this.create(peer, name, callback));
        socket.on('leave', () => this.leaveRoom(peer));
        socket.on('disconnect', (reason) => this.remove(peer, reason));
        socket.on('trace', (data) => {
            if (data) this.log('trace ' + JSON.stringify([data.type, data.session, data.prefix, data.peer, data.time, data.value]));
        });

        socket.emit('stunservers', ice.stunServers(this.config));
        socket.emit('turnservers', ice.turnServers(this.config, socket.handshake.headers.origin));
        socket.emit('loggedin', [peer.id, String(socket.handshake.issued)]);
        this.log('Client ' + peer.id + ' connected from ' + socket.handshake.address);
    }

    setInfo(peer, info) {
        const props = parseObject(info);
        if (!props) return;
        if (isText(props.strongId)) delete props.strongId;

        // A client may choose its own id, for example to keep it across reconnects.
        peer.invalidId = false;
        if (isText(props.id) && props.id !== peer.id && props.id !== '__proto__') {
            if (this.peers.has(props.id)) {
                peer.invalidId = true;
                peer.emit('loginresult', { result: 'failed', cause: 'idExists' });
            } else {
                this.peers.delete(peer.id);
                peer.id = props.id;
                this.peers.set(peer.id, peer);
            }
        }

        peer.props = copyProps(props);
        this.notifyRoomMembers(peer.room);
        this.log('Client ' + peer.id + ' changed its info (name: ' + (props.nickName || '') + ', mode: ' + (props.mode || '') + ')');
    }

    relay(peer, details) {
        const message = parseObject(details);
        if (!message || !message.to) return;

        if (message.to === 'janus') {
            this.janus.publisherMessage(peer, message);
        } else if (message.type === 'januslistner') {
            this.janus.listen(peer, message.to, message.toName);
        } else if (peer.props.multicastType === 'wowza' && message.payload && message.payload.type === 'offer') {
            this.wowza.offer(peer, message.payload);
        }
        if (message.to !== 'janus') this.janus.forwardToFeed(peer, message);

        const target = this.peers.get(message.to);
        if (!target) return;
        Object.assign(message, {
            from: peer.id,
            fromNickName: peer.props.nickName,
            fromMode: peer.props.mode,
            fromRoom: peer.room,
            vidEncoder: peer.props.vidEncoder,
            audEncoder: peer.props.audEncoder,
            vidBitrate: peer.props.vidBitrate,
            audBitrate: peer.props.audBitrate
        });
        target.emit('message', message);
        if (message.type === 'offer' || message.type === 'answer') {
            this.log('Client ' + peer.id + ' sends ' + message.type + ' to ' + target.id);
        }
    }

    timeRequest(peer, request) {
        const info = parseObject(request) || {};
        info.sync_time = String(Date.now()); // milliseconds since 1970-01-01
        if (peer.room) info.current_room = peer.room;
        const members = this.rooms.get(peer.room);
        peer.emit(members && members.has(peer) ? 'time_resp' : 'time_resp_not_in_room', info);
    }

    join(peer, name, callback) {
        if (!isText(name)) return;
        const reply = typeof callback === 'function' ? callback : () => {};
        const maxClients = this.config.rooms && this.config.rooms.maxClients;
        if (maxClients > 0) {
            const members = this.rooms.get(name);
            const others = members ? members.size - (members.has(peer) ? 1 : 0) : 0;
            if (others >= maxClients) return reply('full');
        }
        if (peer.room !== name) this.leaveRoom(peer);
        if (peer.invalidId) return;

        peer.props.nickName = peer.props.nickName || '';
        peer.props.mode = peer.props.mode || '';
        peer.leaving = false;
        reply(null, this.describeRoom(name, peer));
        this.broadcast(name, 'memberjoined', { id: peer.id, nickName: peer.props.nickName, mode: peer.props.mode });

        if (!this.rooms.has(name)) this.rooms.set(name, new Set());
        this.rooms.get(name).add(peer);
        peer.room = name;
        this.log('Client ' + peer.id + ' joins room: ' + name);

        // Both bridges announce the room members themselves, once their server is ready.
        if (peer.props.multicastType === 'janus') this.janus.join(peer);
        else if (peer.props.multicastType === 'wowza') this.wowza.join(peer);
        else this.notifyRoomMembers(name);
    }

    create(peer, name, callback) {
        if (typeof name === 'function') {
            callback = name;
            name = undefined;
        }
        const reply = typeof callback === 'function' ? callback : () => {};
        if (!isText(name)) name = crypto.randomUUID();
        if (this.rooms.has(name)) return reply('taken');
        this.join(peer, name);
        reply(null, name);
    }

    // With a type only that stream is removed; without one the peer leaves its room.
    leaveRoom(peer, type) {
        const name = peer.room;
        if (!name) return;
        this.broadcast(name, 'remove', { id: peer.id, type });
        if (type) return;

        peer.leaving = true;
        const members = this.rooms.get(name);
        if (members) {
            members.delete(peer);
            if (!members.size) this.rooms.delete(name);
        }
        peer.room = undefined;
        this.broadcast(name, 'memberleaved', { id: peer.id, nickName: peer.props.nickName, mode: peer.props.mode });
        this.notifyRoomMembers(name);
        this.janus.leave(peer);
        this.wowza.leave(peer);
        this.log('Client ' + peer.id + ' leaves room: ' + name);
    }

    remove(peer, reason) {
        if (this.peers.get(peer.id) === peer) this.peers.delete(peer.id);
        this.leaveRoom(peer);
        this.log('Client ' + peer.id + ' disconnected (' + reason + ')');
    }

    // A peer of a room addressed by id or by nickname.
    findPeer(room, idOrName) {
        const byId = this.peers.get(idOrName);
        if (byId) return byId;
        return Array.from(this.rooms.get(room) || [])
            .find((peer) => peer.props.nickName === idOrName);
    }

    turnFor(recipient) {
        return ice.turnForSdkClient(this.config, recipient.props, recipient.socket.handshake.headers.origin);
    }

    describeRoom(name, recipient) {
        const clients = {};
        const turn = this.turnFor(recipient);
        (this.rooms.get(name) || []).forEach((peer) => {
            const info = Object.assign({}, peer.resources, peer.props);
            if ('id' in info) info.id = peer.id;
            clients[peer.id] = withTurn(info, peer === recipient ? null : turn);
        });
        return { clients };
    }

    notifyRoomMembers(name) {
        const members = this.rooms.get(name);
        if (!members) return;
        const clients = Array.from(members, (peer) => {
            const info = Object.assign({ id: peer.id }, peer.props);
            // Older clients read "name".
            Object.keys(peer.props).forEach((key) => {
                if (key === 'nickName' || key === 'nickname') info.name = peer.props[key];
            });
            info.id = peer.id;
            return info;
        });
        members.forEach((recipient) => {
            const turn = this.turnFor(recipient);
            recipient.emit('roommembers', {
                clients: clients.map((info) => withTurn(info, info.id === recipient.id ? null : turn))
            });
        });
    }

    broadcast(name, event, data) {
        (this.rooms.get(name) || []).forEach((peer) => peer.emit(event, data));
    }
}

module.exports = { Signaling };
