'use strict';

// Deployment: settings from the environment, the health check and the TLS certificate.

const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const tls = require('tls');
const { createApp } = require('../lib/app');
const { loadConfig, publicUrl } = require('../lib/config');
const { certificateWarnings } = require('../lib/tls');

const ROOT = path.join(__dirname, '..');
const load = (env) => loadConfig(ROOT, Object.assign({ SIGNALING_CONFIG: 'docker' }, env)).config;

test('environment variables override the configuration file', () => {
    const config = load({
        DOMAIN: 'Signal.Example.com', PUBLIC_PORT: '443', SSL_CERT: '/certs/a.pem', SSL_KEY: '/certs/b.pem',
        MIN_TLS_VERSION: 'TLSv1.2', TURN_URLS: 'turn:t.example.com:3478, turns:t.example.com:5349',
        TURN_SECRET: 'shared', TURN_EXPIRY: '600', STUN_URLS: 'none', MAX_CLIENTS_PER_ROOM: '4',
        TURN_ORIGINS: 'https://www.example.com', TURN_FOR_SDK_CLIENTS: 'false',
        JANUS_URLS: 'ws://janus.example.com:8188, https://janus.example.com/janus'
    });
    assert.strictEqual(config.server.domain, 'signal.example.com');
    assert.strictEqual(config.server.cert, '/certs/a.pem');
    assert.strictEqual(config.server.key, '/certs/b.pem');
    assert.strictEqual(config.server.minTlsVersion, 'TLSv1.2');
    assert.deepStrictEqual(config.turnservers, [{
        urls: ['turn:t.example.com:3478', 'turns:t.example.com:5349'], secret: 'shared', expiry: 600
    }]);
    assert.deepStrictEqual(config.stunservers, []);
    assert.strictEqual(config.rooms.maxClients, 4);
    assert.deepStrictEqual(config.turnorigins, ['https://www.example.com']);
    assert.strictEqual(config.turnForSdkClients, false);
    assert.deepStrictEqual(config.janusservers,
        [{ url: 'ws://janus.example.com:8188' }, { url: 'https://janus.example.com/janus' }]);
});

test('empty variables, as passed by Docker Compose, change nothing', () => {
    const names = ['DOMAIN', 'PUBLIC_PORT', 'SSL_PASSPHRASE', 'SECURE', 'MIN_TLS_VERSION', 'STUN_URLS', 'TURN_URLS',
        'TURN_SECRET', 'TURN_USERNAME', 'TURN_PASSWORD', 'TURN_EXPIRY', 'TURN_ORIGINS', 'TURN_FOR_SDK_CLIENTS',
        'MAX_CLIENTS_PER_ROOM', 'JANUS_URLS'];
    const empty = {};
    names.forEach((name) => { empty[name] = ''; });
    assert.deepStrictEqual(load(empty), load({}));
});

test('a static TURN account and wrong settings', () => {
    const config = load({ TURN_URLS: 'turn:t.example.com', TURN_USERNAME: 'user', TURN_PASSWORD: 'word' });
    assert.deepStrictEqual(config.turnservers, [{ urls: ['turn:t.example.com'], username: 'user', credential: 'word' }]);
    assert.throws(() => load({ TURN_URLS: 'turn:t.example.com' }), /TURN_SECRET/);
    assert.throws(() => load({ TURN_SECRET: 'shared' }), /TURN_URLS/);
    assert.throws(() => load({ DOMAIN: 'https://signal.example.com' }), /DOMAIN/);
    assert.throws(() => load({ SECURE: 'maybe' }), /SECURE/);
    assert.throws(() => load({ PORT: '80a' }), /PORT/);
    assert.throws(() => load({ JANUS_URLS: 'janus.example.com:8188' }), /JANUS_URLS/);
});

test('public address', () => {
    assert.strictEqual(publicUrl({ secure: true, domain: 'a.example', publicPort: 443 }, 8889), 'https://a.example');
    assert.strictEqual(publicUrl({ secure: true, domain: 'a.example', publicPort: 8443 }, 8889), 'https://a.example:8443');
    assert.strictEqual(publicUrl({ secure: false, domain: 'a.example', publicPort: 443 }, 8889), 'https://a.example');
    assert.strictEqual(publicUrl({ secure: false }, 8888), 'http://localhost:8888');
});

function listen(config, log) {
    const app = createApp(config, { rootDir: ROOT, log: log || (() => {}) });
    return new Promise((resolve) => app.server.listen(0, '127.0.0.1', () => resolve(app)));
}

test('health check', async () => {
    const app = await listen({ server: { secure: false } });
    const response = await fetch('http://127.0.0.1:' + app.server.address().port + '/healthz');
    assert.strictEqual(response.status, 200);
    assert.deepStrictEqual(await response.json(), { status: 'ok' });
    await app.close();
});

function hasOpenSsl() {
    try {
        execFileSync('openssl', ['version'], { stdio: 'ignore' });
        return true;
    } catch (error) {
        return false;
    }
}

function selfSigned(folder, prefix, domain, days) {
    const files = { key: path.join(folder, prefix + '.key'), cert: path.join(folder, prefix + '.crt') };
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', String(days),
        '-subj', '/CN=' + domain, '-addext', 'subjectAltName=DNS:' + domain, '-keyout', files.key, '-out', files.cert],
    { stdio: 'ignore' });
    return files;
}

// The name of the certificate a new connection is given.
function servedName(app, options) {
    return new Promise((resolve, reject) => {
        const socket = tls.connect(Object.assign({
            host: '127.0.0.1', port: app.server.address().port, rejectUnauthorized: false
        }, options), () => {
            resolve(socket.getPeerCertificate().subject.CN);
            socket.destroy();
        });
        socket.on('error', reject);
    });
}

test('certificate: warnings, renewal without restart, old TLS clients', { skip: !hasOpenSsl() && 'no openssl' }, async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'signaling-tls-'));
    try {
        const first = selfSigned(folder, 'first', 'signal.test', 400);
        const second = selfSigned(folder, 'second', 'renewed.test', 5);
        assert.deepStrictEqual(certificateWarnings(fs.readFileSync(first.cert), 'signal.test'), []);
        assert.match(certificateWarnings(fs.readFileSync(first.cert), 'other.test')[0], /does not cover other\.test/);
        assert.match(certificateWarnings(fs.readFileSync(second.cert), 'renewed.test')[0], /expires in/);

        const live = { key: path.join(folder, 'privkey.pem'), cert: path.join(folder, 'fullchain.pem') };
        fs.copyFileSync(first.key, live.key);
        fs.copyFileSync(first.cert, live.cert);
        const lines = [];
        const app = await listen({ server: Object.assign({ secure: true, domain: 'signal.test' }, live) },
            (line) => lines.push(line));
        const oldClient = { minVersion: 'TLSv1', maxVersion: 'TLSv1', ciphers: 'DEFAULT:@SECLEVEL=0' };
        assert.strictEqual(await servedName(app), 'signal.test');
        assert.strictEqual(await servedName(app, oldClient), 'signal.test');
        assert.strictEqual(app.reloadCertificate(), false);

        // Half way through a renewal the two files do not match: the old pair stays.
        fs.copyFileSync(second.cert, live.cert);
        assert.strictEqual(app.reloadCertificate(), false);
        assert.strictEqual(await servedName(app), 'signal.test');

        fs.copyFileSync(second.key, live.key);
        assert.strictEqual(app.reloadCertificate(), true);
        assert.strictEqual(await servedName(app), 'renewed.test');
        assert.strictEqual(await servedName(app, oldClient), 'renewed.test');
        assert.ok(lines.some((line) => /does not cover signal\.test/.test(line)));

        const status = await new Promise((resolve, reject) => https.get({
            host: '127.0.0.1', port: app.server.address().port, path: '/healthz', rejectUnauthorized: false, agent: false
        }, (response) => { response.resume(); resolve(response.statusCode); }).on('error', reject));
        assert.strictEqual(status, 200);
        await app.close();
    } finally {
        fs.rmSync(folder, { recursive: true, force: true });
    }
});
