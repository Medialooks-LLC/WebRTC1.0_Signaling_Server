# Medialooks WebRTC 1.0 signaling server

Signaling server and web pages for the Medialooks WebRTC 1.0 components. WebRTC 2.0 components
cannot use it; they need the WebRTC 2.0 signaling server.

## Install with Docker (recommended)

Download the image and the deploy bundle from the
[releases page](https://github.com/Medialooks-LLC/WebRTC1.0_Signaling_Server/releases) and follow
**[DEPLOY.md](DEPLOY.md)**: domain name, SSL certificate, TURN server and updates.

## Run without Docker

You need Node.js 16 or newer. There is nothing else to install.

    node server.js

This serves <http://localhost:8888>, enough to try the web pages on the same computer.

The C++ / .NET components connect over HTTPS only, and browsers require HTTPS for the camera and
screen capture. Put your certificate into `config/sslcerts/cert.pem` and its key into
`config/sslcerts/key.pem`, then start with the production configuration (port 8889).

PowerShell:

    $env:NODE_ENV = "production"; node server.js

bash:

    NODE_ENV=production node server.js

For a test certificate run `bash scripts/generate-ssl-certs.sh`; browsers warn about it.

## Connect the C++ / .NET components

Streamer (`MWebRTC_Plugin` added to a source object):

    webRTC.Login("https://signal.example.com:8889/room/StreamName", "", out id);

Receiver:

    webRTC.Login("https://signal.example.com:8889/room", "MyName", out id);
    webRTC.ConnectToPeer("StreamName");

The components must use WebRTC 1.0: `webrtc20.enabled=false`, the default. Saved settings under
`HKEY_CURRENT_USER\Software\Medialooks\WebRTC` can turn it on, and `Login` to this server then
times out. In that case set the property to `false` before `Login`.

## Web pages

| Address | Page |
| --- | --- |
| `/` | start page |
| `/streamer` | publish a camera, a screen or a test pattern |
| `/room/peer-name` | watch that peer; a two-way page if the peer is in `duplex` or `any` mode |

The pages fit phones, tablets and computers. On a phone with two cameras the streamer and two-way
pages have a "Switch camera" button; sharing the screen is not offered on phones and tablets.

Parameters you can add to an address:

| Page | Parameters |
| --- | --- |
| all | `name` (your own name), `signaling` (address of another signaling server) |
| `/room/peer-name` | `page=viewer` or `page=duplex` to choose the page |
| streamer | `room`, `source` (`camera`, `screen`, `test`), `vidEncoder` (`vp8`, `vp9`, `h264`), `vidBitrate` (for example `800K`, `4M`), `audEncoder`, `audBitrate`, `autostart=1`, `multicast=janus` |
| two-way | `source` (`camera`, `screen`, `test`, `none`) |

Web pages of your own can load `/ml-assets/ml-socket.js` and `/ml-assets/ml-webrtc.js` from this
server, as its pages do.

## Settings

With Docker everything is set in the `.env` file, see [DEPLOY.md](DEPLOY.md#4-configure). Without
Docker edit `config/production.json` (HTTPS) or `config/development.json` (HTTP).

| Setting | Meaning |
| --- | --- |
| `server.port` | listening port |
| `server.secure` | `true` for HTTPS |
| `server.cert`, `server.key`, `server.password` | certificate, private key and its passphrase |
| `server.minTlsVersion` | by default TLS 1.0 is accepted for old components; set `"TLSv1.2"` if yours support it (version 2.12.1 does) |
| `rooms.maxClients` | maximum number of clients in a room, 0 for no limit |
| `stunservers` | STUN servers sent to the clients |
| `turnservers` | TURN servers, see [TURN server](#turn-server) |
| `turnorigins` | if present, only web pages from these addresses receive TURN credentials |
| `turnForSdkClients` | `false` stops passing TURN settings to C++ components |
| `janusservers` | Janus servers, see [Janus multicast](#janus-multicast) |

## TURN server

Audio and video go directly between the clients. Where that is impossible, for example behind
strict firewalls, a TURN server has to relay them. It is not part of this server. Add yours with
`TURN_URLS` in `.env`, or in the configuration file:

    "turnservers": [
        { "urls": ["turn:turn.example.com:3478"], "secret": "shared-secret", "expiry": 86400 }
    ]

Use `username` and `credential` instead of `secret` for a fixed account. Web pages and C++
components that are called use this server. A C++ component that makes the call needs its own
`turn_server` property; details are in [DEPLOY.md](DEPLOY.md#who-uses-which-turn-server).

## Janus multicast

With a [Janus](https://janus.conf.meetecho.com/) server (videoroom plugin) a sender uploads its
stream once and Janus serves all receivers.

1. Tell the signaling server where Janus is. With Docker set `JANUS_URLS=ws://janus.example.com:8188`
   in `.env`; without Docker add it to the configuration file:

       "janusservers": [ { "url": "ws://janus.example.com:8188" } ]

2. On the sending component set the property `multicast_type` to `janus` before `Login`. On the
   web streamer page add `?multicast=janus` to the address. Receivers connect as usual.

The server connects only to the Janus servers listed there. The component property
`multicast_server` can choose one of them; another address is replaced by the first one. The names
of senders and receivers may contain only letters and digits. `ws://` and `wss://` addresses need
Node.js 22 or newer (the Docker image has it); `http://` and `https://` need Node.js 18.

## License

MIT, see [LICENSE](LICENSE). The signaling protocol follows
[signalmaster](https://github.com/andyet/signalmaster) by &yet.
