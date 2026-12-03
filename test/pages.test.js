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
