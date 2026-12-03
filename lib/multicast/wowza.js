'use strict';

// Optional bridge that publishes "wowza" multicast senders into a Wowza Streaming Engine
// WebRTC application: the sender's offer goes to Wowza, and Wowza's answer and candidates
// come back as messages from the pseudo peer "wowza".

// Node.js 22 and newer has WebSocket built in; older versions need the "websocket" package.
function webSocketClass() {
    if (typeof globalThis.WebSocket === 'function') return globalThis.WebSocket;
    return require('websocket').w3cwebsocket;
}

class WowzaBridge {
    constructor(signaling, config, log) {
        this.signaling = signaling;
        this.config = config;
        this.log = log;
    }

    // A peer with multicastType "wowza" has joined a room.
    join(peer) {
        this.leave(peer);
        const servers = this.config.wowzaservers;
        const url = peer.props.multicastServer || (servers && servers[0] && servers[0].url);
        if (!url) return this.signaling.notifyRoomMembers(peer.room);

        let socket;
        try {
            const WebSocket = webSocketClass();
            socket = new WebSocket(url);
        } catch (error) {
            this.log('Cannot connect to Wowza at ' + url + ': ' + error.message.split('\n')[0]);
            return this.signaling.notifyRoomMembers(peer.room);
        }
        peer.wowza = socket;
        socket.onopen = () => this.signaling.notifyRoomMembers(peer.room);
        socket.onmessage = (event) => this.receive(peer, socket, event.data);
        socket.onerror = () => this.log('Wowza connection error: ' + url);
    }

    receive(peer, socket, data) {
        let message;
        try {
            message = JSON.parse(data);
        } catch (error) {
            return;
        }
        if (!message || Number(message.status) !== 200) {
            this.log('Wowza rejected the offer of ' + peer.id + ': ' + data);
            socket.close();
            return;
        }
        if (message.sdp !== undefined) this.reply(peer, 'answer', message.sdp);
        Object.values(message.iceCandidates || {})
            .forEach((candidate) => this.reply(peer, 'candidate', { candidate }));
    }

    reply(peer, type, payload) {
        peer.emit('message', {
            from: 'wowza',
            fromNickName: 'wowza',
            fromMode: 'receiver',
            fromRoom: peer.room,
            prefix: 'webkit',
            roomType: 'video',
            to: peer.id,
            type,
            payload
        });
    }

    offer(peer, sdp) {
        const socket = peer.wowza;
        if (!socket || socket.readyState !== 1) return;
        socket.send(JSON.stringify({
            direction: 'publish',
            command: 'sendOffer',
            streamInfo: { applicationName: 'webrtc', streamName: peer.props.nickName, sessionId: '[empty]' },
            sdp,
            userData: { param1: 'value1' }
        }));
    }

    leave(peer) {
        if (peer.wowza) peer.wowza.close();
        peer.wowza = null;
    }
}

module.exports = { WowzaBridge };
