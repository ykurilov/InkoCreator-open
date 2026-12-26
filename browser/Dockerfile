# Stage 1: Standalone Rust builder (Bookworm glibc 2.36 -> compatible with Ubuntu 24.04 glibc 2.39)
FROM rust:1-slim-bookworm AS builder

WORKDIR /build

RUN apt-get update && apt-get install -y --no-install-recommends \
    pkg-config \
    && rm -rf /var/lib/apt/lists/*

COPY Cargo.toml Cargo.lock ./
COPY src ./src

RUN cargo build --release --locked --bin antidebot-browser

# Stage 2: Ubuntu 24.04 runtime with Xvfb, Openbox, noVNC, Ubuntu Desktop fonts, and AliasMode Chromium 159
FROM ubuntu:24.04 AS runtime

ENV DEBIAN_FRONTEND=noninteractive \
    DISPLAY=:99 \
    ANTIDEBOT_DISPLAY=:99 \
    ANTIDEBOT_DATA_DIR=/data \
    ANTIDEBOT_BIND=0.0.0.0:3000 \
    ANTIDEBOT_BIN=/usr/local/bin/antidebot-browser \
    RUST_LOG=info,antidebot_browser=info

# Runtime libraries for Chromium 159 on Ubuntu 24.04 (t64), Xvfb, locales, desktop Linux fonts, zstd, gosu, VNC, Openbox
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    zstd \
    tar \
    gosu \
    locales \
    xvfb \
    xauth \
    xfonts-base \
    fontconfig \
    fonts-liberation \
    fonts-liberation2 \
    fonts-dejavu \
    fonts-dejavu-core \
    fonts-noto-core \
    fonts-noto-mono \
    fonts-noto-ui-core \
    fonts-noto-color-emoji \
    fonts-freefont-ttf \
    fonts-ubuntu \
    fonts-cantarell \
    fonts-crosextra-carlito \
    fonts-crosextra-caladea \
    fonts-indic \
    fonts-thai-tlwg \
    fonts-kacst \
    fonts-kacst-one \
    fonts-sil-abyssinica \
    fonts-sil-padauk \
    fonts-tibetan-machine \
    fonts-lao \
    fonts-lklug-sinhala \
    fonts-noto-cjk \
    fonts-opensymbol \
    fonts-droid-fallback \
    fonts-deva-extra \
    fonts-beng-extra \
    fonts-gujr-extra \
    fonts-guru-extra \
    fonts-orya-extra \
    fonts-telu-extra \
    fonts-knda \
    fonts-mlym \
    fonts-taml \
    fonts-samyak \
    fonts-smc \
    fonts-lohit-deva \
    fonts-lohit-beng-assamese \
    fonts-lohit-beng-bengali \
    fonts-lohit-gujr \
    fonts-lohit-guru \
    fonts-lohit-knda \
    fonts-lohit-mlym \
    fonts-lohit-orya \
    fonts-lohit-taml \
    fonts-lohit-telu \
    fonts-liberation-sans-narrow \
    fonts-sarai \
    libasound2t64 \
    libatk-bridge2.0-0t64 \
    libatk1.0-0t64 \
    libatspi2.0-0t64 \
    libcairo2 \
    libcups2t64 \
    libdbus-1-3 \
    libdrm2 \
    libexpat1 \
    libgbm1 \
    libglib2.0-0t64 \
    libgtk-3-0t64 \
    libnspr4 \
    libnss3 \
    libpango-1.0-0 \
    libx11-6 \
    libx11-xcb1 \
    libxcb1 \
    libxcomposite1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxkbcommon0 \
    libxrandr2 \
    libxshmfence1 \
    libvulkan1 \
    mesa-vulkan-drivers \
    openbox \
    x11vnc \
    websockify \
    novnc \
    && sed -i -e 's/# en_US.UTF-8 UTF-8/en_US.UTF-8 UTF-8/' -e 's/# en_GB.UTF-8 UTF-8/en_GB.UTF-8 UTF-8/' -e 's/# ru_RU.UTF-8 UTF-8/ru_RU.UTF-8 UTF-8/' /etc/locale.gen \
    && locale-gen en_US.UTF-8 en_GB.UTF-8 ru_RU.UTF-8 \
    && update-locale LANG=en_US.UTF-8 \
    && fc-cache -f \
    && rm -rf /var/lib/apt/lists/*

# Download, verify (two-layer SHA-256), and unpack pinned AliasMode Chromium 159 Linux x64
ARG ALIASMODE_VERSION=159.0.8154.113
ARG ALIASMODE_TAG=v159.0.8154.113-aliasmode.1
ARG ALIASMODE_ARCHIVE=aliasmode-chromium-159.0.8154.113-linux-x64.tar.zst
ARG ALIASMODE_ARCHIVE_SHA256=b9a1c12c79291af87f0292566b69fa5ee208aa37f15a8ce7b509f6960ee25c6e
ARG ALIASMODE_CHROME_SHA256=29a037cf23dab06900496b8828fbc3b545366ef97b33f20012f0e2a9d9d8b471

RUN set -eux; \
    mkdir -p /opt/antidebot/runtimes /tmp/chromium-dl; \
    curl -fsSL "https://github.com/aliasmode/aliasmode-chromium/releases/download/${ALIASMODE_TAG}/${ALIASMODE_ARCHIVE}" \
      -o "/tmp/chromium-dl/${ALIASMODE_ARCHIVE}"; \
    echo "${ALIASMODE_ARCHIVE_SHA256}  /tmp/chromium-dl/${ALIASMODE_ARCHIVE}" | sha256sum -c -; \
    tar --use-compress-program=zstd -xf "/tmp/chromium-dl/${ALIASMODE_ARCHIVE}" -C /tmp/chromium-dl; \
    mv "/tmp/chromium-dl/aliasmode-chromium-${ALIASMODE_VERSION}-linux-x64" \
       "/opt/antidebot/runtimes/patched-chromium-${ALIASMODE_VERSION}"; \
    echo "${ALIASMODE_CHROME_SHA256}  /opt/antidebot/runtimes/patched-chromium-${ALIASMODE_VERSION}/chrome" | sha256sum -c -; \
    chmod +x "/opt/antidebot/runtimes/patched-chromium-${ALIASMODE_VERSION}/chrome"; \
    rm -rf /tmp/chromium-dl

# Create dedicated non-root user (needed for WebGPU + clean Chromium sandbox without --no-sandbox)
RUN useradd -m -s /bin/bash antidebot \
    && mkdir -p /data /tmp/.X11-unix \
    && chmod 1777 /tmp/.X11-unix \
    && chown -R antidebot:antidebot /data /opt/antidebot

COPY --from=builder /build/target/release/antidebot-browser /usr/local/bin/antidebot-browser
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/antidebot-browser /usr/local/bin/entrypoint.sh

EXPOSE 3000 6080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -fsS http://127.0.0.1:3000/api/health || exit 1

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
