#!/bin/sh
# Certbot deploy hook: copies a new or renewed Let's Encrypt certificate into the folder the
# container reads, owned by the container's user. The server loads it within a minute.
#
#   certbot certonly --standalone -d signal.example.com \
#       --deploy-hook "/opt/signaling/scripts/certbot-deploy-hook.sh /opt/signaling/certs"
set -eu

target="${1:?usage: certbot-deploy-hook.sh <certificate folder>}"
: "${RENEWED_LINEAGE:?certbot sets RENEWED_LINEAGE: run this as a deploy hook}"

mkdir -p "$target"
install -m 644 -o 1000 -g 1000 "$RENEWED_LINEAGE/fullchain.pem" "$target/fullchain.pem"
install -m 600 -o 1000 -g 1000 "$RENEWED_LINEAGE/privkey.pem" "$target/privkey.pem"
echo "Certificate of $RENEWED_LINEAGE copied to $target"
