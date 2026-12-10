FROM node:24-alpine

ARG VERSION=dev
ARG REVISION=unknown
ARG VCS_REF=$REVISION
ARG SOURCE_DATE_EPOCH
LABEL org.opencontainers.image.title="Medialooks WebRTC 1.0 signaling server" \
      org.opencontainers.image.source="https://github.com/Medialooks-LLC/WebRTC1.0_Signaling_Server" \
      org.opencontainers.image.version="$VERSION" \
      org.opencontainers.image.revision="$VCS_REF" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production \
    SIGNALING_CONFIG=docker

WORKDIR /app
# Only what the server needs is copied, so nothing else from the build folder (certificates,
# local settings) can end up in the image. The server has no npm dependencies.
COPY package.json server.js LICENSE ./
COPY lib ./lib
COPY public ./public
COPY config/docker.json ./config/
COPY scripts/healthcheck.js ./scripts/

USER node
EXPOSE 8889
HEALTHCHECK --interval=30s --timeout=6s --start-period=10s --retries=3 CMD ["node", "scripts/healthcheck.js"]
CMD ["node", "server.js"]
