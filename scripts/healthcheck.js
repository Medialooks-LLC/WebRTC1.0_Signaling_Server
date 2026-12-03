'use strict';

// Used by the Docker HEALTHCHECK: asks the server in this container whether it answers.

const path = require('path');
const { loadConfig } = require('../lib/config');

const { config } = loadConfig(path.join(__dirname, '..'), process.env);
const client = require(config.server.secure ? 'https' : 'http');

// The certificate is issued for the public name, not for the loopback address asked here.
const request = client.get({
    host: '127.0.0.1',
    port: config.server.port,
    path: '/healthz',
    timeout: 4000,
    rejectUnauthorized: false,
    agent: false
}, (response) => {
    response.resume();
    process.exitCode = response.statusCode === 200 ? 0 : 1;
});
request.on('timeout', () => request.destroy(new Error('No answer in time')));
request.on('error', (error) => {
    console.error(error.message);
    process.exitCode = 1;
});
