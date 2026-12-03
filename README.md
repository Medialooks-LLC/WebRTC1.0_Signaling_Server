# Medialooks WebRTC 1.0 signaling server

Signaling server and browser pages for the classic (1.0) Medialooks WebRTC components.
For WebRTC 2.0 use the separate WebRTC 2.0 signaling server.

The server needs only Node.js. It has no npm dependencies, so there is no `npm install` step
(except for the optional [Janus and Wowza](#janus-and-wowza) bridges).

## Quick start with Docker

For production use the Docker image. Get the deploy bundle from the
[releases page](https://github.com/Medialooks-LLC/WebRTC1.0_Signaling_Server/releases), put your
certificate into `certs/fullchain.pem` and `certs/privkey.pem`, then:

    cp .env.example .env        # set DOMAIN=signal.example.com
    docker compose up -d

**[DEPLOY.md](DEPLOY.md) is the full instruction**: certificates (including Let's Encrypt), all
settings, TURN, updates, security and troubleshooting.

## Running

Node.js 16 or newer is required (tested with Node.js 24 and 25).

    node server.js

Then open <http://localhost:8888>.

The Medialooks C++ / .NET client connects over TLS only, so run the server with HTTPS for it.

## HTTPS

1. Create a certificate, either with `bash scripts/generate-ssl-certs.sh` or with OpenSSL directly:

       openssl req -x509 -newkey rsa:2048 -nodes -days 825 -subj "/CN=localhost" -keyout config/sslcerts/key.pem -out config/sslcerts/cert.pem

   (create the `config/sslcerts` folder first). Browsers warn about a self-signed certificate;
   use a certificate from a trusted authority for real deployments.

2. Start with the production configuration (port 8889).

   PowerShell:

       $env:NODE_ENV = "production"; node server.js

   bash:

       NODE_ENV=production node server.js

Browsers also require HTTPS for camera and screen capture on any address other than `localhost`.

### TLS versions

Older builds of the C++ client only offer TLS 1.0, so by default the server accepts TLS 1.0 and
later, with OpenSSL security level 0 to make that possible. TLS 1.0 and 1.1 are obsolete. If all
your clients support TLS 1.2 (component version 2.12.1 does), add this to the `server` section of
the configuration:

    "minTlsVersion": "TLSv1.2"

## Addresses and pages

A peer is addressed as `server/room/peer-name`.

| Address | Page |
| --- | --- |
| `/` | start page with links for a room and peer |
| `/streamer` | publish a camera, a screen or a test pattern |
| `/room/peer-name` | viewer for that peer, or the duplex page if the peer is in `duplex` or `any` mode |
| `/room/peer-name?page=viewer` or `?page=duplex` | the chosen page |

Query parameters:

| Page | Parameters |
| --- | --- |
| all | `signaling` (address of another signaling server), `name` (your own name) |
| streamer | `room`, `source` (`camera`, `screen`, `test`), `vidEncoder` (`vp8`, `vp9`, `h264`), `vidBitrate` (for example `800K`, `4M`), `audEncoder`, `audBitrate`, `autostart=1`, `multicast=janus` |
| duplex | `source` (`camera`, `screen`, `test`, `none`) |

The viewer, duplex and streamer pages have a **TURN server** box for an additional TURN server.
It is stored in the browser and published to the room, so that a C++ client called from the page
uses it too. The pages also use the TURN settings that the peer they connect with publishes.

The pages are in `public/`. `public/assets/ml-webrtc.js` is the client library they use; it needs
no other scripts apart from `ml-socket.js` and can be used in your own pages.

Messages sent from these pages to C++ clients have characters outside the Basic Multilingual
Plane (emoji, for example) replaced, because the C++ client cannot decode them.

## C++ / .NET clients

Receiver:

    webRTC.Login("https://server:8889/room", "MyName", out id);
    webRTC.ConnectToPeer("StreamName");

Streamer (`MWebRTC_Plugin` added to a source object):

    webRTC.Login("https://server:8889/room/StreamName", "", out id);

WebRTC 2.0 cannot work with this server. The objects must use the WebRTC 1.0 core, selected by
`webrtc20.enabled=false` (the default). Saved settings under
`HKEY_CURRENT_USER\Software\Medialooks\WebRTC` can turn that property on, and `Login` to this
server then times out. In that case set the property to `false` before calling `Login`.

## Configuration

`config/development.json` is used by default. `NODE_ENV=production` (or any other name) selects
`config/<name>.json`, and `SIGNALING_CONFIG` can name another file. Environment variables
override single settings: `PORT`, `DOMAIN`, `PUBLIC_PORT`, `SECURE`, `SSL_CERT`, `SSL_KEY`,
`SSL_PASSPHRASE`, `MIN_TLS_VERSION`, `CERT_RELOAD_SECONDS`, `STUN_URLS`, `TURN_URLS`,
`TURN_SECRET`, `TURN_USERNAME`, `TURN_PASSWORD`, `TURN_EXPIRY`, `TURN_ORIGINS`,
`TURN_FOR_SDK_CLIENTS` and `MAX_CLIENTS_PER_ROOM` (their meaning is in [DEPLOY.md](DEPLOY.md#4-configure)).

| Setting | Meaning |
| --- | --- |
| `server.port` | listening port |
| `server.secure` | `true` for HTTPS |
| `server.key`, `server.cert` | PEM files, relative to this folder |
| `server.password` | passphrase of the key |
| `server.domain` | public host name; the server warns if the certificate does not cover it |
| `server.certReloadSeconds` | how often to look for renewed certificate files (60) |
| `server.minTlsVersion`, `server.ciphers` | see [TLS versions](#tls-versions) |
| `server.pingInterval`, `server.pingTimeout` | keep-alive timing in milliseconds (25000 and 60000 by default) |
| `rooms.maxClients` | maximum number of clients per room, 0 for no limit |
| `stunservers` | list of STUN servers sent to the clients |
| `turnservers` | list of TURN servers, each with `urls` and either `username` and `credential`, or a shared `secret` (and `expiry` in seconds) for [time limited credentials](https://tools.ietf.org/html/draft-uberti-behave-turn-rest-00) |
| `turnorigins` | if present, only pages from these origins receive TURN credentials |
| `turnForSdkClients` | `false` stops the server from passing TURN settings to C++ clients, see [TURN](DEPLOY.md#who-uses-which-turn-server) |
| `janusservers`, `wowzaservers` | see [Janus and Wowza](#janus-and-wowza) |
| `uid` | user to switch to after the port is opened (not on Windows) |

A TURN server entry looks like this:

    "turnservers": [
        { "urls": ["turn:turn.example.com:3478"], "secret": "shared-secret", "expiry": 86400 }
    ]

## Janus and Wowza

The bridges in `lib/multicast/` are loaded only when a client asks for them. Janus needs extra
packages:

    npm install jsdom@11.2.0 jquery@3.2.1 websocket@1.0.29

Wowza uses the WebSocket support built into Node.js 22 and newer; on older versions it needs the
`websocket` package. Neither bridge has been verified against a live Janus or Wowza server since
the server was rewritten.

## Your own SimpleWebRTC pages

The former pages were replaced, but `/simplewebrtc.bundle.js`, `/jquery.min.js` and `/style.css`
are still served and the bundle still works with this server. One limitation of that bundle: it
reports remote video only when the other side sends audio and video as separate streams. C++
streamers do; a browser that publishes both in one stream, as the streamer page here does, shows no
video in such a page. Use `ml-webrtc.js` to watch those.

## Docker

The image listens with HTTPS on port 8889, reads the certificate from `/certs` and is configured
with environment variables (`config/docker.json` holds its defaults). See [DEPLOY.md](DEPLOY.md).

    docker build -t ghcr.io/medialooks-llc/webrtc1-signaling-server:1.1.0 .
    docker run -p 443:8889 -e DOMAIN=signal.example.com -v /path/to/certs:/certs:ro         ghcr.io/medialooks-llc/webrtc1-signaling-server:1.1.0

`GET /healthz` answers `{"status":"ok"}`.

## Tests

    node --test

The tests need Node.js 22 or newer. The certificate test is skipped if `openssl` is not found.

## Releases

Pushing a tag `vX.Y.Z` that matches the version in `package.json` runs
`.github/workflows/release.yml`: tests, image build, a check that the container serves HTTPS, a
GitHub release with the image and the deploy bundle, and a push to the GitHub Container Registry.

## Origin

The signaling protocol follows [signalmaster](https://github.com/andyet/signalmaster) by
&yet (MIT license, see `LICENSE`).
