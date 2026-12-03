Signaling server and browser pages for the classic (1.0) Medialooks WebRTC components.

## Changed in this version

- The files of the former SimpleWebRTC pages (`/simplewebrtc.bundle.js`, `/jquery.min.js`,
  `/style.css`) are no longer served. Own pages that load them must bring their own copies or move
  to `ml-webrtc.js`.
- Wowza support is removed.
- Janus multicast no longer needs extra packages and is part of the Docker image. List your Janus
  server in `JANUS_URLS`; the server no longer connects to addresses that only a client names.

## Files

| File | Contents |
| --- | --- |
| `webrtc1-signaling-server-{{VERSION}}-docker-amd64.tar.gz` | Docker image `ghcr.io/medialooks-llc/webrtc1-signaling-server:{{VERSION}}` (Linux, x86-64) |
| `webrtc1-signaling-server-{{VERSION}}-deploy.zip` | `docker-compose.yml`, `.env.example`, deployment instruction, Let's Encrypt hook |
| `SHA256SUMS` | checksums |

## Quick start

```sh
sha256sum -c SHA256SUMS
unzip webrtc1-signaling-server-{{VERSION}}-deploy.zip
docker load -i webrtc1-signaling-server-{{VERSION}}-docker-amd64.tar.gz
cd webrtc1-signaling-server-{{VERSION}}-deploy
cp .env.example .env     # set DOMAIN=signal.example.com
# put fullchain.pem and privkey.pem into certs/ (readable by user id 1000)
docker compose up -d
```

The full instruction, including certificates, TURN and security notes, is in `DEPLOY.md`.

## Notes

- The image is configured by environment variables: domain, TLS certificate files, STUN/TURN
  servers and limits.
- A TURN server set this way is used by the browser pages and by C++ clients that are called; a
  C++ client that makes the call needs its own `turn_server`. See "TURN server" in `DEPLOY.md`.
  A TURN server itself is not included.
- The signaling protocol has no authentication; see "Security" in `DEPLOY.md`.
- WebRTC 2.0 components cannot use this server.
