'use strict';

// The HTTPS certificate: reading it, reporting what clients would reject, and picking up
// renewed files without a restart.

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const tls = require('tls');

const DAY = 24 * 60 * 60 * 1000;
const EXPIRY_WARNING_DAYS = 21;
const DEFAULT_RELOAD_SECONDS = 60;

function readPem(rootDir, file) {
    if (!file) throw new Error('"server.secure" is true, so "server.key" and "server.cert" must name PEM files.');
    const full = path.resolve(rootDir, file);
    try {
        return fs.readFileSync(full);
    } catch (error) {
        const reason = error.code === 'EACCES'
            ? 'The server user may not read it (in Docker that is user id 1000).'
            : error.code === 'ENOENT' ? 'There is no such file.' : error.message;
        throw new Error('Cannot read the TLS file ' + full + '. ' + reason + ' See "HTTPS" in README.md.');
    }
}

function tlsOptions(settings, rootDir) {
    // Older builds of the C++ WebRTC 1.0 client only offer TLS 1.0, which current Node.js
    // refuses by default.
    const minVersion = settings.minTlsVersion || 'TLSv1';
    const legacy = minVersion === 'TLSv1' || minVersion === 'TLSv1.1';
    const options = {
        key: readPem(rootDir, settings.key),
        cert: readPem(rootDir, settings.cert),
        passphrase: settings.password || undefined,
        minVersion,
        ciphers: settings.ciphers || (legacy ? 'DEFAULT:@SECLEVEL=0' : undefined)
    };
    try {
        tls.createSecureContext(options);
    } catch (error) {
        throw new Error('Cannot use the TLS certificate ' + settings.cert + ' with the key ' + settings.key +
            ': ' + error.message);
    }
    return options;
}

// What is wrong with the first certificate of a PEM chain, for a server reached as "domain".
function certificateWarnings(pem, domain, now = Date.now()) {
    const certificate = new crypto.X509Certificate(pem);
    const warnings = [];
    const days = Math.floor((Date.parse(certificate.validTo) - now) / DAY);
    if (days < 0) warnings.push('The certificate expired on ' + certificate.validTo + '.');
    else if (days < EXPIRY_WARNING_DAYS) warnings.push('The certificate expires in ' + days + ' day(s), on ' + certificate.validTo + '.');
    if (Date.parse(certificate.validFrom) > now) warnings.push('The certificate is not valid before ' + certificate.validFrom + '.');
    if (domain && !(net.isIP(domain) ? certificate.checkIP(domain) : certificate.checkHost(domain))) {
        warnings.push('The certificate does not cover ' + domain + ' (it is for ' +
            (certificate.subjectAltName || certificate.subject) + '). Clients will reject it.');
    }
    return warnings;
}

// Reports problems of the loaded certificate and replaces it when the files change. Returns
// { reload(), stop() }.
function watchCertificate(server, settings, rootDir, loaded, log) {
    let current = loaded;
    let lastProblem = '';
    const report = (options) => certificateWarnings(options.cert, settings.domain)
        .forEach((warning) => log('WARNING: ' + warning));

    function reload() {
        let next;
        try {
            // Also rejects a certificate and key that do not belong together, which happens
            // while a renewal has replaced only one of the two files.
            next = tlsOptions(settings, rootDir);
        } catch (error) {
            if (error.message !== lastProblem) log('Keeping the previous certificate. ' + error.message);
            lastProblem = error.message;
            return false;
        }
        lastProblem = '';
        if (next.cert.equals(current.cert) && next.key.equals(current.key)) return false;
        server.setSecureContext(next);
        current = next;
        log('Loaded the renewed TLS certificate');
        report(next);
        return true;
    }

    report(current);
    const timer = setInterval(reload, (settings.certReloadSeconds || DEFAULT_RELOAD_SECONDS) * 1000);
    // Once a day is enough to remind of an approaching expiry.
    const reminder = setInterval(() => report(current), DAY);
    timer.unref();
    reminder.unref();
    return {
        reload,
        stop() {
            clearInterval(timer);
            clearInterval(reminder);
        }
    };
}

module.exports = { tlsOptions, certificateWarnings, watchCertificate };
