// Peer connections over the Medialooks WebRTC 1.0 signaling protocol using the browser's own
// WebRTC API. Talks to the Medialooks C++ clients and to SimpleWebRTC based pages.
// Needs ml-socket.js.
(function (global) {
    'use strict';

    const KINDS = ['audio', 'video'];
    const CHUNK_LENGTH = 10000;
    const BYE_DELAY = 150;
    const DEFAULT_ICE = [{ urls: 'stun:stun.l.google.com:19302' }];
    const PREFIX = /firefox/i.test(global.navigator.userAgent) ? 'moz' : 'webkit';

    // TURN settings in the forms the C++ client understands: a JSON list of servers,
    // "[turn:|turns:]user@password:host:port;..." or addresses (";" separated) with a user name and a password.
    function parseTurn(text, user, password) {
        const value = String(text || '').trim();
        if (!value) return [];
        let servers;
        if (value.startsWith('[')) {
            try {
                servers = [].concat(JSON.parse(value)).map((server) => server && {
                    urls: [].concat(server.urls || server.url || server.uri || []),
                    username: server.username,
                    credential: server.credential
                });
            } catch (error) {
                return [];
            }
        } else if (value.includes('@')) {
            servers = value.split(';').map((entry) => {
                let address = entry.trim();
                const schemeMatch = /^(turns?):/i.exec(address);
                const scheme = schemeMatch ? schemeMatch[1].toLowerCase() : 'turn';
                if (schemeMatch) {
                    address = address.substring(schemeMatch[0].length);
                }

                const query = address.indexOf('?');
                const options = query < 0 ? '' : address.substring(query).toLowerCase();
                address = query < 0 ? address : address.substring(0, query);
                const at = address.indexOf('@');
                const colon = address.indexOf(':');
                if (at < 1 || colon < 1) {
                    return null;
                }

                const username = address.substring(0, Math.min(at, colon));
                const credential = colon < at ? address.substring(colon + 1, at) : address.substring(at + 1, colon);
                const host = address.substring(Math.max(at, colon) + 1);
                const hostMatch = /^([a-z0-9_.-]+)(?::([0-9]+))?$/i.exec(host);
                if (!credential || /[@:\s/?#]/.test(username + credential) || !hostMatch
                    || (hostMatch[2] && (Number(hostMatch[2]) < 1 || Number(hostMatch[2]) > 65535))) {
                    return null;
                }

                // Match the native client: only UDP/TCP options reach the WebRTC URI parser.
                const transport = options === '?transport=udp' || options === '?transport=tcp' ? options : '';
                const url = `${scheme}:${host}${transport}`;
                return { urls: [url], username, credential };
            });
        } else {
            servers = [{ urls: value.split(';').map((url) => url.trim()), username: user, credential: password }];
        }
        return servers.map((server) => {
            if (!server) return null;
            const login = !!(server.username && server.credential);
            // Browsers refuse a TURN server without a user name and a password.
            const urls = server.urls.filter((url) => /^stun:/i.test(url) || (login && /^turns?:/i.test(url)));
            if (!urls.length) return null;
            return login ? { urls, username: String(server.username), credential: String(server.credential) } : { urls };
        }).filter(Boolean);
    }

    // One address the browser cannot read would make it refuse the whole list.
    function isAccepted(server) {
        try {
            new RTCPeerConnection({ iceServers: [server] }).close();
            return true;
        } catch (error) {
            console.warn('ICE server not usable', server.urls, error.message);
            return false;
        }
    }

    function randomId() {
        return Date.now() + String(Math.floor(Math.random() * 1000000));
    }

    // "2000000", "2000K", "2M" -> bits per second; "default" or nothing -> 0
    function parseBitrate(value) {
        const match = /^\s*([\d.]+)\s*([km])?/i.exec(String(value || ''));
        if (!match) return 0;
        const unit = (match[2] || '').toLowerCase();
        return Math.round(parseFloat(match[1]) * (unit === 'm' ? 1e6 : unit === 'k' ? 1e3 : 1)) || 0;
    }

    function tuneSection(section, kind, codec, bitrate) {
        let lines = section.split('\r\n');
        const name = String(codec || '').toLowerCase();
        const payloadsOf = (wanted) => lines
            .map((line) => /^a=rtpmap:(\d+) ([^/]+)\//.exec(line))
            .filter((match) => match && match[2].toLowerCase() === wanted)
            .map((match) => match[1]);

        if (name && name !== 'default') {
            const preferred = payloadsOf(name);
            lines.forEach((line) => {
                const rtx = /^a=fmtp:(\d+) apt=(\d+)/.exec(line);
                if (rtx && preferred.includes(rtx[2])) preferred.push(rtx[1]);
            });
            if (preferred.length) {
                const media = lines[0].split(' ');
                const payloads = media.slice(3);
                lines[0] = media.slice(0, 3)
                    .concat(payloads.filter((p) => preferred.includes(p)), payloads.filter((p) => !preferred.includes(p)))
                    .join(' ');
            }
        }

        if (bitrate > 0) {
            lines = lines.filter((line) => !line.startsWith('b='));
            const connection = lines.findIndex((line) => line.startsWith('c='));
            lines.splice(connection >= 0 ? connection + 1 : 1, 0, 'b=AS:' + Math.round(bitrate / 1000), 'b=TIAS:' + bitrate);
            if (kind === 'audio') {
                payloadsOf('opus').forEach((payload) => {
                    const prefix = 'a=fmtp:' + payload + ' ';
                    lines = lines.map((line) => line.startsWith(prefix) && !line.includes('maxaveragebitrate')
                        ? line + ';maxaveragebitrate=' + bitrate + ';stereo=1;sprop-stereo=1'
                        : line);
                });
            }
        }
        return lines.join('\r\n');
    }

    // Puts the preferred codecs first and sets bandwidth limits.
    function tuneSdp(sdp, preferences) {
        if (!preferences) return sdp;
        return sdp.split(/(?=^m=)/m).map((section) => {
            if (section.startsWith('m=audio')) {
                return tuneSection(section, 'audio', preferences.audioCodec, parseBitrate(preferences.audioBitrate));
            }
            if (section.startsWith('m=video')) {
                return tuneSection(section, 'video', preferences.videoCodec, parseBitrate(preferences.videoBitrate));
            }
            return section;
        }).join('');
    }

    // The C++ client builds a new peer connection for every offer, so an offer can belong
    // to a new connection even when it carries a known session id.
    function isNewConnection(oldDescription, sdp) {
        if (!oldDescription) return false;
        return [/^o=\S+ (\S+)/m, /^a=fingerprint:(.*)$/m].some((pattern) => {
            const before = pattern.exec(oldDescription.sdp);
            const after = pattern.exec(sdp);
            return before && after && before[1] !== after[1];
        });
    }

    function splitText(text, length) {
        const chunks = [];
        let start = 0;
        while (start < text.length) {
            let end = Math.min(start + length, text.length);
            const last = text.charCodeAt(end - 1);
            if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--; // keep surrogate pairs together
            chunks.push(text.slice(start, end));
            start = end;
        }
        return chunks;
    }

    // One RTCPeerConnection with a remote peer.
    class Link {
        constructor(client, id, sid, options, iceServers) {
            this.client = client;
            this.id = id;
            this.sid = sid;
            this.options = options;
            this.receive = options.receive !== undefined ? options.receive : client.receive;
            this.initiator = false;
            this.closed = false;
            this.channel = null;
            this.stream = null;
            this.partial = new Map();
            this.remoteCandidates = [];
            this.localCandidates = [];
            this.described = false;
            this.mediaAdded = false;
            this.queue = Promise.resolve();

            try {
                this.pc = new RTCPeerConnection({ iceServers });
            } catch (error) {
                client.fire('error', { message: 'Invalid ICE server settings: ' + error.message });
                this.pc = new RTCPeerConnection({ iceServers: DEFAULT_ICE });
            }
            this.pc.onicecandidate = (event) => this.localCandidate(event.candidate);
            this.pc.ontrack = (event) => this.remoteTrack(event.track);
            this.pc.ondatachannel = (event) => this.useChannel(event.channel);
            this.pc.onconnectionstatechange = () => {
                if (this.closed) return;
                const state = this.pc.connectionState;
                client.fire('state', { peerId: this.id, state });
                if (state === 'failed') client.dropPeer(this.id, 'failed');
            };
        }

        signal(type, payload) {
            this.client.sendSignal({ to: this.id, sid: this.sid, roomType: 'video', type, payload, prefix: PREFIX });
        }

        // Signaling operations of one connection have to run one after another.
        run(task) {
            this.queue = this.queue
                .then(() => (this.closed ? null : task()))
                .catch((error) => {
                    if (!this.closed) this.client.fire('error', { peerId: this.id, message: error.message || String(error) });
                });
            return this.queue;
        }

        localCandidate(candidate) {
            if (this.closed) return;
            if (!this.described) return this.localCandidates.push(candidate);
            if (!candidate) return this.signal('endOfCandidates', {});
            this.signal('candidate', {
                candidate: { candidate: candidate.candidate, sdpMid: candidate.sdpMid, sdpMLineIndex: candidate.sdpMLineIndex }
            });
        }

        sendDescription(type, sdp) {
            this.signal(type, { type, sdp });
            this.described = true;
            this.localCandidates.splice(0).forEach((candidate) => this.localCandidate(candidate));
        }

        addLocalMedia() {
            const stream = this.client.localStream;
            this.mediaAdded = true;
            KINDS.forEach((kind) => {
                const track = stream && stream.getTracks().find((t) => t.kind === kind);
                if (track) {
                    this.pc.addTransceiver(track, { direction: this.receive ? 'sendrecv' : 'sendonly', streams: [stream] });
                } else if (this.receive) {
                    this.pc.addTransceiver(kind, { direction: 'recvonly' });
                }
            });
        }

        // Like addLocalMedia, but for the media sections of a received offer.
        addAnswerMedia() {
            const stream = this.client.localStream;
            this.mediaAdded = true;
            if (stream) stream.getTracks().forEach((track) => this.pc.addTrack(track, stream));
            this.pc.getTransceivers().forEach((transceiver) => {
                if (transceiver.currentDirection === 'stopped') return;
                if (transceiver.sender.track) transceiver.direction = this.receive ? 'sendrecv' : 'sendonly';
                else transceiver.direction = this.receive ? 'recvonly' : 'inactive';
            });
        }

        offer() {
            this.initiator = true;
            return this.run(async () => {
                const offer = await this.pc.createOffer();
                await this.pc.setLocalDescription(offer);
                // Preferences for what the peer should send go into the transmitted copy only.
                this.sendDescription('offer', tuneSdp(offer.sdp, this.options.request));
            });
        }

        acceptOffer(sdp) {
            return this.run(async () => {
                // The remote description limits what we send, so our own settings go here.
                await this.pc.setRemoteDescription({ type: 'offer', sdp: tuneSdp(sdp, this.client.sendSettings) });
                if (!this.mediaAdded) this.addAnswerMedia();
                const answer = await this.pc.createAnswer();
                await this.pc.setLocalDescription(answer);
                this.sendDescription('answer', answer.sdp);
                await this.flushCandidates();
                await this.limitSenders();
            });
        }

        acceptAnswer(sdp) {
            return this.run(async () => {
                if (this.pc.signalingState !== 'have-local-offer') return;
                await this.pc.setRemoteDescription({ type: 'answer', sdp: tuneSdp(sdp, this.client.sendSettings) });
                await this.flushCandidates();
                await this.limitSenders();
            });
        }

        addCandidate(candidate) {
            if (!candidate) return null;
            return this.run(async () => {
                if (!this.pc.remoteDescription) return this.remoteCandidates.push(candidate);
                await this.applyCandidate(candidate);
            });
        }

        async applyCandidate(candidate) {
            try {
                await this.pc.addIceCandidate(candidate);
            } catch (error) {
                console.warn('Candidate of ' + this.id + ' was not accepted', error);
            }
        }

        async flushCandidates() {
            for (const candidate of this.remoteCandidates.splice(0)) await this.applyCandidate(candidate);
        }

        async limitSenders() {
            const bitrate = parseBitrate(this.client.sendSettings && this.client.sendSettings.videoBitrate);
            if (!bitrate) return;
            for (const sender of this.pc.getSenders()) {
                if (!sender.track || sender.track.kind !== 'video') continue;
                const parameters = sender.getParameters();
                if (!parameters.encodings || !parameters.encodings.length) continue;
                parameters.encodings[0].maxBitrate = bitrate;
                await sender.setParameters(parameters).catch((error) => console.warn('Bitrate not applied', error));
            }
        }

        // Returns false when the change needs a new offer.
        replaceTracks(stream) {
            let complete = true;
            KINDS.forEach((kind) => {
                const track = (stream && stream.getTracks().find((t) => t.kind === kind)) || null;
                const transceiver = this.pc.getTransceivers()
                    .find((t) => t.receiver.track.kind === kind && t.currentDirection !== 'stopped');
                if (!transceiver) {
                    if (track) {
                        this.pc.addTrack(track, stream);
                        complete = false;
                    }
                    return;
                }
                transceiver.sender.replaceTrack(track).catch((error) => console.warn('Track not replaced', error));
                if (track && !transceiver.direction.startsWith('send')) {
                    transceiver.direction = this.receive ? 'sendrecv' : 'sendonly';
                    if (transceiver.sender.setStreams) transceiver.sender.setStreams(stream);
                    complete = false;
                }
            });
            return complete;
        }

        remoteTrack(track) {
            if (this.closed) return;
            if (!this.stream) this.stream = new MediaStream();
            if (!this.stream.getTracks().includes(track)) this.stream.addTrack(track);
            this.client.fire('stream', { peerId: this.id, stream: this.stream });
        }

        createChannel() {
            this.useChannel(this.pc.createDataChannel('simplewebrtc', { ordered: true }));
        }

        // "simplewebrtc" is the chat channel of browsers, "msg" the one of the C++ client;
        // its "bin" channel carries data that is of no use to a browser.
        useChannel(channel) {
            if (channel.label !== 'simplewebrtc' && channel.label !== 'msg') return;
            this.channel = channel;
            const opened = () => {
                if (!this.closed) this.client.fire('channel-open', { peerId: this.id });
            };
            channel.onmessage = (event) => this.receiveData(event.data);
            if (channel.readyState === 'open') opened();
            else channel.onopen = opened;
        }

        isOpen() {
            return !!this.channel && this.channel.readyState === 'open';
        }

        sendData(fields) {
            this.channel.send(JSON.stringify(Object.assign(
                { prefix: PREFIX, roomType: 'video', sid: this.sid, from: this.client.id, to: this.id }, fields)));
        }

        sendText(text) {
            if (!text || !this.isOpen()) return false;
            const member = this.client.members.get(this.id);
            // The C++ client drops messages with characters outside the Basic Multilingual Plane.
            if (member && member.peerType === 'cpp') text = text.replace(/[\ud800-\udbff][\udc00-\udfff]/g, '�');
            const chunks = splitText(text, CHUNK_LENGTH);
            const messageId = randomId();
            chunks.forEach((payload, index) => this.sendData({
                type: 'custommessage', payload, messageId, chunk: String(index), chunksCount: String(chunks.length)
            }));
            return true;
        }

        sendBye() {
            if (this.isOpen()) this.sendData({ type: 'bye', payload: 'Bye', messageId: '', chunk: '0', chunksCount: '1' });
        }

        receiveData(data) {
            if (this.closed || typeof data !== 'string') return;
            let message;
            try {
                message = JSON.parse(data);
            } catch (error) {
                return;
            }
            if (!message) return;
            if (message.type === 'bye') return this.client.dropPeer(this.id, 'bye');
            if (message.type !== 'custommessage' || typeof message.payload !== 'string') return;

            let text = message.payload;
            const count = Number(message.chunksCount) || 1;
            if (count > 1) {
                if (count > 10000) return;
                const parts = this.partial.get(message.messageId) || new Map();
                this.partial.set(message.messageId, parts.set(Number(message.chunk) || 0, text));
                if (parts.size < count) return;
                this.partial.delete(message.messageId);
                text = Array.from(parts.keys()).sort((a, b) => a - b).map((key) => parts.get(key)).join('');
            }
            // The C++ client announces its media formats through the same channel.
            this.client.fire('message', { peerId: this.id, text, system: /^<(vid|aud)_format/.test(text) });
        }

        close() {
            this.closed = true;
            if (this.channel) this.channel.close();
            this.pc.close();
        }
    }

    // Options: signaling (URL), info (published to the room), localStream, receive (default
    // true), sendSettings, iceServers (used if the server announces none) and turn
    // ({ url, username, credential }: an additional TURN server, also published to the room
    // so that C++ peers can use it).
    class Client {
        constructor(options) {
            this.url = options.signaling;
            const turn = options.turn;
            this.turnSettings = turn && parseTurn(turn.url, turn.username, turn.credential).length ? turn : null;
            this.info = this.published(options.info);
            this.localStream = options.localStream || null;
            this.receive = options.receive !== false;
            this.sendSettings = options.sendSettings || null;
            this.defaultIce = options.iceServers || DEFAULT_ICE;
            this.stun = [];
            this.turn = [];
            this.members = new Map();
            this.links = new Map();
            this.handlers = {};
            this.id = null;
            this.room = null;
            this.socket = null;
        }

        on(event, handler) {
            (this.handlers[event] = this.handlers[event] || []).push(handler);
            return this;
        }

        fire(event, data) {
            (this.handlers[event] || []).forEach((handler) => {
                try {
                    handler(data);
                } catch (error) {
                    console.error('Handler of "' + event + '" failed', error);
                }
            });
        }

        connect() {
            const socket = new global.MLSocket(this.url);
            this.socket = socket;
            const toIceServer = (server) => (server.urls ? server
                : { urls: server.url, username: server.username, credential: server.credential });

            socket.on('stunservers', (servers) => { this.stun = (servers || []).map(toIceServer).filter((s) => s.urls); });
            socket.on('turnservers', (servers) => { this.turn = (servers || []).map(toIceServer).filter((s) => s.urls); });
            socket.on('loggedin', (details) => {
                this.id = details[0];
                socket.emit('setinfo', this.info);
                this.fire('connected', { id: this.id });
                if (this.room) this.sendJoin();
            });
            socket.on('loginresult', (result) => {
                if (result && result.result === 'failed') this.fire('error', { message: 'Login failed: ' + result.cause });
            });
            socket.on('roommembers', (data) => this.setMembers(data.clients));
            socket.on('memberjoined', (member) => {
                this.members.set(member.id, Object.assign({}, this.members.get(member.id), member));
                this.fire('member-joined', member);
                this.fire('members', this.memberList());
            });
            socket.on('memberleaved', (member) => {
                if (member.id === this.id) return;
                this.members.delete(member.id);
                this.dropPeer(member.id, 'left');
                this.fire('member-left', member);
                this.fire('members', this.memberList());
            });
            socket.on('remove', (data) => {
                if (data.id !== this.id && data.type !== 'screen') this.dropPeer(data.id, 'left');
            });
            socket.on('message', (message) => this.receiveSignal(message));
            socket.on('loginjanusrequest', () => this.fire('janus-request'));
            socket.on('disconnect', () => {
                if (this.socket !== socket) return; // closed on purpose
                Array.from(this.links.keys()).forEach((id) => this.dropPeer(id, 'signaling'));
                this.id = null;
                this.members.clear();
                this.fire('members', []);
                this.fire('disconnected');
            });
            socket.on('connect_error', () => this.fire('connect-error'));
            return this;
        }

        // For a connection with a member: the STUN and TURN servers of the signaling server, the
        // TURN settings the member published (as C++ clients do) and our own additional ones.
        iceServers(peerId) {
            const member = this.members.get(peerId) || {};
            const turn = this.turnSettings || {};
            const extra = parseTurn(member.turn_server, member.turn_user, member.turn_password)
                .concat(parseTurn(turn.url, turn.username, turn.credential))
                .filter(isAccepted);
            return (this.stun.length ? this.stun : this.defaultIce).concat(extra, this.turn);
        }

        published(info) {
            const turn = this.turnSettings;
            return Object.assign({ peerType: 'web' }, info, turn && {
                turn_server: turn.url, turn_user: turn.username || '', turn_password: turn.credential || ''
            });
        }

        sendSignal(message) {
            if (this.socket) this.socket.emit('message', message);
        }

        setInfo(info) {
            this.info = this.published(info);
            if (this.id) this.socket.emit('setinfo', this.info);
        }

        join(room) {
            this.room = room;
            if (this.id) this.sendJoin();
        }

        sendJoin() {
            const room = this.room;
            this.socket.emit('join', room, (error, description) => {
                if (error) {
                    this.room = null;
                    return this.fire('error', { message: 'Cannot join room "' + room + '": ' + error });
                }
                const clients = (description && description.clients) || {};
                this.setMembers(Object.keys(clients).map((id) => Object.assign({}, clients[id], { id })));
                this.fire('joined', { room });
            });
        }

        leave() {
            Array.from(this.links.keys()).forEach((id) => this.hangup(id));
            if (this.id && this.room) this.socket.emit('leave');
            this.room = null;
            this.members.clear();
            this.fire('members', []);
        }

        close() {
            if (!this.socket) return;
            this.leave();
            const socket = this.socket;
            setTimeout(() => socket.close(), BYE_DELAY);
            this.socket = null;
        }

        setMembers(list) {
            this.members = new Map((list || []).map((member) => [member.id, member]));
            this.fire('members', this.memberList());
        }

        // Everybody else in the room.
        memberList() {
            return Array.from(this.members.values()).filter((member) => member.id !== this.id);
        }

        nameOf(id) {
            const member = this.members.get(id);
            return (member && (member.nickName || member.nickname || member.name)) || id;
        }

        findPeer(idOrName) {
            if (!idOrName) return null;
            const others = this.memberList();
            return others.find((m) => m.id === idOrName) ||
                others.find((m) => [m.nickName, m.nickname, m.name].includes(idOrName)) || null;
        }

        hasPeer(id) {
            return this.links.has(id);
        }

        connectionOf(id) {
            const link = this.links.get(id);
            return link ? link.pc : null;
        }

        // Offers a connection. options: data (chat channel, default true), receive, and
        // request: { videoCodec, videoBitrate, audioCodec, audioBitrate }.
        call(id, options) {
            options = options || {};
            const member = this.members.get(id) || {};
            const request = Object.assign({
                videoCodec: member.vidEncoder,
                videoBitrate: member.vidBitrate,
                audioCodec: member.audEncoder,
                audioBitrate: member.audBitrate
            }, options.request);
            this.closeLink(id);
            const link = new Link(this, id, randomId(), Object.assign({}, options, { request }), this.iceServers(id));
            this.links.set(id, link);
            if (options.data !== false) link.createChannel();
            link.addLocalMedia();
            link.offer();
            this.fire('peer', { peerId: id });
        }

        // A Janus multicast sender is received through the server, which then offers.
        requestJanusStream(member) {
            this.sendSignal({ to: member.id, toName: member.nickName, type: 'januslistner' });
        }

        receiveSignal(message) {
            const from = message && message.from;
            if (!from) return;
            const payload = message.payload || {};
            const link = this.links.get(from);
            const sameSession = !!link && (message.sid === undefined || message.sid === link.sid);

            if (message.type === 'offer' && payload.sdp) {
                if (link && link.initiator && link.pc.signalingState === 'have-local-offer') {
                    // Both sides offered at once. The C++ client gives up its own offer;
                    // between browsers the offer of the lower id wins.
                    const member = this.members.get(from);
                    if ((member && member.peerType === 'cpp') || this.id < from) return;
                } else if (sameSession && !isNewConnection(link.pc.remoteDescription, payload.sdp)) {
                    return link.acceptOffer(payload.sdp);
                }
                this.closeLink(from);
                const incoming = new Link(this, from, message.sid, {}, this.iceServers(from));
                this.links.set(from, incoming);
                this.fire('peer', { peerId: from });
                incoming.acceptOffer(payload.sdp);
            } else if (message.type === 'answer' && sameSession && payload.sdp) {
                link.acceptAnswer(payload.sdp);
            } else if (message.type === 'candidate' && sameSession) {
                link.addCandidate(payload.candidate);
            }
        }

        // Use another camera, screen, etc. in all connections.
        setLocalStream(stream) {
            this.localStream = stream;
            Array.from(this.links.values()).forEach((link) => {
                if (link.replaceTracks(stream)) return;
                const member = this.members.get(link.id);
                if (member && member.peerType === 'cpp') {
                    if (link.initiator) this.call(link.id, link.options);
                } else {
                    link.offer();
                }
            });
        }

        sendMessage(id, text) {
            const link = this.links.get(id);
            return link ? link.sendText(text) : false;
        }

        // Returns the number of peers the message went to.
        sendToAll(text) {
            return Array.from(this.links.values()).filter((link) => link.sendText(text)).length;
        }

        closeLink(id) {
            const link = this.links.get(id);
            if (!link) return false;
            this.links.delete(id);
            link.close();
            return true;
        }

        dropPeer(id, reason) {
            if (this.closeLink(id)) this.fire('peer-closed', { peerId: id, reason });
        }

        // Ends a connection on purpose: the peer is told not to reconnect.
        hangup(id) {
            const link = this.links.get(id);
            if (!link) return;
            link.sendBye();
            this.links.delete(id);
            link.closed = true;
            setTimeout(() => link.close(), BYE_DELAY);
            this.fire('peer-closed', { peerId: id, reason: 'hangup' });
        }
    }

    global.MLWebRTC = { Client, parseBitrate, parseTurn, tuneSdp };
})(window);
