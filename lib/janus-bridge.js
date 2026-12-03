'use strict';

// Multicast through a Janus videoroom: a sender with multicastType "janus" publishes into a room
// of a Janus server, and receivers listen to it there. The signaling server talks to Janus; the
// clients only exchange offers, answers and candidates with it.

const crypto = require('crypto');
const { JanusSession } = require('./janus-client');

const PLUGIN = 'janus.plugin.videoroom';
const DEFAULT_VIDEO_BITRATE = 2000000;

function toCandidate(message) {
    if (message.type === 'endOfCandidates') return { completed: true };
    if (message.type !== 'candidate') return null;
    const candidate = message.payload && message.payload.candidate;
    if (!candidate) return null;
    return { candidate: candidate.candidate, sdpMid: candidate.sdpMid, sdpMLineIndex: candidate.sdpMLineIndex };
}

const trimUrl = (url) => String(url).replace(/\/+$/, '');

class JanusBridge {
    constructor(signaling, config, log) {
        this.signaling = signaling;
        this.config = config;
        this.log = log;
    }

    // The server connects only to the Janus servers of its own configuration, never to an address
    // that just a client names. A client can choose among the configured ones.
    serverFor(requested) {
        const urls = (this.config.janusservers || []).map((server) => server && server.url).filter(Boolean);
        if (!urls.length) {
            this.log('A client asks for Janus, but no Janus server is configured');
            return '';
        }
        if (!requested) return urls[0];
        const found = urls.find((url) => trimUrl(url) === trimUrl(requested));
        if (!found) this.log('The Janus server ' + JSON.stringify(requested) + ' is not in the configuration, using ' + urls[0]);
        return found || urls[0];
    }

    state(peer) {
        if (!peer.janus) peer.janus = { joining: false, url: '', room: null, connection: null };
        return peer.janus;
    }

    report(promise) {
        return promise.catch((error) => this.log('Janus: ' + error.message));
    }

    // A peer with multicastType "janus" has joined a room.
    join(peer) {
        const state = this.state(peer);
        state.url = this.serverFor(peer.props.multicastServer);
        const announce = () => this.signaling.notifyRoomMembers(peer.room);
        if (state.url && peer.props.mode === 'sender') this.report(this.connect(peer, '', '', announce));
        else announce();
    }

    // Offer and candidates that a publisher addresses to "janus".
    publisherMessage(peer, message) {
        const publisher = peer.janus && peer.janus.connection && peer.janus.connection.publisher;
        if (!publisher) return;
        if (message.type === 'offer') {
            this.report(publisher.send({ request: 'configure', audio: true, video: true }, message.payload));
        } else {
            const candidate = toCandidate(message);
            if (candidate) this.report(publisher.trickle(candidate));
        }
    }

    // Answer and candidates of a receiver that listens to a Janus feed.
    forwardToFeed(peer, message) {
        const connection = peer.janus && peer.janus.connection;
        const feed = connection && connection.remoteFeed;
        if (!feed) return;
        if (message.type === 'answer') {
            this.report(feed.send({ request: 'start', room: connection.room }, message.payload));
        } else {
            const candidate = toCandidate(message);
            if (candidate) this.report(feed.trickle(candidate));
        }
    }

    // A receiver wants to listen to a publisher.
    listen(peer, targetId, targetName) {
        this.report(this.connect(peer, targetId, targetName));
    }

    async connect(peer, targetId, targetName, announce) {
        const state = this.state(peer);
        const mode = peer.props.mode || '';
        if (state.joining) return;
        if (mode === 'sender') {
            state.room = crypto.randomInt(1, 2 ** 47); // Janus rooms are numbers
        } else if (mode === 'receiver' && targetId) {
            const publisher = this.signaling.peers.get(targetId);
            if (publisher && publisher.janus && publisher.janus.room) state.room = publisher.janus.room;
            if (publisher && publisher.janus && publisher.janus.url) state.url = publisher.janus.url;
        } else {
            return;
        }
        if (!state.url || !state.room) return;

        state.joining = true;
        let waiting = announce; // The room learns about a sender once Janus is ready for it.
        const connection = {
            session: null,
            publisher: null,
            remoteFeed: null,
            privateId: null,
            mode,
            room: state.room,
            userName: peer.props.nickName || '',
            videoCodec: peer.props.vidEncoder,
            videoBitrate: parseInt(peer.props.vidBitrate, 10)
        };
        try {
            connection.session = await JanusSession.connect(state.url, this.log);
            connection.publisher = await connection.session.attach(PLUGIN, peer.id,
                (data, jsep) => this.publisherEvent(peer, connection, targetId, targetName, data, jsep));
            if (waiting) {
                waiting();
                waiting = null;
            }
            this.destroySession(peer);
            if (peer.leaving) return await connection.session.destroy();
            state.connection = connection;
            if (mode === 'sender') await this.createRoom(connection);
            await this.joinRoom(connection);
        } catch (error) {
            if (connection.session && state.connection !== connection) await connection.session.destroy();
            throw error;
        } finally {
            state.joining = false;
            if (waiting) waiting();
        }
    }

    publisherEvent(peer, connection, targetId, targetName, data, jsep) {
        if (data.error) this.log('Janus: ' + data.error);
        if (data.videoroom === 'joined') {
            connection.privateId = data.private_id;
            if (connection.mode === 'sender') {
                peer.emit('loginjanusrequest', peer.id);
            } else {
                const wanted = [targetId, targetName].filter(Boolean).map(String);
                (data.publishers || [])
                    .filter((publisher) => wanted.includes(String(publisher.id)) || wanted.includes(String(publisher.display)))
                    .forEach((publisher) => this.report(this.attachListener(peer, connection, publisher.id, targetId, targetName)));
            }
        } else if (data.videoroom === 'event' && data.unpublished === 'ok') {
            return;
        }
        if (jsep && jsep.type === 'answer') {
            peer.emit('message', {
                from: 'janus',
                fromNickName: 'janus',
                fromMode: 'receiver',
                fromRoom: peer.room,
                prefix: 'webkit',
                roomType: 'video',
                to: peer.id,
                type: 'answer',
                payload: jsep
            });
        }
    }

    async attachListener(peer, connection, feedId, targetId, targetName) {
        const feed = await connection.session.attach(PLUGIN, peer.id, (data, jsep, handle) => {
            if (data.error) this.log('Janus listener: ' + data.error);
            else if (data.videoroom === 'attached') connection.remoteFeed = handle;
            if (jsep && jsep.type === 'offer') {
                peer.emit('message', {
                    from: targetId,
                    fromNickName: targetName,
                    fromRoom: peer.room,
                    prefix: 'webkit',
                    roomType: 'video',
                    to: peer.id,
                    type: 'offer',
                    payload: jsep
                });
            }
        });
        // The plugin answers with an offer.
        await feed.send({ request: 'join', room: connection.room, ptype: 'subscriber', feed: feedId, private_id: connection.privateId });
    }

    async createRoom(connection) {
        const data = await connection.publisher.send({
            request: 'create',
            room: connection.room,
            publishers: 1,
            videocodec: connection.videoCodec || 'vp8',
            bitrate: Number.isNaN(connection.videoBitrate) ? DEFAULT_VIDEO_BITRATE : connection.videoBitrate
        });
        if (data && data.error) this.log('Janus cannot create the room: ' + data.error);
    }

    async joinRoom(connection) {
        if (!/^[a-zA-Z0-9]+$/.test(connection.userName)) {
            this.log('Janus needs a nickname made of letters and digits, got ' + JSON.stringify(connection.userName));
            return;
        }
        await connection.publisher.send({ request: 'join', room: connection.room, ptype: 'publisher', display: connection.userName });
    }

    // A peer has left its room.
    leave(peer) {
        const state = peer.janus;
        if (!state) return;
        this.destroySession(peer);
        if (state.url && state.room && peer.props.mode === 'sender') this.report(this.destroyRoom(state.url, state.room));
    }

    destroySession(peer) {
        const state = peer.janus;
        if (state && state.connection) {
            this.report(state.connection.session.destroy());
            state.connection = null;
        }
    }

    async destroyRoom(url, room) {
        const session = await JanusSession.connect(url, this.log);
        try {
            const handle = await session.attach(PLUGIN, crypto.randomUUID(), () => {});
            const data = await handle.send({ request: 'exists', room });
            if (data && data.exists === true) await handle.send({ request: 'destroy', room });
        } finally {
            await session.destroy();
        }
    }
}

module.exports = { JanusBridge };
