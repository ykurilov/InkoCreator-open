# Third-Party Notices

This project (`antidebot-browser`, MIT License) builds a container image that downloads and runs third-party open-source software components as separate runtime processes and system packages.

## AliasMode Chromium (GPL-3.0)

- **Component:** `aliasmode/aliasmode-chromium`
- **Pinned Version / Release Tag:** `159.0.8154.113` (`v159.0.8154.113-aliasmode.1`, `aliasmode-chromium-159.0.8154.113-linux-x64.tar.zst`)
- **License:** GNU General Public License v3.0 (`GPL-3.0`)
- **Upstream Source Code:**
  - Repository: https://github.com/aliasmode/aliasmode-chromium
  - Release & Source Archive: https://github.com/aliasmode/aliasmode-chromium/releases/tag/v159.0.8154.113-aliasmode.1
- **Verification (SHA-256):**
  - Archive: `b9a1c12c79291af87f0292566b69fa5ee208aa37f15a8ce7b509f6960ee25c6e`
  - Binary (`chrome`): `29a037cf23dab06900496b8828fbc3b545366ef97b33f20012f0e2a9d9d8b471`
- **Integration Note:** `antidebot-browser` does not statically or dynamically link against `aliasmode-chromium`. During `docker build`, the unmodified upstream release archive is downloaded, verified via two-layer SHA-256, and unpacked into `/opt/antidebot/runtimes/patched-chromium-159.0.8154.113`. At runtime, `antidebot-browser` spawns it as an external OS process and communicates over standard CLI flags and localhost CDP. Any public redistribution of a prebuilt Docker image containing this binary must preserve the GPL-3.0 license notice and corresponding source code offer/links above.

## Chromium & Upstream Runtime Packages

- **Chromium** (underlying browser engine of AliasMode Chromium): BSD-3-Clause and component open-source licenses — https://chromium.googlesource.com/chromium/src/+/main/LICENSE
- **Ubuntu 24.04 Base & X11/VNC Packages** installed via `apt-get` in `Dockerfile`:
  - `xvfb` / X.Org server (MIT)
  - `openbox` (GPL-2.0) — https://openbox.org/
  - `x11vnc` (GPL-2.0) — https://github.com/LibVNC/x11vnc
  - `websockify` (LGPL-3.0) — https://github.com/novnc/websockify
  - `novnc` (MPL-2.0) — https://github.com/novnc/noVNC
  - `gosu` (Apache-2.0) — https://github.com/tianon/gosu
  - System font packages (`fonts-ubuntu`, `fonts-noto-*`, `fonts-liberation*`, `fonts-dejavu*`, `fonts-freefont-ttf`, etc.): governed by their respective Ubuntu Font License, SIL Open Font License (OFL), Apache-2.0, and GPL+font-exception licenses shipped in `/usr/share/doc/*/copyright` inside the container image.

## Rust Crate Dependencies

All Rust library dependencies compiled into `antidebot-browser` are declared in `Cargo.toml` and pinned in `Cargo.lock` (permissive licenses including MIT, Apache-2.0, BSD, ISC, and MPL-2.0 for `webpki-roots`). Full crate metadata and license texts are available from crates.io for each exact version listed in `Cargo.lock`.
