# PatchProof verification worker image (owner: Parth, work package P1).
#
# Untrusted repository code runs only inside the exec container that the trusted launcher starts
# from this image with: --network none --read-only --tmpfs /tmp --cap-drop ALL
# --security-opt no-new-privileges --pids-limit --memory --cpus --init --user 10001:10001
# The image itself holds no credentials and never receives the Docker socket.
#
# Base pinned by tag and index digest (Node 24.21.0, Debian bookworm slim, multi-arch).
FROM node:24.21.0-bookworm-slim@sha256:51b1100cc2a83d370c6a60952e3f2989c8a43159d0e38586e090f3b3326efefd

# Defense in depth: npm never runs lifecycle scripts, never phones home.
ENV NPM_CONFIG_IGNORE_SCRIPTS=true \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false

RUN groupadd --gid 10001 runner \
 && useradd --uid 10001 --gid runner --create-home --shell /usr/sbin/nologin runner \
 && mkdir -p /workspace /out /cache \
 && chown runner:runner /workspace /out /cache

USER 10001:10001
WORKDIR /workspace

# The launcher always supplies an explicit argv from a fixed command profile.
CMD ["node", "--version"]
