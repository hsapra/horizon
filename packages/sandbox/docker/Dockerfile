# Horizon Full-Workstation Sandbox Image (ADR 0002)
# Includes: Node 22, Python 3.12, git, ripgrep, jq, sqlite3, Chromium + Playwright + Xvfb virtual desktop.
# Security: Runs as non-root `horizon` user; Control Plane mounts `/workspace` rw, `/horizon-sdk` ro,
# `--read-only` rootfs, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, zero host secrets.

FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    DISPLAY=:99 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash \
      ca-certificates \
      curl \
      git \
      jq \
      make \
      python3 \
      python3-pip \
      python3-venv \
      ripgrep \
      sqlite3 \
      xvfb \
      xauth \
      fonts-liberation \
      fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

# Install Python test + browser automation stack in a clean venv accessible to non-root user
RUN python3 -m venv /opt/horizon-venv \
    && /opt/horizon-venv/bin/pip install --no-cache-dir --upgrade pip pytest playwright \
    && /opt/horizon-venv/bin/playwright install --with-deps chromium \
    && chmod -R a+rX /opt/ms-playwright /opt/horizon-venv

ENV PATH="/opt/horizon-venv/bin:${PATH}"

# Non-root user matching read-only rootfs expectations
RUN useradd -m -s /bin/bash -u 1001 horizon \
    && mkdir -p /workspace /horizon-sdk /run/horizon \
    && chown -R horizon:horizon /workspace /run/horizon

USER horizon
WORKDIR /workspace

CMD ["sleep", "infinity"]
