'use strict';

// Optional bridge that publishes "janus" multicast senders into a Janus videoroom and lets
// receivers listen to them through it. janus.js (Meetecho) needs extra packages, which only
// installations that use Janus have to install.

const INSTALL_HINT = 'npm install jsdom@11.2.0 jquery@3.2.1 websocket@1.0.29';
const PLUGIN = 'janus.plugin.videoroom';
const DEFAULT_VIDEO_BITRATE = 2000000;

function toCandidate(message) {
    if (message.type === 'endOfCandidates') return { completed: true };
    if (message.type !== 'candidate') return null;
    const candidate = message.payload && message.payload.candidate;
    if (!candidate) return null;
    return { candidate: candidate.candidate, sdpMid: candidate.sdpMid, sdpMLineIndex: candidate.sdpMLineIndex };
}

class JanusBridge {
    constructor(signaling, config, log) {
        this.signaling = signaling;
        this.config = config;
        this.log = log;
        this.library = undefined;
    }

    load() {
        if (this.library === undefined) {
            try {
                this.library = require('./janus');
            } catch (error) {
                this.log('Janus support is not available (' + error.message.split('\n')[0] + '). ' +
                    'To enable it run "' + INSTALL_HINT + '" in the server folder.');
                this.library = null;
            }
        }
        return this.library;
    }

    state(peer) {
        if (!peer.janus) peer.janus = { joining: false, url: '', room: null, connection: null };
        return peer.janus;
    }

    // A peer with multicastType "janus" has joined a room.
    join(peer) {
        const state = this.state(peer);
        const servers = this.config.janusservers;
        state.url = peer.props.multicastServer || (servers && servers[0] && servers[0].url) || '';
        if (state.url && peer.props.mode === 'sender' && this.load()) {
            this.connect(peer, '', '', () => this.signaling.notifyRoomMembers(peer.room));
        } else {
            this.signaling.notifyRoomMembers(peer.room);
        }
    }

    // Offer and candidates that a publisher addresses to "janus".
    publisherMessage(peer, message) {
        const plugin = peer.janus && peer.janus.connection && peer.janus.connection.plugin;
        if (!plugin) return;
        if (message.type === 'offer') {
            plugin.send({ message: { request: 'configure', audio: true, video: true }, jsep: message.payload });
        } else {
            const candidate = toCandidate(message);
            if (candidate) plugin.sendTrickleCandidateFWD(plugin.id, candidate);
        }
    }

    // Answer and candidates of a receiver that listens to a Janus feed.
    forwardToFeed(peer, message) {
        const connection = peer.janus && peer.janus.connection;
        const feed = connection && connection.remoteFeed;
        if (!feed) return;
        if (message.type === 'answer') {
            feed.send({ message: { request: 'start', room: connection.room }, jsep: message.payload });
        } else {
            const candidate = toCandidate(message);
            if (candidate) feed.sendTrickleCandidateFWD(feed.id, candidate);
        }
    }

    // A receiver wants to listen to a publisher.
    listen(peer, targetId, targetName) {
        this.connect(peer, targetId, targetName);
    }

    connect(peer, targetId, targetName, onReady) {
        const state = this.state(peer);
        const library = this.load();
        if (state.joining || !library) return;

        const mode = peer.props.mode || '';
        if (mode === 'sender') {
            state.room = Math.floor(Date.now() * Math.random()); // Janus rooms are numbers
        } else if (mode === 'receiver' && targetId) {
            const publisher = this.signaling.peers.get(targetId);
            if (publisher && publisher.janus && publisher.janus.room) state.room = publisher.janus.room;
            if (publisher && publisher.janus && publisher.janus.url) state.url = publisher.janus.url;
        } else {
            return;
        }
        if (!state.url || !state.room) return;

        state.joining = true;
        library.JanusInit({ debug: ['log', 'warn', 'error'] });
        const connection = {
            janus: null,
            plugin: null,
            remoteFeed: null,
            privateId: null,
            mode,
            room: state.room,
            userName: peer.props.nickName || '',
            videoCodec: peer.props.vidEncoder,
            videoBitrate: parseInt(peer.props.vidBitrate, 10)
        };
        connection.janus = new library.JanusJanus({
            server: state.url,
            success: () => connection.janus.attach({
                plugin: PLUGIN,
                opaqueId: peer.id,
                success: (plugin) => {
                    if (onReady) onReady();
                    this.destroySession(peer);
                    state.joining = false;
                    if (peer.leaving) return connection.janus.destroy();
                    connection.plugin = plugin;
                    state.connection = connection;
                    if (connection.mode === 'sender') this.createRoom(connection, () => this.joinRoom(connection));
                    else this.joinRoom(connection);
                },
                error: (error) => {
                    state.joining = false;
                    this.log('Error attaching the Janus plugin: ' + error);
                },
                onmessage: (message, jsep) => this.publisherEvent(peer, connection, targetId, targetName, message, jsep)
            }),
            error: (error) => {
                state.joining = false;
                this.log('Janus error: ' + error);
            },
            destroyed: () => this.log('Janus session destroyed')
        });
    }

    publisherEvent(peer, connection, targetId, targetName, message, jsep) {
        const event = message && message.videoroom;
        if (event === 'joined') {
            connection.privateId = message.private_id;
            if (connection.mode === 'sender') {
                peer.emit('loginjanusrequest', peer.id);
            } else {
                const wanted = [targetId, targetName].filter(Boolean).map(String);
                (message.publishers || [])
                    .filter((publisher) => wanted.includes(String(publisher.id)) || wanted.includes(String(publisher.display)))
                    .forEach((publisher) => this.attachListener(peer, connection, publisher.id, targetId, targetName));
            }
        } else if (event === 'event' && message.unpublished === 'ok') {
            connection.plugin.hangup();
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

    attachListener(peer, connection, feedId, targetId, targetName) {
        let feed = null;
        connection.janus.attach({
            plugin: PLUGIN,
            opaqueId: peer.id,
            success: (plugin) => {
                feed = plugin;
                // The plugin answers with an offer.
                feed.send({
                    message: { request: 'join', room: connection.room, ptype: 'listener', feed: feedId, private_id: connection.privateId }
                });
            },
            error: (error) => this.log('Error attaching the Janus listener: ' + error),
            onmessage: (message, jsep) => {
                if (message.error) this.log('Janus listener error: ' + message.error);
                else if (message.videoroom === 'attached') connection.remoteFeed = feed;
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
            }
        });
    }

    createRoom(connection, done) {
        connection.plugin.send({
            message: {
                request: 'create',
                room: connection.room,
                publishers: 1,
                videocodec: connection.videoCodec || 'vp8',
                bitrate: Number.isNaN(connection.videoBitrate) ? DEFAULT_VIDEO_BITRATE : connection.videoBitrate
            },
            success: done
        });
    }

    joinRoom(connection) {
        if (!/^[a-zA-Z0-9]+$/.test(connection.userName)) {
            this.log('Janus needs a nickname made of letters and digits, got "' + connection.userName + '"');
            return;
        }
        connection.plugin.send({ message: { request: 'join', room: connection.room, ptype: 'publisher', display: connection.userName } });
    }

    // A peer has left its room.
    leave(peer) {
        const state = peer.janus;
        if (!state) return;
        this.destroySession(peer);
        if (state.room && peer.props.mode === 'sender') this.destroyRoom(state.url, state.room);
    }

    destroySession(peer) {
        const state = peer.janus;
        if (state && state.connection) {
            state.connection.janus.destroy();
            state.connection = null;
        }
    }

    destroyRoom(url, room) {
        const library = this.load();
        if (!library || !url) return;
        const session = new library.JanusJanus({
            server: url,
            success: () => session.attach({
                plugin: PLUGIN,
                opaqueId: library.JanusRandomString(12),
                success: (plugin) => {
                    const close = () => {
                        plugin.hangup();
                        session.destroy();
                    };
                    plugin.send({
                        message: { request: 'exists', room },
                        success: (data) => {
                            if (data && data.exists === true) plugin.send({ message: { request: 'destroy', room } });
                            close();
                        },
                        error: close
                    });
                },
                error: (error) => {
                    this.log('Error attaching the Janus plugin: ' + error);
                    session.destroy();
                }
            }),
            error: (error) => this.log('Janus error: ' + error)
        });
    }
}

module.exports = { JanusBridge };
