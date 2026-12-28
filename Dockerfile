# The reference publisher service (docs/publishing.md, "Docker"), published as ghcr.io/fairmint/cadf with
# each npm release; or `docker build -t cadf .`. Run it with the CADF_* variables and a volume at
# CADF_STATE_DIR. Your methodology, profile and sources module go into the image (copy them in a derived
# image) or are mounted, under /app either way: a sources module outside /app cannot resolve
# `@fairmint/cadf`. CADF_METHODOLOGY, CADF_PROFILES and CADF_SOURCES name them.
#
# The build runs on the builder's own platform: what it makes is JavaScript, the same for every one. The
# last stage only copies, so an image for another platform needs no emulation.
FROM --platform=$BUILDPLATFORM node:26-slim AS build
WORKDIR /app
RUN npm install --global bun@1.4.4
COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
RUN bun run build
# What signs for a Canton party of your own (docs/own-party-key.md): optional peers, which a production
# install leaves out. Kept from this install, so at the versions of bun.lock.
RUN mkdir /peers && cp -R --parents node_modules/@fairmint/canton-protocol node_modules/@canton-network \
  node_modules/@protobuf-ts /peers
# Installed anew: over the tools of the build, a production install would leave them there.
RUN rm -rf node_modules && bun install --frozen-lockfile --production && cp -R /peers/node_modules/. node_modules/
# A sources module imports `@fairmint/cadf/publisher`: let it resolve to this build. `cadf` on the
# path is for the operator commands: docker exec <container> cadf requests.
RUN mkdir -p node_modules/@fairmint /links /state \
  && ln -s /app node_modules/@fairmint/cadf \
  && chmod +x dist/cli.js && ln -s /app/dist/cli.js /links/cadf

FROM node:26-slim
LABEL org.opencontainers.image.source="https://github.com/Fairmint/cadf" \
  org.opencontainers.image.description="The reference publisher service of the Canton Asset Data Feed (CADF)" \
  org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
ENV NODE_ENV=production CADF_STATE_DIR=/var/lib/cadf CADF_PORT=8080
COPY --from=build /links/ /usr/local/bin/
COPY --from=build --chown=node:node /state /var/lib/cadf
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# Only the public example files: an operator's .env next to them holds the signing seed.
COPY examples/publisher-service/methodology.json examples/publisher-service/tea-methodology.json examples/publisher-service/profile.json examples/publisher-service/sources.mjs ./examples/publisher-service/
VOLUME /var/lib/cadf
EXPOSE 8080
USER node
# Whether the process answers, not whether the feed keeps up: that is /status.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.CADF_PORT}/healthz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/cli.js", "serve"]
