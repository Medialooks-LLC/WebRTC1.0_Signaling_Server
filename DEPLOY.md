# Deployment instruction (Docker)

How to run the Medialooks WebRTC 1.0 signaling server in production. You set the domain name and
the TLS certificate in a `.env` file; everything else has working defaults.

## 1. What you need

- A Linux server (x86-64) with [Docker Engine](https://docs.docker.com/engine/install/) 24 or
  newer and the Compose plugin.
- A domain name, for example `signal.example.com`, with a DNS record that points to the server.
- A TLS certificate for that name (see step 3).
- An open TCP port: 443, or another one you choose.
- A TURN server if clients are behind NAT or strict firewalls (see [TURN](#7-turn-server)).

## 2. Get the files and the image

Download from the [releases page](https://github.com/Medialooks-LLC/WebRTC1.0_Signaling_Server/releases):

| File | Contents |
| --- | --- |
| `webrtc1-signaling-server-deploy.zip` | `docker-compose.yml`, `.env.example`, this instruction, the Let's Encrypt hook |
| `docker-image-linux-amd64.tar.gz` | the Docker image |
| `SHA256SUMS` | checksums of both |

```sh
sha256sum -c SHA256SUMS
sudo unzip webrtc1-signaling-server-deploy.zip -d /opt
sudo mv /opt/webrtc1-signaling-server-deploy /opt/signaling
sudo docker load -i docker-image-linux-amd64.tar.gz
cd /opt/signaling
```

The deployment bundle selects the exact image from the Docker archive. Copy its `.env.example`
as described below. If a release also lists a GitHub Container Registry image, you can set
`SIGNALING_IMAGE` to that reference and use `sudo docker compose pull` instead.

To build the image yourself instead:

```sh
git clone https://github.com/Medialooks-LLC/WebRTC1.0_Signaling_Server.git
cd WebRTC1.0_Signaling_Server
sudo docker build -t ghcr.io/medialooks-llc/webrtc1-signaling-server:1.3.1 .
```

## 3. TLS certificate

The server reads two PEM files from the folder `certs` next to `docker-compose.yml`:

- `certs/fullchain.pem`: the certificate followed by the intermediate certificates;
- `certs/privkey.pem`: the private key.

The container runs as an unprivileged user with id 1000, which must be able to read both files.
Choose one of the following.

### A. A certificate from your certificate authority

```sh
sudo mkdir -p certs
sudo cp your-fullchain.pem certs/fullchain.pem
sudo cp your-private-key.pem certs/privkey.pem
sudo chown 1000:1000 certs/fullchain.pem certs/privkey.pem
sudo chmod 600 certs/privkey.pem
```

A `.pfx` file (typical for Windows) can be converted with:

```sh
openssl pkcs12 -in certificate.pfx -nokeys -out fullchain.pem
openssl pkcs12 -in certificate.pfx -nocerts -nodes -out privkey.pem
```

### B. Let's Encrypt (free, renewed automatically)

Port 80 must be reachable from the Internet while the certificate is issued and renewed.

```sh
sudo apt install certbot
sudo chmod +x /opt/signaling/scripts/certbot-deploy-hook.sh
sudo certbot certonly --standalone -d signal.example.com \
    --deploy-hook "/opt/signaling/scripts/certbot-deploy-hook.sh /opt/signaling/certs"
```

The hook copies the certificate into `certs` after it is issued and after every renewal.

### C. A self-signed certificate (tests only)

Browsers warn about it.

```sh
sudo mkdir -p certs
sudo openssl req -x509 -newkey rsa:2048 -nodes -days 825 \
    -subj "/CN=signal.example.com" -addext "subjectAltName=DNS:signal.example.com" \
    -keyout certs/privkey.pem -out certs/fullchain.pem
sudo chown 1000:1000 certs/fullchain.pem certs/privkey.pem
```

### Renewal

The server checks the files every minute and loads a renewed certificate without a restart and
without dropping connections. To load it at once: `sudo docker compose kill -s HUP signaling`.

## 4. Configure

```sh
sudo cp .env.example .env
sudo nano .env
```

The minimum is the domain name:

```ini
DOMAIN=signal.example.com
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `DOMAIN` | required | public name of the server, without `https://`, port or path |
| `HTTPS_PORT` | `443` | port on the host |
| `CERTS_DIR` | `./certs` | folder on the host with the certificate |
| `SSL_CERT_FILE` | `fullchain.pem` | certificate (full chain) inside that folder |
| `SSL_KEY_FILE` | `privkey.pem` | private key inside that folder |
| `SSL_PASSPHRASE` | | passphrase of an encrypted key |
| `MIN_TLS_VERSION` | TLS 1.0 | set `TLSv1.2` if all your clients support it (recommended) |
| `STUN_URLS` | Google STUN | comma separated, or `none` |
| `TURN_URLS` | | TURN servers, comma separated |
| `TURN_SECRET` | | secret shared with the TURN server (time limited credentials) |
| `TURN_USERNAME`, `TURN_PASSWORD` | | fixed TURN account, instead of the secret |
| `TURN_EXPIRY` | `86400` | lifetime of time limited credentials, seconds |
| `TURN_ORIGINS` | | web page origins that receive TURN credentials |
| `TURN_FOR_SDK_CLIENTS` | `true` | pass TURN settings to C++ clients, see step 7 |
| `MAX_CLIENTS_PER_ROOM` | no limit | |
| `JANUS_URLS` | | your Janus servers, comma separated, see [Janus multicast](README.md#janus-multicast) |
| `SECURE` | `true` | `false` only behind a reverse proxy |

Put values that contain `$` or `#` in single quotes. The `.env` file holds secrets: keep it
readable for administrators only (`sudo chmod 600 .env`).

To use certificate files where they are, for example another folder:

```ini
CERTS_DIR=/etc/ssl/signaling
SSL_CERT_FILE=signal.example.com.crt
SSL_KEY_FILE=signal.example.com.key
```

Symbolic links that point outside this folder do not work in the container (the files in
`/etc/letsencrypt/live` are such links): copy the real files instead, as the hook of step 3 B
does.

## 5. Start and check

```sh
sudo docker compose up -d
sudo docker compose ps          # the state becomes "healthy" after a few seconds
sudo docker compose logs -f     # warnings about the certificate appear here
curl https://signal.example.com/healthz
```

The last command answers `{"status":"ok"}`. With a self-signed certificate add
`--cacert certs/fullchain.pem`.

Then open `https://signal.example.com/` in a browser, open the **Streamer** page, press **Start**
and open the viewer link it shows in another tab or on another device.

The container restarts by itself after a failure or a reboot of the server.

## 6. Connect Medialooks clients

Receiver:

    webRTC.Login("https://signal.example.com/room", "MyName", out id);
    webRTC.ConnectToPeer("StreamName");

Streamer (`MWebRTC_Plugin` added to a source object):

    webRTC.Login("https://signal.example.com/room/StreamName", "", out id);

With another port: `https://signal.example.com:8443/room`.

The objects must use the WebRTC 1.0 core (`webrtc20.enabled=false`, the default). WebRTC 2.0
cannot work with this server.

## 7. TURN server

The signaling server only introduces the clients to each other; audio and video go directly
between them. Where a direct connection is impossible, a TURN server has to relay the media. This
server does not include one: use [coturn](https://github.com/coturn/coturn) or a TURN service.

An example for coturn with a shared secret (it follows coturn's documented options and was not
tested as part of this release):

```ini
# /etc/turnserver.conf
listening-port=3478
realm=signal.example.com
use-auth-secret
static-auth-secret=replace-with-a-long-random-secret
min-port=49152
max-port=65535
# If the server is behind NAT:
# external-ip=203.0.113.10
```

```ini
# .env
TURN_URLS=turn:signal.example.com:3478
TURN_SECRET=replace-with-a-long-random-secret
```

Open port 3478 (TCP and UDP) and the relay ports (UDP 49152-65535) on the TURN server.

### Who uses which TURN server

**Browser pages** use all of these together:

- the servers of `TURN_URLS`;
- the TURN settings of the peer they connect with, for example a C++ client with `turn_server`;
- the server entered in the **TURN server** box of the viewer, duplex and streamer pages. It is
  stored in that browser and shared with the room.

**Medialooks C++ / .NET clients** can be given a server of their own, before `Login`:

    webRTC.PropsSet("turn_server", "turn:turn.example.com:3478");
    webRTC.PropsSet("turn_user", "user");
    webRTC.PropsSet("turn_password", "password");

Without it the shipped client ignores the TURN server that the signaling server announces: it
publishes an empty `turn_server` property and treats that as a setting. The signaling server works
around this for a client that **is called** (a streamer that a viewer connects to) by telling it
that the other members have TURN settings. Such a client then uses, in this order: the caller's,
its own, those of `TURN_URLS`. `TURN_FOR_SDK_CLIENTS=false` switches this off.

A C++ client that **makes the call** (`ConnectToPeer`) uses only its own `turn_server`. The relay
of the other side is often enough; if the network of the calling client blocks UDP, set the
property on it.

Whatever a client publishes, including the TURN user name and password, is visible to everybody in
its room.

What was tested with the 1.0 component of the MPlatform SDK: which TURN server each side contacts,
with a test listener in place of a TURN server. Media relayed through a real TURN server was not
tested.

## 8. Behind a reverse proxy (optional)

If nginx or another proxy already terminates TLS on the server, run the container with plain HTTP:

1. in `.env` set `SECURE=false`;
2. in `docker-compose.yml` change the `ports` line to `"127.0.0.1:8889:8889"`;
3. forward the domain with WebSocket support, for example with nginx:

```nginx
map $http_upgrade $connection_upgrade { default upgrade; '' close; }

server {
    listen 443 ssl;
    server_name signal.example.com;
    ssl_certificate     /etc/letsencrypt/live/signal.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/signal.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8889;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_read_timeout 120s;
    }
}
```

The proxy then decides which TLS versions C++ clients can use. This nginx example was not tested
as part of this release.

## 9. Update and roll back

```sh
sudo docker load -i webrtc1-signaling-server-NEW-docker-amd64.tar.gz
# in .env: SIGNALING_IMAGE=ghcr.io/medialooks-llc/webrtc1-signaling-server:NEW
sudo docker compose up -d
```

To roll back, set `SIGNALING_IMAGE` to the previous version and run `sudo docker compose up -d`
again. A restart drops the signaling connections. The browser pages reconnect by themselves;
check how your own applications behave.

## 10. Security

- **The signaling protocol has no authentication.** Anyone who can reach the server can join any
  room whose name they know, see who is in it and ask those peers for their streams. Use room
  names that cannot be guessed, and restrict access with a firewall or VPN if the streams are
  private.
- TURN settings that a client or page publishes are visible to everybody in its room.
- Every client that connects receives the TURN credentials. Prefer `TURN_SECRET` (the
  credentials expire) over a fixed account. `TURN_ORIGINS` only restricts web browsers: other
  programs can send any origin.
- Set `MIN_TLS_VERSION=TLSv1.2` unless you have old C++ clients: TLS 1.0 and 1.1 are obsolete.
- The container runs without root rights, with a read-only file system.

## 11. Troubleshooting

| Symptom | What to check |
| --- | --- |
| The container keeps restarting: `Cannot read the TLS file ... may not read it` | `sudo chown 1000:1000 certs/*.pem` |
| `Cannot read the TLS file ... There is no such file` | the names in `CERTS_DIR`, `SSL_CERT_FILE`, `SSL_KEY_FILE`; symbolic links |
| `Cannot use the TLS certificate ... key values mismatch` | certificate and key belong to different pairs |
| `WARNING: The certificate does not cover ...` | `DOMAIN` or the certificate is wrong |
| `port is already allocated` | another program uses the port: change `HTTPS_PORT` |
| C++ `Login` fails or times out | address starts with `https://`; port open; `webrtc20.enabled=false`; `MIN_TLS_VERSION` too high for an old client |
| Peers connect, but there is no media between networks | TURN server (step 7); a C++ client that makes the call may need its own `turn_server` |
| The browser does not offer the camera | the page must be opened with `https://` |
| A Janus sender gets no viewers; the log says `Janus: Cannot connect` or `no Janus server is configured` | `JANUS_URLS`; the Janus port is open for the signaling server |
