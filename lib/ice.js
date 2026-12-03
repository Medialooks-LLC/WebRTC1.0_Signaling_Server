'use strict';

// STUN/TURN information sent to every client when it connects.

const crypto = require('crypto');

const DEFAULT_EXPIRY_SECONDS = 86400;

function isText(value) {
    return typeof value === 'string' && value.length > 0;
}

function stunServers(config) {
    return config.stunservers || [];
}

// TURN credentials: either static ones from the configuration, or time limited ones derived
// from a shared secret (draft-uberti-behave-turn-rest).
function turnServers(config, origin) {
    if (config.turnorigins && config.turnorigins.indexOf(origin) === -1) return [];
    const result = [];
    (config.turnservers || []).forEach((server) => {
        const urls = server.urls || server.url;
        if (isText(server.username) && isText(server.credential)) {
            result.push({ username: server.username, credential: server.credential, urls });
        } else if (isText(server.secret)) {
            const username = String(Math.floor(Date.now() / 1000) + (server.expiry || DEFAULT_EXPIRY_SECONDS));
            const credential = crypto.createHmac('sha1', server.secret).update(username).digest('base64');
            result.push({ username, credential, urls });
        }
    });
    return result;
}

// The TURN settings to put on the other room members when a C++ client is told about them.
//
// The shipped C++ clients publish empty "turn_server" properties unless the application sets them,
// and for them an empty property is a setting: they then use no TURN server at all, not even the
// one announced by this server. A C++ client that answers a call does take the TURN settings of
// the calling member, so members without any are given the client's own, or else this server's.
function turnForSdkClient(config, ownProps, origin) {
    if (config.turnForSdkClients === false || ownProps.peerType !== 'cpp') return null;
    if (isText(ownProps.turn_server)) {
        return {
            turn_server: ownProps.turn_server,
            turn_user: ownProps.turn_user || '',
            turn_password: ownProps.turn_password || ''
        };
    }
    const servers = turnServers(config, origin)
        // The C++ client reads "urls" only as a list.
        .map((server) => Object.assign({}, server, { urls: [].concat(server.urls || []) }));
    if (!servers.length) return null;
    return { turn_server: JSON.stringify(servers), turn_user: '', turn_password: '' };
}

module.exports = { stunServers, turnServers, turnForSdkClient };
