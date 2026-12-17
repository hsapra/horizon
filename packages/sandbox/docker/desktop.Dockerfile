# docker build -t horizon-agent-desktop:local -f packages/sandbox/docker/desktop.Dockerfile packages/sandbox/docker
FROM node:22-bookworm
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    chromium fonts-liberation git jq openbox python3 ripgrep socat x11vnc x11-utils xterm xvfb xfonts-base \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --prefix /opt/horizon --omit=dev --no-fund --no-audit playwright-core@1.59.1 \
    && mkdir /workspace && chown node:node /workspace
ENV DISPLAY=:99 HOME=/home/node NODE_PATH=/opt/horizon/node_modules
USER node
WORKDIR /workspace
COPY --chmod=755 desktop.sh /usr/local/bin/horizon-desktop
CMD ["horizon-desktop"]
