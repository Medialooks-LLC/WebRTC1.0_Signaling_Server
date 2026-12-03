// Small websocket-only Socket.IO client for the Medialooks WebRTC 1.0 signaling server.
(function (global) {
    'use strict';

    function MLSocket(url) {
        this.url = socketUrl(url);
        this.handlers = {};
        this.acks = {};
        this.nextAck = 0;
        this.connected = false;
        this.closed = false;
        this.retryDelay = 1000;
        this.open();
    }

    function socketUrl(url) {
        var base = new URL(url || global.location.href, global.location.href);
        var secure = base.protocol === 'https:' || base.protocol === 'wss:';
        return (secure ? 'wss://' : 'ws://') + base.host + '/socket.io/?EIO=3&transport=websocket';
    }

    MLSocket.prototype.on = function (event, handler) {
        (this.handlers[event] = this.handlers[event] || []).push(handler);
        return this;
    };

    MLSocket.prototype.fire = function (event, data) {
        (this.handlers[event] || []).forEach(function (handler) {
            try {
                handler(data);
            } catch (error) {
                console.error('Handler of "' + event + '" failed', error);
            }
        });
    };

    MLSocket.prototype.open = function () {
        var self = this;
        var socket = new WebSocket(this.url);
        this.socket = socket;
        socket.onmessage = function (event) {
            if (typeof event.data === 'string') self.receive(event.data);
        };
        socket.onclose = function () {
            if (self.socket !== socket) return;
            self.stopPing();
            var wasConnected = self.connected;
            self.connected = false;
            self.acks = {};
            if (wasConnected) self.fire('disconnect');
            else if (!self.closed) self.fire('connect_error');
            if (self.closed) return;
            self.retryTimer = setTimeout(function () { self.open(); }, self.retryDelay);
            self.retryDelay = Math.min(self.retryDelay * 2, 10000);
        };
    };

    MLSocket.prototype.receive = function (packet) {
        var type = packet.charAt(0);
        if (type === '0') {
            this.startPing(JSON.parse(packet.slice(1)));
        } else if (type === '3') {
            clearTimeout(this.pongTimer);
        } else if (type === '1') {
            this.socket.close();
        } else if (type === '4') {
            this.receiveMessage(packet.slice(1));
        }
    };

    MLSocket.prototype.receiveMessage = function (message) {
        var type = message.charAt(0);
        if (type === '0') {
            this.connected = true;
            this.retryDelay = 1000;
            this.fire('connect');
        } else if (type === '1') {
            this.socket.close();
        } else if (type === '2') {
            var event = JSON.parse(message.slice(message.indexOf('[')));
            this.fire(event[0], event[1]);
        } else if (type === '3') {
            var start = message.indexOf('[');
            var id = message.slice(1, start);
            var callback = this.acks[id];
            delete this.acks[id];
            if (callback) callback.apply(null, JSON.parse(message.slice(start)));
        }
    };

    MLSocket.prototype.startPing = function (handshake) {
        var self = this;
        this.stopPing();
        this.pingTimer = setInterval(function () {
            if (self.socket.readyState !== WebSocket.OPEN) return;
            self.socket.send('2');
            clearTimeout(self.pongTimer);
            self.pongTimer = setTimeout(function () { self.socket.close(); }, handshake.pingTimeout);
        }, handshake.pingInterval);
    };

    MLSocket.prototype.stopPing = function () {
        clearInterval(this.pingTimer);
        clearTimeout(this.pongTimer);
    };

    // emit(event), emit(event, data) or emit(event, data, acknowledge)
    MLSocket.prototype.emit = function (event, data, acknowledge) {
        if (!this.connected || this.socket.readyState !== WebSocket.OPEN) return false;
        var id = '';
        if (acknowledge) {
            id = String(this.nextAck++);
            this.acks[id] = acknowledge;
        }
        this.socket.send('42' + id + JSON.stringify(data === undefined ? [event] : [event, data]));
        return true;
    };

    MLSocket.prototype.close = function () {
        this.closed = true;
        clearTimeout(this.retryTimer);
        this.stopPing();
        this.socket.close();
    };

    global.MLSocket = MLSocket;
})(window);
