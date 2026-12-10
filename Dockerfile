# The reference publisher service (docs/publishing.md): `docker build -t cadf .`, then run it with the
# CADF_* variables and a volume at CADF_STATE_DIR. Your methodology file and sources module go into
# the image (copy them in a derived image) or are mounted, under /app either way: a sources module
# outside /app cannot resolve `@fairmint/cadf`. CADF_METHODOLOGY and CADF_SOURCES name them.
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
COPY examples/publisher-service/methodology.json examples/publisher-service/sources.mjs ./examples/publisher-service/
# A sources module imports `@fairmint/cadf/publisher`: let it resolve to this build.
RUN mkdir -p node_modules/@fairmint && ln -s /app node_modules/@fairmint/cadf \
  && mkdir -p /var/lib/cadf && chown node /var/lib/cadf
VOLUME /var/lib/cadf
EXPOSE 8080
USER node
CMD ["node", "dist/cli.js", "serve"]
