# The reference publisher service (docs/publishing.md): `docker build -t cadf .`, then run it with the
# CADF_* variables and a volume at CADF_STATE_DIR. Your methodology, profile and sources module go into
# the image (copy them in a derived image) or are mounted, under /app either way: a sources module
# outside /app cannot resolve `@fairmint/cadf`. CADF_METHODOLOGY, CADF_PROFILES and CADF_SOURCES name them.
FROM node:24-slim AS build
WORKDIR /app
RUN npm install --global bun@1.4.4
COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
RUN bun run build && bun install --frozen-lockfile --production

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production CADF_STATE_DIR=/var/lib/cadf CADF_PORT=8080
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# Only the public example files: an operator's .env next to them holds the signing seed.
COPY examples/publisher-service/methodology.json examples/publisher-service/tea-methodology.json examples/publisher-service/profile.json examples/publisher-service/sources.mjs ./examples/publisher-service/
# A sources module imports `@fairmint/cadf/publisher`: let it resolve to this build. `cadf` on the
# path is for the operator commands: docker exec <container> cadf requests.
RUN mkdir -p node_modules/@fairmint && ln -s /app node_modules/@fairmint/cadf \
  && chmod +x dist/cli.js && ln -s /app/dist/cli.js /usr/local/bin/cadf \
  && mkdir -p /var/lib/cadf && chown node /var/lib/cadf
VOLUME /var/lib/cadf
EXPOSE 8080
USER node
# Whether the process answers, not whether the feed keeps up: that is /status.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.CADF_PORT}/healthz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/cli.js", "serve"]
