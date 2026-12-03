'use strict';

// The HTTP(S) server: the signaling protocol under /socket.io and the browser pages.

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const websocket = require('./websocket');
const { tlsOptions, watchCertificate } = require('./tls');
const { SocketServer } = require('./socket-server');
const { Signaling } = require('./signaling');

const TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8'
};

const ASSETS = {
    '/ml-assets/app.css': 'public/assets/app.css',
    '/ml-assets/ml-socket.js': 'public/assets/ml-socket.js',
    '/ml-assets/ml-webrtc.js': 'public/assets/ml-webrtc.js',
    '/ml-assets/ml-page.js': 'public/assets/ml-page.js'
};

// Files of the former pages, still served for customers' own pages that refer to them.
const LEGACY_ASSETS = {
    '/style.css': 'css/style.css',
    '/simplewebrtc.bundle.js': 'js/simplewebrtc.bundle.js',
    '/jquery.min.js': 'js/jquery.min.js'
};

const PAGES = {
    index: 'public/index.html',
    viewer: 'public/viewer.html',
    duplex: 'public/duplex.html',
    streamer: 'public/streamer.html'
};

function parseUrl(url) {
    try {
        return new URL(url.startsWith('/') ? 'http://localhost' + url : url);
    } catch (error) {
        return null;
    }
}

function decode(segment) {
    try {
        return decodeURIComponent(segment);
    } catch (error) {
        return segment;
    }
}

// The page for /room/target depends on what the target currently is.
function choosePage(signaling, url) {
    const requested = url.searchParams.get('page');
    if (Object.prototype.hasOwnProperty.call(PAGES, requested)) return requested;
    const segments = url.pathname.split('/');
    const peer = signaling.findPeer(decode(segments[1]), decode(segments[2]));
    const mode = String((peer && peer.props.mode) || '').toLowerCase();
    return mode === 'any' || mode === 'duplex' ? 'duplex' : 'viewer';
}

function route(signaling, url) {
    const pathname = url.pathname;
    if (Object.prototype.hasOwnProperty.call(ASSETS, pathname)) return ASSETS[pathname];
    const legacy = Object.keys(LEGACY_ASSETS).find((suffix) => pathname.endsWith(suffix));
    if (legacy) return LEGACY_ASSETS[legacy];
    const segments = pathname.split('/');
    if (segments.length > 2) return PAGES[choosePage(signaling, url)];
    if (segments[1] === 'streamer') return PAGES.streamer;
    return PAGES.index;
}

function send(response, status, type, body, headOnly) {
    response.writeHead(status, {
        'Content-Type': type,
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff'
    });
    response.end(headOnly ? undefined : body);
}

function servePage(rootDir, signaling, url, request, response) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
        return send(response, 405, 'text/plain', 'Method not allowed');
    }
    if (url.pathname === '/favicon.ico') {
        response.writeHead(204);
        return response.end();
    }
    const file = route(signaling, url);
    fs.readFile(path.join(rootDir, file), (error, content) => {
        if (error) return send(response, 404, 'text/plain', 'Not found');
        send(response, 200, TYPES[path.extname(file)], content, request.method === 'HEAD');
    });
}

function createApp(config, options) {
    const rootDir = options.rootDir;
    const log = options.log || console.log;
    const settings = config.server || {};
    const sockets = new SocketServer({
        pingInterval: settings.pingInterval,
        pingTimeout: settings.pingTimeout,
        log
    });
    const signaling = new Signaling(sockets, config, log);

    const handle = (request, response) => {
        const url = parseUrl(request.url);
        if (!url) return send(response, 400, 'text/plain', 'Bad request');
        if (sockets.matches(url.pathname)) return sockets.handleRequest(request, response, url);
        // For container health checks, load balancers and monitoring.
        if (url.pathname === '/healthz') {
            return send(response, 200, 'application/json', '{"status":"ok"}', request.method === 'HEAD');
        }
        servePage(rootDir, signaling, url, request, response);
    };
    const credentials = settings.secure ? tlsOptions(settings, rootDir) : null;
    const server = credentials ? https.createServer(credentials, handle) : http.createServer(handle);
    const certificate = credentials ? watchCertificate(server, settings, rootDir, credentials, log) : null;

    server.on('upgrade', (request, socket, head) => {
        socket.on('error', () => socket.destroy());
        const url = parseUrl(request.url);
        if (!url || !sockets.matches(url.pathname)) return websocket.reject(socket, '404 Not Found');
        sockets.handleUpgrade(request, socket, head, url);
    });

    const close = () => new Promise((resolve) => {
        if (certificate) certificate.stop();
        sockets.close();
        server.close(() => resolve());
        if (server.closeAllConnections) server.closeAllConnections();
    });

    const reloadCertificate = () => !!certificate && certificate.reload();

    return { server, sockets, signaling, close, reloadCertificate };
}

module.exports = { createApp };
