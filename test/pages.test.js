'use strict';

// The parts of the browser library that do not need a browser.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const window = { navigator: { userAgent: '' } };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/assets/ml-webrtc.js'), 'utf8'), { window });

// Copied through JSON: the objects of the other context have other prototypes.
const parse = (...args) => JSON.parse(JSON.stringify(window.MLWebRTC.parseTurn(...args)));

test('TURN settings in the forms the C++ client understands', () => {
    assert.deepStrictEqual(parse(''), []);
    assert.deepStrictEqual(parse(undefined), []);
    assert.deepStrictEqual(parse('turn:a.example:3478;turns:b.example:5349', 'user', 'word'),
        [{ urls: ['turn:a.example:3478', 'turns:b.example:5349'], username: 'user', credential: 'word' }]);
    assert.deepStrictEqual(parse('one@first:a.example:3478; two@second:b.example:3478'), [
        { urls: ['turn:a.example:3478'], username: 'one', credential: 'first' },
        { urls: ['turn:b.example:3478'], username: 'two', credential: 'second' }
    ]);
    assert.deepStrictEqual(parse('[{"urls":["turn:a.example:3478"],"username":"u","credential":"c"},' +
        '{"url":"stun:s.example:3478"}]'),
    [{ urls: ['turn:a.example:3478'], username: 'u', credential: 'c' }, { urls: ['stun:s.example:3478'] }]);
});

test('TURN settings a browser would refuse are left out', () => {
    assert.deepStrictEqual(parse('turn:a.example:3478'), []);
    assert.deepStrictEqual(parse('a.example:3478', 'user', 'word'), []);
    assert.deepStrictEqual(parse('[not json'), []);
    assert.deepStrictEqual(parse('[null,5,"x"]'), []);
    assert.deepStrictEqual(parse('nonsense@'), []);
});

const turnUrlCases = [
  [
    "legacy TLS credentials",
    "turns:alice@secret:turn.example.com:5349?transport=tcp",
    "turns:turn.example.com:5349?transport=tcp"
  ],
  [
    "explicit plain TURN",
    "turn:alice@secret:turn.example.com:3478?transport=tcp",
    "turn:turn.example.com:3478?transport=tcp"
  ],
  [
    "legacy scheme-less format",
    "alice@secret:turn.example.com:3478",
    "turn:turn.example.com:3478"
  ],
  [
    "RFC credentials and scheme case",
    "TuRnS:alice:secret@turn.example.com:5349",
    "turns:turn.example.com:5349"
  ],
  [
    "query case normalization",
    "turns:alice@secret:turn.example.com:5349?Transport=TCP",
    "turns:turn.example.com:5349?transport=tcp"
  ],
  [
    "UDP query",
    "turn:alice@secret:turn.example.com:3478?transport=udp",
    "turn:turn.example.com:3478?transport=udp"
  ],
  [
    "invalid TLS transport option",
    "turn:alice@secret:turn.example.com:443?transport=tls",
    "turn:turn.example.com:443"
  ],
  [
    "extra options",
    "turns:alice@secret:turn.example.com:443?transport=tcp&ttl=1",
    "turns:turn.example.com:443"
  ],
  [
    "unknown option",
    "turns:alice@secret:turn.example.com:443?ttl=1",
    "turns:turn.example.com:443"
  ],
  [
    "whitespace around entry",
    "  turns:alice@secret:turn.example.com:5349?transport=tcp  ",
    "turns:turn.example.com:5349?transport=tcp"
  ]
];
for (const [name, input, url] of turnUrlCases) {
    test(name, () => {
        assert.deepStrictEqual(parse(input), [{ urls: [url], username: 'alice', credential: 'secret' }]);
    });
}

test('malformed native TURN entries are skipped independently', () => {
    const invalid = ['', 'nonsense', 'nonsense@', 'turns:alice@secret:host:0',
        'turns:alice@secret:host:65536', 'turns:alice@:host:443',
        'turns:alice@secret:host:abc', 'turns:alice@secret:https://host:443'];
    const valid = 'turns:alice@secret:turn.example.com:5349?transport=tcp';
    assert.deepStrictEqual(parse([...invalid, valid].join(';')), [
        { urls: ['turns:turn.example.com:5349?transport=tcp'], username: 'alice', credential: 'secret' }
    ]);
});
