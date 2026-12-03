'use strict';

// Medialooks WebRTC 1.0 signaling server. Run with "node server.js"; see README.md.

const { loadConfig, publicUrl } = require('./lib/config');
const { createApp } = require('./lib/app');

// "docker stop" and service managers expect the process to be gone within about ten seconds.
const SHUTDOWN_LIMIT_MS = 5000;

try {
    const { name, config } = loadConfig(__dirname, process.env);
    const app = createApp(config, { rootDir: __dirname });
    app.server.on('error', (error) => {
        console.error('Cannot start the signaling server: ' + error.message);
        process.exit(1);
    });
    app.server.listen(config.server.port, () => {
        if (config.uid && process.setuid) process.setuid(config.uid);
        const listening = app.server.address().port;
        console.log('Medialooks WebRTC signaling server (' + name + ') is listening on port ' + listening +
            (config.server.secure ? ' (HTTPS)' : ' (HTTP)'));
        console.log('Address for browsers and clients: ' + publicUrl(config.server, listening));
    });

    let stopping = false;
    const stop = (signal) => {
        if (stopping) return;
        stopping = true;
        console.log('Received ' + signal + ', closing');
        setTimeout(() => process.exit(0), SHUTDOWN_LIMIT_MS).unref();
        app.close().then(() => process.exit(0));
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    // Renewed certificates are noticed by themselves; SIGHUP loads them at once. Windows uses
    // this signal for a closing console window instead.
    if (process.platform !== 'win32') process.on('SIGHUP', () => app.reloadCertificate());
} catch (error) {
    console.error(error.message);
    process.exit(1);
}
