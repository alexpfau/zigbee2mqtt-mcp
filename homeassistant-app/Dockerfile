# Image of the Home Assistant app. Build it from the repository root:
#
#   docker build -f homeassistant-app/Dockerfile .
#
# The build stage runs on the build machine's own platform. Its output is
# plain JavaScript and no runtime dependency has native code, so the target
# stage only copies files and a multi-arch build needs no emulation.
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build \
 && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

# The Supervisor passes these when it builds an app itself; the release
# workflow passes the version.
ARG BUILD_VERSION
ARG BUILD_ARCH
LABEL \
  io.hass.name="Zigbee2MQTT MCP" \
  io.hass.description="Model Context Protocol server for Zigbee2MQTT" \
  io.hass.type="app" \
  io.hass.version="${BUILD_VERSION}" \
  io.hass.arch="${BUILD_ARCH}" \
  org.opencontainers.image.title="Zigbee2MQTT MCP" \
  org.opencontainers.image.source="https://github.com/alexpfau/zigbee2mqtt-mcp" \
  org.opencontainers.image.documentation="https://github.com/alexpfau/zigbee2mqtt-mcp/blob/main/homeassistant-app/DOCS.md" \
  org.opencontainers.image.licenses="MIT" \
  org.opencontainers.image.version="${BUILD_VERSION}"

# The Supervisor's watchdog restarts the app when this fails. Any HTTP answer,
# here the 404 for "/", proves the server is responding; a hung process
# accepts the connection but never answers. The secret path is not involved.
HEALTHCHECK --start-period=30s --start-interval=5s --interval=30s --timeout=10s \
  CMD wget -T 5 -O /dev/null http://127.0.0.1:9584/ 2>&1 | grep -q 'HTTP/1'

# Runs as root like other apps: the Supervisor mounts /data owned by root,
# and the secret path is kept there.
CMD ["node", "dist/ha/main.js"]
