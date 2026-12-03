// Helpers shared by the viewer, duplex and streamer pages.
(function (global) {
    'use strict';

    const query = new URLSearchParams(global.location.search);
    const $ = (id) => document.getElementById(id);

    function pathSegment(index) {
        const segment = global.location.pathname.split('/')[index] || '';
        try {
            return decodeURIComponent(segment);
        } catch (error) {
            return segment;
        }
    }

    // From /room/target and the query string (?signaling=, room=, target=, name=).
    function settings() {
        const addressed = global.location.pathname.split('/').length > 2;
        return {
            signaling: query.get('signaling') || global.location.origin,
            room: query.get('room') || (addressed ? pathSegment(1) : ''),
            target: query.get('target') || (addressed ? pathSegment(2) : ''),
            name: query.get('name') || '',
            query
        };
    }

    function randomName(prefix) {
        return prefix + Math.floor(1000 + Math.random() * 9000);
    }

    function pageUrl(signaling, room, name) {
        return String(signaling).replace(/\/+$/, '') + '/' + encodeURIComponent(room) + '/' + encodeURIComponent(name);
    }

    function log(text) {
        console.log(text);
        const list = $('log');
        if (!list) return;
        const item = document.createElement('li');
        item.textContent = new Date().toLocaleTimeString() + '  ' + text;
        list.appendChild(item);
        while (list.children.length > 200) list.removeChild(list.firstChild);
        list.scrollTop = list.scrollHeight;
    }

    function status(text, kind) {
        const element = $('status');
        if (element.textContent === text) return;
        element.textContent = text;
        element.className = 'status' + (kind ? ' ' + kind : '');
        log(text);
    }

    function addChat(who, text) {
        const list = $('chat-messages');
        const item = document.createElement('li');
        if (who === 'me') item.className = 'own';
        const author = document.createElement('b');
        author.textContent = who;
        item.appendChild(author);
        item.appendChild(document.createTextNode(text));
        list.appendChild(item);
        list.scrollTop = list.scrollHeight;
    }

    // send(text) returns false if nobody could receive the message.
    function setupChat(send) {
        $('chat-form').addEventListener('submit', (event) => {
            event.preventDefault();
            const input = $('chat-input');
            const text = input.value.trim();
            if (!text) return;
            if (send(text)) {
                addChat('me', text);
                input.value = '';
            } else {
                log('The message was not sent: no open connection.');
            }
        });
    }

    // actions(member) returns { selected, button, run }.
    function renderMembers(client, members, actions) {
        const list = $('members');
        list.textContent = '';
        if (!members.length) {
            const empty = document.createElement('li');
            empty.className = 'empty';
            empty.textContent = 'Nobody else yet';
            list.appendChild(empty);
            return;
        }
        members.forEach((member) => {
            const action = actions(member);
            const item = document.createElement('li');
            if (action.selected) item.className = 'selected';
            const name = document.createElement('span');
            name.className = 'name';
            name.textContent = client.nameOf(member.id);
            item.dataset.initial = (Array.from(name.textContent.trim())[0] || '?').toUpperCase();
            const details = document.createElement('small');
            details.textContent = [member.mode, member.peerType, member.multicastType].filter(Boolean).join(' · ');
            name.appendChild(details);
            item.appendChild(name);
            if (action.button) {
                const button = document.createElement('button');
                button.type = 'button';
                button.textContent = action.button;
                button.addEventListener('click', action.run);
                item.appendChild(button);
            }
            list.appendChild(item);
        });
    }

    function reportClient(client) {
        client.on('disconnected', () => status('Server connection lost, retrying…', 'warn'));
        client.on('connect-error', () => status('Cannot reach the signaling server', 'error'));
        client.on('error', (error) => log(error.message));
        client.on('state', (event) => log('Connection with ' + client.nameOf(event.peerId) + ': ' + event.state));
        client.on('member-joined', (member) => log((member.nickName || member.id) + ' joined'));
        client.on('member-left', (member) => log((member.nickName || member.id) + ' left'));
    }

    // Moving colour bars with a clock and a short beep every second.
    function testPattern() {
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 360;
        const context = canvas.getContext('2d');
        const colors = ['#ddd', '#dd0', '#0dd', '#0d0', '#d0d', '#d00', '#00d'];
        let frame = 0;
        const draw = () => {
            colors.forEach((color, index) => {
                context.fillStyle = color;
                context.fillRect(index * canvas.width / colors.length, 0, canvas.width / colors.length + 1, canvas.height);
            });
            context.fillStyle = '#000';
            context.fillRect(0, 250, canvas.width, 110);
            context.fillStyle = '#fff';
            context.fillRect((frame * 6) % canvas.width, 250, 24, 20);
            context.font = '36px Consolas, monospace';
            context.fillText(new Date().toLocaleTimeString() + '  #' + frame, 40, 325);
            frame++;
        };
        draw();
        const timer = setInterval(draw, 33);
        const stream = canvas.captureStream(30);

        const audio = new (global.AudioContext || global.webkitAudioContext)();
        const oscillator = audio.createOscillator();
        const gain = audio.createGain();
        const output = audio.createMediaStreamDestination();
        oscillator.frequency.value = 440;
        gain.gain.value = 0;
        oscillator.connect(gain).connect(output);
        oscillator.start();
        const beep = setInterval(() => {
            gain.gain.setValueAtTime(0.1, audio.currentTime);
            gain.gain.setValueAtTime(0, audio.currentTime + 0.1);
        }, 1000);
        const resume = () => audio.resume();
        document.addEventListener('click', resume);
        output.stream.getAudioTracks().forEach((track) => stream.addTrack(track));

        return {
            stream,
            stop() {
                clearInterval(timer);
                clearInterval(beep);
                document.removeEventListener('click', resume);
                stream.getTracks().forEach((track) => track.stop());
                audio.close();
            }
        };
    }

    let facing = '';     // camera of a phone: '' the browser's choice, 'user' front, 'environment' back

    // kind: camera, screen, test or none. Resolves to { stream, stop() }.
    async function openSource(kind) {
        if (kind === 'none') return { stream: null, stop() {} };
        if (kind === 'test') return testPattern();
        const devices = global.navigator.mediaDevices;
        if (!devices) throw new Error('Camera and screen capture need an https:// page (or localhost).');
        let stream;
        if (kind === 'screen') {
            stream = await devices.getDisplayMedia({ video: true, audio: true });
        } else {
            const video = { width: { ideal: 1280 }, height: { ideal: 720 } };
            if (facing) video.facingMode = { ideal: facing };
            // Fall back to whatever exists if there is no camera or no microphone.
            stream = await devices.getUserMedia({ video, audio: true })
                .catch(() => devices.getUserMedia({ video }))
                .catch(() => devices.getUserMedia({ audio: true }));
        }
        return { stream, stop: () => stream.getTracks().forEach((track) => track.stop()) };
    }

    // Phones and tablets; iPadOS calls itself a Mac.
    const agent = global.navigator.userAgent;
    const handheld = /Android|iPhone|iPad|iPod|Mobile/.test(agent) ||
        (/Macintosh/.test(agent) && global.navigator.maxTouchPoints > 1);

    // Pages on phones and tablets cannot capture the screen, so that choice is removed there.
    function offerSources(select) {
        const devices = global.navigator.mediaDevices;
        if (!handheld && (!devices || devices.getDisplayMedia)) return;
        const screen = select.querySelector('option[value="screen"]');
        if (screen) screen.remove();
    }

    // The "Switch camera" button is for phones and tablets with two cameras. Browsers tell how
    // many there are only after access to one was granted.
    async function offerCameraSwitch(button, kind) {
        const devices = global.navigator.mediaDevices;
        let cameras = 0;
        if (kind === 'camera' && handheld && devices && devices.enumerateDevices) {
            cameras = (await devices.enumerateDevices()).filter((device) => device.kind === 'videoinput').length;
        }
        button.hidden = cameras < 2;
    }

    // Stops the camera source and resolves to a source with the other camera.
    async function switchCamera(source) {
        const track = source.stream && source.stream.getVideoTracks()[0];
        const before = (track && track.getSettings().facingMode) || facing || 'user';
        facing = before === 'environment' ? 'user' : 'environment';
        source.stop(); // many phones cannot open both cameras at once
        try {
            return await openSource('camera');
        } catch (error) {
            log('Cannot switch the camera: ' + error.message);
            facing = before;
            return openSource('camera');
        }
    }

    let awakeWanted = false;
    let awakeLock = null;

    // A phone that switches its screen off also stops the page, so it is asked to stay on.
    async function keepAwake(wanted) {
        awakeWanted = wanted;
        if (!wanted) {
            if (awakeLock) awakeLock.release().catch(() => {});
            awakeLock = null;
            return;
        }
        if (awakeLock || !global.navigator.wakeLock || document.visibilityState !== 'visible') return;
        try {
            const lock = await global.navigator.wakeLock.request('screen');
            if (!awakeWanted || awakeLock) {
                await lock.release();
                return;
            }
            awakeLock = lock;
            lock.addEventListener('release', () => { if (awakeLock === lock) awakeLock = null; });
        } catch (error) {
            console.log('The screen may switch off: ' + error.message);
        }
    }

    // The system takes the lock away while the page is in the background.
    document.addEventListener('visibilitychange', () => { if (awakeWanted) keepAwake(true); });

    // A picture box takes the shape of its video, so that the camera of a phone held upright is
    // not shown as a narrow strip.
    function followShape(video) {
        const inset = video.classList.contains('inset');
        const box = inset ? video : video.parentElement;
        const property = inset ? '--inset-ratio' : '--screen-ratio';
        const update = () => {
            const { videoWidth: width, videoHeight: height } = video;
            if (width && height) box.style.setProperty(property, width + ' / ' + height);
            else box.style.removeProperty(property);
            if (inset) video.classList.toggle('portrait', height > width);
        };
        ['loadedmetadata', 'resize', 'emptied'].forEach((type) => video.addEventListener(type, update));
    }

    document.querySelectorAll('.screen video').forEach(followShape);

    // A page that the "back" gesture brings back from memory has closed its connection already.
    global.addEventListener('pageshow', (event) => { if (event.persisted) global.location.reload(); });

    const previousBytes = new WeakMap();

    // A short text with resolution, frame rate, bitrate, codec and loss of a connection.
    async function describeStats(connection) {
        if (!connection) return 'No connection';
        const report = await connection.getStats();
        const last = previousBytes.get(connection) || new Map();
        const current = new Map();
        const lines = [];
        report.forEach((entry) => {
            if (entry.type !== 'inbound-rtp' && entry.type !== 'outbound-rtp') return;
            const incoming = entry.type === 'inbound-rtp';
            const bytes = (incoming ? entry.bytesReceived : entry.bytesSent) || 0;
            const before = last.get(entry.id);
            current.set(entry.id, { bytes, time: entry.timestamp });
            const codec = report.get(entry.codecId);
            const parts = [(incoming ? 'in ' : 'out ') + entry.kind];
            if (codec) parts.push(codec.mimeType.split('/')[1]);
            if (entry.frameWidth) parts.push(entry.frameWidth + 'x' + entry.frameHeight);
            if (entry.framesPerSecond) parts.push(Math.round(entry.framesPerSecond) + ' fps');
            if (before && entry.timestamp > before.time) {
                parts.push(Math.round((bytes - before.bytes) * 8 / (entry.timestamp - before.time)) + ' kbit/s');
            }
            if (incoming && entry.packetsLost) parts.push(entry.packetsLost + ' lost');
            lines.push(parts.join('  '));
        });
        previousBytes.set(connection, current);
        return lines.join('\n') || 'No media';
    }

    function fullscreen(element) {
        const request = element.requestFullscreen || element.webkitRequestFullscreen || element.webkitEnterFullscreen;
        if (request) request.call(element);
    }

    // The button, if given, shows a check mark for a moment after a successful copy.
    function copyText(text, button) {
        if (!global.navigator.clipboard) return;
        global.navigator.clipboard.writeText(text).then(() => {
            log('Copied: ' + text);
            if (!button) return;
            button.classList.add('copied');
            setTimeout(() => button.classList.remove('copied'), 1500);
        }, (error) => log('Cannot copy: ' + error.message));
    }

    const TURN_KEY = 'ml-turn';

    // The additional TURN server entered in this browser, or null.
    function savedTurn() {
        try {
            const turn = JSON.parse(global.localStorage.getItem(TURN_KEY));
            return turn && turn.url ? turn : null;
        } catch (error) {
            return null;
        }
    }

    // Fills the "TURN server" card. changed() is called after the settings were saved or removed.
    function setupTurnForm(changed) {
        const card = $('turn');
        card.innerHTML = '<summary>TURN server<small id="turn-state"></small></summary>' +
            '<form id="turn-form">' +
            '<label>Address <input id="turn-url" placeholder="turn:turn.example.com:3478" autocomplete="off" ' +
            'autocapitalize="off" autocorrect="off" spellcheck="false"></label>' +
            '<label>User name <input id="turn-user" autocomplete="off" autocapitalize="off" autocorrect="off" ' +
            'spellcheck="false"></label>' +
            '<label>Password <input id="turn-password" type="password" autocomplete="new-password"></label>' +
            '<p id="turn-error" class="hint notice" hidden></p>' +
            '<span class="row"><button class="primary">Save</button><button type="button" id="turn-remove">Remove</button></span>' +
            '<p class="hint">Optional, in addition to the TURN servers of the signaling server. It is stored in ' +
            'this browser and shared with the room, so that Medialooks C++ peers you connect to can use it too.</p>' +
            '</form>';
        const show = () => {
            const turn = savedTurn() || {};
            $('turn-url').value = turn.url || '';
            $('turn-user').value = turn.username || '';
            $('turn-password').value = turn.credential || '';
            $('turn-state').textContent = turn.url ? 'in use' : '';
        };
        const store = (turn) => {
            try {
                if (turn) global.localStorage.setItem(TURN_KEY, JSON.stringify(turn));
                else global.localStorage.removeItem(TURN_KEY);
            } catch (error) {
                log('The TURN server cannot be stored: ' + error.message);
                return;
            }
            show();
            changed();
        };
        const fail = (text) => {
            $('turn-error').textContent = text;
            $('turn-error').hidden = !text;
        };
        $('turn-form').addEventListener('submit', (event) => {
            event.preventDefault();
            let url = $('turn-url').value.trim();
            const username = $('turn-user').value.trim();
            const credential = $('turn-password').value;
            if (url && !/^(turns?|stun):/i.test(url) && !/^[[@]/.test(url) && !url.includes('@')) url = 'turn:' + url;
            if (url && !global.MLWebRTC.parseTurn(url, username, credential).length) {
                return fail('Give an address such as turn:turn.example.com:3478, a user name and a password.');
            }
            fail('');
            return store(url ? { url, username, credential } : null);
        });
        $('turn-remove').addEventListener('click', () => {
            fail('');
            store(null);
        });
        show();
    }

    // Browsers, those of phones above all, may refuse to start a video with sound by itself.
    // Then a button over the picture starts it.
    function offerPlay(video) {
        const screen = video.parentElement;
        if (screen.querySelector('.tap')) return;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'tap primary';
        button.dataset.icon = 'play';
        button.textContent = 'Tap to play';
        const done = () => {
            button.remove();
            video.removeEventListener('playing', done);
            video.removeEventListener('emptied', done);
        };
        video.addEventListener('playing', done);
        video.addEventListener('emptied', done);
        button.addEventListener('click', () => video.play().catch((error) => log('Cannot play: ' + error.message)));
        screen.appendChild(button);
    }

    // Autoplay is only allowed for muted video until the user interacts with the page.
    function showStream(video, stream) {
        if (video.srcObject !== stream) video.srcObject = stream;
        video.play().catch((error) => {
            log('Playback is waiting for a click: ' + error.message);
            if (error.name === 'NotAllowedError') offerPlay(video);
        });
    }

    global.MLPage = {
        $, settings, randomName, pageUrl, log, status, addChat, setupChat, renderMembers, reportClient,
        openSource, offerSources, offerCameraSwitch, switchCamera, keepAwake, describeStats, fullscreen,
        copyText, showStream, savedTurn, setupTurnForm
    };
})(window);
