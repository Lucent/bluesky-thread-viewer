# Four stages: (1) fetch the configured public Bluesky repository; (2) Node builds
# flexforest's flextree.js bundle; (3) Python assembles and compresses the static
# site; (4) the runtime image carries only /site + Python.
FROM golang:alpine AS archive
ARG BASE_ACCOUNT
ARG ARCHIVE_REFRESH
RUN apk add --no-cache git jq && \
    go install github.com/bluesky-social/goat@latest
WORKDIR /archive
RUN test -n "${BASE_ACCOUNT}" && \
    test -n "${ARCHIVE_REFRESH}" && \
    goat repo export "${BASE_ACCOUNT}" && \
    CAR="$(find . -maxdepth 1 -type f -name "${BASE_ACCOUNT}.*.car" -print | head -n 1)" && \
    test -n "${CAR}" && \
    goat repo unpack "${CAR}" && \
    goat resolve "${BASE_ACCOUNT}" | jq -er .id > /archive/did

FROM node:slim AS flextree
WORKDIR /ff
COPY flexforest/package.json ./
RUN npm install && npm run build

FROM python:slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends brotli && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY thread_browser.py thread_graph.py browse.html layout.js layout-lab.html ./
COPY flexforest/flexforest.js flexforest/flexforest-view.js flexforest/flexforest.css ./flexforest/
COPY --from=flextree /ff/flextree.js ./flexforest/flextree.js
COPY --from=archive /archive/ /archive/
RUN mkdir -p /site/flexforest && \
    ARCHIVE_DID="$(cat /archive/did)" && \
    test -d "/archive/${ARCHIVE_DID}" && \
    SUFFIX="${ARCHIVE_DID#did:plc:}" && \
    python thread_browser.py "/archive/${ARCHIVE_DID}" --out "/site/${SUFFIX}.json" && \
    sed "s|__ARCHIVE_FILE__|${SUFFIX}.json|" browse.html > /site/index.html && \
    cp layout.js layout-lab.html /site/ && \
    cp flexforest/flexforest.js flexforest/flexforest-view.js flexforest/flexforest.css flexforest/flextree.js /site/flexforest/ && \
    find /site -type f \( -name '*.json' -o -name '*.js' -o -name '*.css' -o -name '*.html' \) -exec brotli -q 11 {} \;

FROM python:slim
COPY --from=build /site /site
COPY serve.py /serve.py
WORKDIR /site
USER nobody
EXPOSE 80
# Static server with a content ETag + 304s and brotli negotiation over the build-time .br
# siblings (see serve.py) so a redeploy never serves a stale module from cache and no
# compression happens at runtime; Cloudflare is set to respect these origin headers.
CMD ["python", "/serve.py"]
