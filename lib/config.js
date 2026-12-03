'use strict';

// Loads config/<NODE_ENV>.json (development by default), the same files and format as before.
// SIGNALING_CONFIG selects another file (a name in config/ or a path to a .json file), and
// environment variables override single settings, which is how the Docker image is configured.

const fs = require('fs');
const path = require('path');

const ALIASES = { dev: 'development', prod: 'production' };

// An empty value counts as "not set": Docker Compose passes unset variables as empty strings.
function value(env, name) {
    const text = env[name] === undefined ? '' : String(env[name]).trim();
    return text.length ? text : undefined;
}

function flag(env, name) {
    const text = value(env, name);
    if (text === undefined) return undefined;
    if (/^(1|true|yes|on)$/i.test(text)) return true;
    if (/^(0|false|no|off)$/i.test(text)) return false;
    throw new Error(name + ' must be true or false, not "' + text + '".');
}

function number(env, name, minimum) {
    const text = value(env, name);
    if (text === undefined) return undefined;
    if (!/^\d+$/.test(text) || Number(text) < minimum) {
        throw new Error(name + ' must be a whole number of at least ' + minimum + ', not "' + text + '".');
    }
    return Number(text);
}

// Comma or space separated; "none" means an empty list.
function list(env, name) {
    const text = value(env, name);
    if (text === undefined) return undefined;
    return text.toLowerCase() === 'none' ? [] : text.split(/[\s,]+/).filter(Boolean);
}

function hostName(env) {
    const domain = value(env, 'DOMAIN');
    if (domain === undefined) return undefined;
    if (!/^[a-z0-9_]([a-z0-9_.-]*[a-z0-9_])?$/i.test(domain)) {
        throw new Error('DOMAIN must be a host name such as signal.example.com (no https://, port or path), not "' +
            domain + '".');
    }
    return domain.toLowerCase();
}

function turnFromEnvironment(env) {
    const urls = list(env, 'TURN_URLS');
    const secret = value(env, 'TURN_SECRET');
    const username = value(env, 'TURN_USERNAME');
    const credential = value(env, 'TURN_PASSWORD');
    if (urls === undefined) {
        if (secret || username || credential) throw new Error('TURN credentials are set but TURN_URLS is empty.');
        return undefined;
    }
    if (!urls.length) return [];
    if (secret) return [{ urls, secret, expiry: number(env, 'TURN_EXPIRY', 60) }];
    if (username && credential) return [{ urls, username, credential }];
    throw new Error('TURN_URLS is set: give either TURN_SECRET, or TURN_USERNAME and TURN_PASSWORD.');
}

function janusFromEnvironment(env) {
    const urls = list(env, 'JANUS_URLS');
    if (urls === undefined) return undefined;
    const wrong = urls.find((url) => !/^(ws|wss|http|https):\/\/\S+$/i.test(url));
    if (wrong) throw new Error('JANUS_URLS must hold ws://, wss://, http:// or https:// addresses, not "' + wrong + '".');
    return urls.map((url) => ({ url }));
}

function applyEnvironment(config, env) {
    const server = config.server;
    const assign = (target, key, setting) => { if (setting !== undefined) target[key] = setting; };

    assign(server, 'domain', hostName(env));
    assign(server, 'secure', flag(env, 'SECURE'));
    assign(server, 'port', number(env, 'PORT', 0));
    assign(server, 'publicPort', number(env, 'PUBLIC_PORT', 1));
    assign(server, 'cert', value(env, 'SSL_CERT'));
    assign(server, 'key', value(env, 'SSL_KEY'));
    // Not trimmed: spaces may be part of a passphrase.
    assign(server, 'password', env.SSL_PASSPHRASE || undefined);
    assign(server, 'minTlsVersion', value(env, 'MIN_TLS_VERSION'));
    assign(server, 'certReloadSeconds', number(env, 'CERT_RELOAD_SECONDS', 1));

    const stun = list(env, 'STUN_URLS');
    if (stun !== undefined) config.stunservers = stun.map((url) => ({ url }));
    assign(config, 'turnservers', turnFromEnvironment(env));
    assign(config, 'turnorigins', list(env, 'TURN_ORIGINS'));
    assign(config, 'turnForSdkClients', flag(env, 'TURN_FOR_SDK_CLIENTS'));
    assign(config, 'janusservers', janusFromEnvironment(env));

    const maxClients = number(env, 'MAX_CLIENTS_PER_ROOM', 0);
    if (maxClients !== undefined) config.rooms = Object.assign({}, config.rooms, { maxClients });
}

function loadConfig(rootDir, env) {
    const requested = value(env, 'SIGNALING_CONFIG') || value(env, 'NODE_ENV') || 'development';
    const name = ALIASES[requested] || requested;
    const file = /\.json$/i.test(name) ? path.resolve(rootDir, name) : path.join(rootDir, 'config', name + '.json');
    let config;
    try {
        config = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
        throw new Error('Cannot load configuration ' + file + ': ' + error.message);
    }
    config.server = config.server || {};
    applyEnvironment(config, env);
    const port = parseInt(config.server.port, 10);
    config.server.port = Number.isInteger(port) ? port : (config.server.secure ? 8889 : 8888);
    return { name, config };
}

// The address people and clients use, for messages.
function publicUrl(server, listeningPort) {
    const port = server.publicPort || listeningPort || server.port;
    // Plain HTTP published on port 443 means that a proxy in front adds the TLS.
    const secure = server.secure || port === 443;
    const standard = secure ? 443 : 80;
    return (secure ? 'https' : 'http') + '://' + (server.domain || 'localhost') + (port === standard ? '' : ':' + port);
}

module.exports = { loadConfig, publicUrl };
