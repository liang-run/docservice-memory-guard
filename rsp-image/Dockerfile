# ONLYOFFICE Docs Community 10.0.0.1 derived image, tag 10.0.0.1-rsp2.
#
# rsp1 content (libbrotli1 upgrade) plus a patched docservice that runs from
# source on Node 20.20.0. Build context files:
#   Dockerfile, rsp2-server.patch, rsp-docservice-start.sh
#
# Official image pinned by digest (checked 2026-11-13, same as rsp1).
ARG OFFICIAL_IMAGE=docker.io/onlyoffice/documentserver:10.0.0.1@sha256:ca17889f10b11141cc6441836aebdd2835cf3e1b49681b2fd6e155c94b7850b3


# ---------------------------------------------------------------------------
# Stage 1: upstream server source at the tag of the official build, patched.
# ---------------------------------------------------------------------------
FROM ${OFFICIAL_IMAGE} AS source

SHELL ["/bin/bash", "-c"]

# Source tag and the full commit it must resolve to (tag v10.0.0.169, f9a8df6e).
ARG SERVER_TAG=v10.0.0.169
ARG SERVER_COMMIT=f9a8df6e7c9aa388c0d525965923c803f4cbc071
# Values aligned with the official image (PACKAGE_VERSION 10.0.0-169).
ARG PRODUCT_VERSION=10.0.0
ARG BUILD_NUMBER=169
# Format mm/dd/yyyy, same as build_tools/scripts/build_server.py. Official image publish date.
ARG BUILD_DATE=10/12/2026

RUN apt-get update \
 && apt-get install -y --no-install-recommends git \
 && rm -rf /var/lib/apt/lists/*

RUN git clone --quiet --depth 1 --branch "${SERVER_TAG}" https://github.com/ONLYOFFICE/server.git /src/server \
 && test "$(git -C /src/server rev-parse HEAD)" = "${SERVER_COMMIT}"

COPY rsp2-server.patch /tmp/rsp2-server.patch

# The build fails if the patch does not apply cleanly to the pinned source.
RUN cd /src/server \
 && git apply --check /tmp/rsp2-server.patch \
 && git apply /tmp/rsp2-server.patch

# Same replacements as build_tools/scripts/build_server.py. Each one must hit.
RUN set -eu; \
    [[ "${PRODUCT_VERSION}" =~ ^[0-9]+(\.[0-9]+)*$ ]] || { echo "bad PRODUCT_VERSION"; exit 1; }; \
    [[ "${BUILD_NUMBER}" =~ ^[0-9]+$ ]] || { echo "bad BUILD_NUMBER"; exit 1; }; \
    [[ "${BUILD_DATE}" =~ ^[0-9]{2}/[0-9]{2}/[0-9]{4}$ ]] || { echo "bad BUILD_DATE"; exit 1; }; \
    cd /src/server/Common/sources; \
    sed -i -E "s/const buildNumber = [0-9]*/const buildNumber = ${BUILD_NUMBER}/" commondefines.js; \
    sed -i -E "s/const buildVersion = '[0-9.]*'/const buildVersion = '${PRODUCT_VERSION}'/" commondefines.js; \
    sed -i -E "s#const buildDate = '[0-9/-]*'#const buildDate = '${BUILD_DATE}'#" license.js; \
    grep -Fxq "const buildNumber = ${BUILD_NUMBER};" commondefines.js; \
    grep -Fxq "const buildVersion = '${PRODUCT_VERSION}';" commondefines.js; \
    grep -Fxq "const buildDate = '${BUILD_DATE}';" license.js; \
    chmod -R a+rX /src/server/Common/sources /src/server/DocService/sources /src/server/DocService/public /src/server/FileConverter/sources


# ---------------------------------------------------------------------------
# Stage 2: Node 20.20.0 from nodejs.org, SHA256 verified.
# ---------------------------------------------------------------------------
FROM ${OFFICIAL_IMAGE} AS node

ARG NODE_VERSION=20.20.0
# From https://nodejs.org/dist/v20.20.0/SHASUMS256.txt
ARG NODE_SHA256=4f48b52acf42130844a3a75e94da0e9629009d09e4101b2304895c24f3fbe609

RUN apt-get update \
 && apt-get install -y --no-install-recommends xz-utils \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
 && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
 && mkdir -p /opt/rsp/node \
 && tar -xJf /tmp/node.tar.xz -C /opt/rsp/node --strip-components=1 \
 && rm -f /tmp/node.tar.xz \
 && test "$(/opt/rsp/node/bin/node --version)" = "v${NODE_VERSION}"


# ---------------------------------------------------------------------------
# Stage 3: dependencies installed on the same base as the runtime image, so
# native modules (sharp etc.) match the system libraries they run against.
# Same as the official `npm ci --prefix ./<Module>` (server/package.json:43-45);
# the modules declare no devDependencies, so there is no dev/prod difference.
# ---------------------------------------------------------------------------
FROM node AS deps

ENV PATH=/opt/rsp/node/bin:$PATH

COPY --from=source /src/server/Common/package.json /src/server/Common/npm-shrinkwrap.json /build/Common/
COPY --from=source /src/server/DocService/package.json /src/server/DocService/npm-shrinkwrap.json /build/DocService/
COPY --from=source /src/server/FileConverter/package.json /src/server/FileConverter/npm-shrinkwrap.json /build/FileConverter/

RUN set -eu; \
    for m in Common DocService FileConverter; do \
      (cd "/build/$m" && npm ci --no-audit --no-fund); \
    done; \
    chmod -R a+rX /build


# ---------------------------------------------------------------------------
# Final stage: rsp1 content + Node + patched sources and dependencies.
# ---------------------------------------------------------------------------
FROM ${OFFICIAL_IMAGE}

# rsp1: CVE-2026-111497, upgrade Ubuntu libbrotli1 to the fixed package (USN-8956-1).
# The build fails if the installed version is still older than the fix.
RUN apt-get update \
 && apt-get install -y --only-upgrade libbrotli1 \
 && v="$(dpkg-query -W -f='${Version}' libbrotli1)" \
 && echo "libbrotli1 version: $v" \
 && dpkg --compare-versions "$v" ge 1.1.0-2ubuntu0.1 \
 && rm -rf /var/lib/apt/lists/*

# Node 20.20.0 in its own directory; no system node is touched.
COPY --from=node /opt/rsp/node/bin/node /opt/rsp/node/bin/node
COPY --from=node /opt/rsp/node/LICENSE /opt/rsp/node/LICENSE

# Overlay in the layout of build_tools/scripts/deploy_server.py:240-248 (snap).
# COPY merges into existing directories: FileConverter/bin, Common/config and the
# docservice program files already in the image are left alone.
ARG SERVER_DIR=/var/www/onlyoffice/documentserver/server
COPY --from=source /src/server/Common/sources/ ${SERVER_DIR}/Common/sources/
COPY --from=deps /build/Common/node_modules/ ${SERVER_DIR}/Common/node_modules/
COPY --from=source /src/server/DocService/sources/ ${SERVER_DIR}/DocService/sources/
COPY --from=deps /build/DocService/node_modules/ ${SERVER_DIR}/DocService/node_modules/
COPY --from=source /src/server/DocService/public/ ${SERVER_DIR}/DocService/public/
COPY --from=source /src/server/FileConverter/sources/ ${SERVER_DIR}/FileConverter/sources/
COPY --from=deps /build/FileConverter/node_modules/ ${SERVER_DIR}/FileConverter/node_modules/

COPY rsp-docservice-start.sh /opt/rsp/rsp-docservice-start.sh

# Make the script executable, then replace only the command= line of the docservice
# program (config path from Docker-DocumentServer/Dockerfile:24, program name and
# user/directory/environment lines stay). The build fails if anything is off.
RUN set -eu; \
    s=/opt/rsp/rsp-docservice-start.sh; \
    conf=/etc/supervisor/conf.d/ds-docservice.conf; \
    old='command=/var/www/onlyoffice/documentserver/server/DocService/docservice'; \
    new='command=/opt/rsp/rsp-docservice-start.sh'; \
    ! grep -q "$(printf '\r')" "$s"; \
    bash -n "$s"; \
    chmod 0755 "$s"; \
    test -f /var/www/onlyoffice/documentserver/server/DocService/docservice; \
    grep -Fxq "$old" "$conf"; \
    sed -i "s#^${old}\$#${new}#" "$conf"; \
    grep -Fxq "$new" "$conf"; \
    test "$(grep -c '^command=' "$conf")" = 1; \
    grep -Fxq '[program:docservice]' "$conf"; \
    grep -Fxq 'user=ds' "$conf"; \
    grep -Fxq 'directory=/var/www/onlyoffice/documentserver/server/DocService' "$conf"; \
    grep -q '^environment=NODE_ENV=production-linux' "$conf"; \
    test -f /var/www/onlyoffice/documentserver/server/DocService/sources/server.js; \
    test -d /var/www/onlyoffice/documentserver/server/Common/node_modules

# Smoke test as the runtime user: Node runs, the native sharp module loads, and the
# patched modules resolve their dependencies with the production config.
RUN cd /var/www/onlyoffice/documentserver/server/DocService \
 && runuser -u ds -- env NODE_ENV=production-linux NODE_CONFIG_DIR=/etc/onlyoffice/documentserver \
      /opt/rsp/node/bin/node -e "require('sharp'); require('./sources/rspExtensions'); require('./sources/rspMemoryStats'); console.log('rsp2 smoke test ok')"
