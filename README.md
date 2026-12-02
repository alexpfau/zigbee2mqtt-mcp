# zigbee2mqtt-mcp

[![CI](https://github.com/alexpfau/zigbee2mqtt-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/alexpfau/zigbee2mqtt-mcp/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/zigbee2mqtt-mcp.svg)](https://www.npmjs.com/package/zigbee2mqtt-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![zigbee2mqtt-mcp MCP server](https://glama.ai/mcp/servers/alexpfau/zigbee2mqtt-mcp/badges/score.svg)](https://glama.ai/mcp/servers/alexpfau/zigbee2mqtt-mcp)
[![Zigbee2MQTT MCP on mcprush](https://mcprush.com/badge/zigbee2mqtt-mcp/score.svg)](https://mcprush.com/to/zigbee2mqtt-mcp?ref=badge)

A [Model Context Protocol](https://modelcontextprotocol.io) server for **administering** a Zigbee2MQTT estate.

Most Zigbee integrations already let an assistant turn a light on. This one is for the layer underneath: mesh health, weak links, devices that keep rejoining, stale batteries, firmware updates, pairing, binding, reporting intervals and device options — the things you normally open the Zigbee2MQTT frontend for.

It talks directly to the Zigbee2MQTT [MQTT bridge API](https://www.zigbee2mqtt.io/guide/usage/mqtt_topics_and_messages.html), so it works regardless of whether you use Home Assistant, Node-RED, openHAB or nothing at all. Tested against Zigbee2MQTT 2.x; several tools depend on bridge endpoints that only exist there, including `bridge/health`, `device/binds/clear` and the OTA scheduling topics.

## Why this exists

If you already run Home Assistant, your Zigbee devices are exposed there and an assistant can control them. What Home Assistant does *not* expose is the bridge itself: link quality, mesh topology, interview state, OTA availability, `permit_join`, device options, bindings and reporting configuration. This server fills exactly that gap.

## Design

- **No database.** Zigbee2MQTT publishes its bridge topics as retained messages, so a fresh subscription yields a complete picture in a few hundred milliseconds. The server keeps only the latest payload per topic in memory.
- **No daemon by default.** Over stdio it starts and dies with the MCP session. The optional [HTTP transport](#http-transport) runs it as a long-lived server instead.
- **Correlated requests.** Every `bridge/request/*` carries a `transaction` id and is matched to its `bridge/response/*`, so concurrent calls cannot cross wires. The id starts with a random part per server process, so two servers on one broker, such as the Home Assistant app and a desktop client's own server, cannot take each other's answers either.
- **Tiered writes.** Destructive operations are gated behind a write mode *and* an explicit `confirm` argument.

## Install

Requires Node.js 22 or newer and network access to the MQTT broker that Zigbee2MQTT uses.

```bash
npx zigbee2mqtt-mcp
```

### Home Assistant app

On Home Assistant OS or Supervised, run it as an app instead:

[![Add repository to Home Assistant](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Falexpfau%2Fzigbee2mqtt-mcp)

It takes the broker from the Mosquitto broker app without configuration, and Home Assistant 2026.10 and newer discover it, so Assist's AI agents can use its tools. Other MCP clients on your network, or behind your own reverse proxy or tunnel, connect to the URL in its log. See the [app documentation](homeassistant-app/DOCS.md).

### VS Code / GitHub Copilot

Add to your MCP configuration:

```jsonc
{
  "servers": {
    "zigbee2mqtt": {
      "command": "npx",
      "args": ["-y", "zigbee2mqtt-mcp"],
      "env": {
        "Z2M_MQTT_URL": "mqtt://192.168.1.10:1883",
        "Z2M_MQTT_USERNAME": "mqtt",
        "Z2M_MQTT_PASSWORD": "${input:z2mPassword}"
      }
    }
  }
}
```

### Claude Desktop

```json
{
  "mcpServers": {
    "zigbee2mqtt": {
      "command": "npx",
      "args": ["-y", "zigbee2mqtt-mcp"],
      "env": {
        "Z2M_MQTT_URL": "mqtt://192.168.1.10:1883"
      }
    }
  }
}
```

> Point `Z2M_MQTT_URL` at your **MQTT broker**, not at the Zigbee2MQTT frontend port. If Zigbee2MQTT's `configuration.yaml` says `mqtt.server: mqtt://192.168.1.10:1883`, use that value verbatim.

> Behind a corporate npm proxy? If `npm config get registry` is not `https://registry.npmjs.org/`, your proxy's upstream feed may not carry this package. Add an explicit override to the args rather than changing your global registry:
> `"args": ["-y", "--registry", "https://registry.npmjs.org/", "zigbee2mqtt-mcp"]`

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `Z2M_MQTT_URL` | *required* | Broker URL. `mqtt://`, `mqtts://`, `ws://`, `wss://` |
| `Z2M_MQTT_USERNAME` / `Z2M_MQTT_PASSWORD` | – | Broker credentials. A refused login is not retried on its own; the next tool call tries once |
| `Z2M_BASE_TOPIC` | `zigbee2mqtt` | Must match `mqtt.base_topic` |
| `Z2M_MQTT_CLIENT_ID` | `zigbee2mqtt-mcp-<pid>` | Override if your broker requires a fixed client ID |
| `Z2M_WRITE_MODE` | `safe` | `off`, `safe` or `full` |
| `Z2M_LOG_LEVEL` | `error` | Diagnostics on stderr |
| `Z2M_WEAK_LINK_THRESHOLD` | `30` | Link quality below this is flagged |
| `Z2M_LOW_BATTERY_THRESHOLD` | `20` | Battery percentage below this is flagged |
| `Z2M_STALE_HOURS` | `24` | Hours of silence before a device is stale |
| `Z2M_CONNECT_TIMEOUT_MS` | `10000` | Broker connect timeout |
| `Z2M_REQUEST_TIMEOUT_MS` | `15000` | Default bridge request timeout |
| `Z2M_MQTT_REJECT_UNAUTHORIZED` | `true` | Set `false` for self-signed TLS |
| `Z2M_MQTT_CA` / `_CERT` / `_KEY` | – | Paths to TLS material |
| `Z2M_TRANSPORT` | `stdio` | `stdio` or `http` |
| `Z2M_HTTP_HOST` | `127.0.0.1` | Address the HTTP transport binds to |
| `Z2M_HTTP_PORT` | `3000` | Port the HTTP transport listens on |
| `Z2M_HTTP_PATH` | `/mcp` | The one URL path the HTTP transport serves MCP at |
| `Z2M_HTTP_AUTH_TOKEN` | – | When set, HTTP requests must send `Authorization: Bearer <token>` |
| `Z2M_HTTP_ALLOWED_HOSTS` | – | Comma-separated `Host` names the HTTP transport accepts |

## HTTP transport

Set `Z2M_TRANSPORT=http` to serve MCP over Streamable HTTP at `/mcp` (or `Z2M_HTTP_PATH`) instead of stdio, for clients that connect to a URL rather than start a process:

```bash
Z2M_TRANSPORT=http \
Z2M_HTTP_AUTH_TOKEN="$(openssl rand -hex 32)" \
Z2M_MQTT_URL=mqtt://192.168.1.10:1883 \
npx zigbee2mqtt-mcp
```

```json
{
  "mcpServers": {
    "zigbee2mqtt": {
      "type": "http",
      "url": "http://127.0.0.1:3000/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

- **Stateless.** Every request stands alone, so there are no sessions to expire and any number of clients can use the one process. They share a single MQTT connection, which stays open between requests.
- **Local by default.** It binds to `127.0.0.1` and refuses requests whose `Host` header is not a loopback name, which stops DNS rebinding from a web page. To reach it from other machines or containers, set `Z2M_HTTP_HOST=0.0.0.0` and a token.
- **Bearer token.** With `Z2M_HTTP_AUTH_TOKEN` set, a request without that token gets `401`. Without it, anyone who can reach the port can use every tool in the active write mode; the server warns at startup when that port is not loopback-only.
- **Secret path.** `Z2M_HTTP_PATH` moves the endpoint, for example to `/private_$(openssl rand -hex 16)`. Every other path gets `404` before any token check, and the match is exact, case included. For clients that can only take a URL, an unguessable path is the credential, so the startup warning about a missing token is not shown once a custom path is set. Pick one nobody can guess, or set a token as well.
- **Host names.** `Z2M_HTTP_ALLOWED_HOSTS` replaces the accepted `Host` names, for example `z2m.internal,localhost` behind a reverse proxy or a container hostname.
- **No TLS.** The token travels in clear text, so put a reverse proxy or tunnel that terminates HTTPS in front of anything beyond loopback.

In a container, publish the port and bind to every interface:

```bash
docker run --rm -p 127.0.0.1:3000:3000 \
  -e Z2M_TRANSPORT=http -e Z2M_HTTP_HOST=0.0.0.0 \
  -e Z2M_HTTP_AUTH_TOKEN=... -e Z2M_MQTT_URL=mqtt://192.168.1.10:1883 \
  zigbee2mqtt-mcp
```

On a Docker network with IPv6 enabled, Docker passes IPv6 clients of a published port to the container's IPv6 address, which `0.0.0.0` does not cover, so they are reset. Set `Z2M_HTTP_HOST=::` there: it takes IPv4 as well, and the server falls back to `0.0.0.0` where the kernel has no IPv6.

## Write modes

Tools above the active tier are not registered at all, so a model cannot reach for them.

| Mode | Exposes |
| --- | --- |
| `off` | Read-only tools |
| `safe` | **Default.** Read plus non-destructive writes: pairing, options, rename, configure, interview, binding, reporting, groups, state |
| `full` | Everything, including device removal, OTA flashing, Touchlink and bridge restart |

Irreversible tools (`z2m_remove_device`, `z2m_ota_update`, `z2m_touchlink`, `z2m_restart_bridge`, `z2m_set_bridge_options`) additionally require `confirm: true` on every call. Three `safe` tools reduce state rather than only adding to it, so they are annotated destructive: `z2m_rename_device`, `z2m_manage_group` and `z2m_bind`. Their reducing actions also require `confirm: true` — `z2m_manage_group` (`remove`, `remove_all_members`) and `z2m_bind` (`clear`). `z2m_rename_device` is annotated destructive because it breaks anything referencing the old name, but stays unconfirmed since renaming back restores it.

Every tool also advertises MCP [tool annotations](https://modelcontextprotocol.io/specification/server/tools) so a client can decide what may run without prompting:

| Annotation | Meaning here |
| --- | --- |
| `readOnlyHint: true` | The nine read tools. They never change the network. |
| `destructiveHint: true` | `z2m_remove_device`, `z2m_ota_update`, `z2m_touchlink`, `z2m_restart_bridge`, `z2m_set_bridge_options`, plus `z2m_rename_device`, `z2m_manage_group` and `z2m_bind` |
| `idempotentHint` | True where repeating the call has no additional effect |
| `openWorldHint: true` | Always — every tool reaches a live Zigbee network |

Annotations describe the tool, not the tier: a `safe` tool can still be destructive. The tier decides what is registered, the annotation tells the client what to ask about.

Opt in to the destructive tier only when you want it:

```jsonc
"env": { "Z2M_WRITE_MODE": "full" }
```

## Tools

### Read

| Tool | Purpose |
| --- | --- |
| `z2m_connection_status` | Broker reachability, a refused login, TLS posture and cached message counts — reports instead of throwing, even when nothing is configured yet |
| `z2m_bridge_info` | Version, coordinator, channel, PAN ID, permit_join, restart_required, runtime stats |
| `z2m_list_devices` | Filter and sort devices by type, availability, link quality, battery, pending update |
| `z2m_get_device` | Exposes, settable options, endpoints, bindings, configured reportings, current state |
| `z2m_health_report` | Whole-estate audit in one call. `totals.affected_devices` counts devices with an issue; `totals.issue_count` counts findings, so one device can add several |
| `z2m_network_map` | Mesh topology: each device's parent, link quality and depth, plus orphans, weak links and routers that did not answer, for the whole mesh or one device and its links. Scans in the background and answers with the newest map and its age; see [Network map](#network-map) |
| `z2m_list_groups` | Groups, members and scenes |
| `z2m_get_logs` | Bridge logs and lifecycle events, buffered or watched live |
| `z2m_coordinator_check` | Routers missing from the coordinator's memory (adapters that support coordinator backups). Waits up to `wait_seconds` (default 20); a slower answer is returned by the next call |

### Safe writes

`z2m_check_updates`, `z2m_permit_join`, `z2m_set_device_options`, `z2m_rename_device`, `z2m_configure_device`, `z2m_interview_device`, `z2m_set_state`, `z2m_manage_group`, `z2m_bind`, `z2m_configure_reporting`

### Full writes

`z2m_remove_device`, `z2m_ota_update`, `z2m_restart_bridge`, `z2m_set_bridge_options`, `z2m_touchlink`

### Network map

Zigbee2MQTT maps the mesh by querying every router in turn. That takes from seconds to minutes and slows the network while it runs, and MCP clients stop waiting long before a large mesh is done (Home Assistant after 30 seconds). So `z2m_network_map` scans in the background:

- A call waits up to `wait_seconds` (default 20) for the scan, then answers with the newest finished map, `scanned_at` and `age_seconds`. If the scan is still running, `scan.ask_again_in_seconds` says when to call again.
- A map is reused for an hour. After that, or with `refresh: true`, the next call starts a new scan.
- Only one scan runs at a time, however many calls or clients ask. Once this server has been asked for a map, a raw map that another client requests, such as Zigbee2MQTT's frontend, updates it too.
- Zigbee2MQTT pauses a second before each router, and a router that does not answer costs up to half a minute more, a minute with routes. The first scan's estimate adds a timeout for each request the newest map says a node did not answer; later scans use how long the last one took. Once a scan runs past its estimate, `scan.overdue_seconds` says by how much, and `ask_again_in_seconds` grows to a quarter of the time it has run, up to a minute.
- `timeout_ms` defaults to how long the scan would take if no router answered, from 10 minutes up to 30 on a large mesh; `scan.times_out_at` says when it runs out.
- A failed scan shows up as `last_error` on later calls, at least once even if a newer scan succeeds. Zigbee2MQTT keeps scanning after a request times out, so after a timeout no new scan starts, `refresh` included, until Zigbee2MQTT answers that request, or until no node could still be holding it up (counted from the scan's start, an hour at most), and for at least 10 minutes after the timeout. Its late map is used when it arrives.
- The map lives in memory and is gone after a restart.

Reading the summary:

- An end device's `parent` is the router that lists it as a child. A router's is its strongest link to another router or the coordinator, never one of its end devices, and `null` if it has none.
- `orphans` are devices no router lists. A router in `scan_failed` that did not send its neighbor table leaves its children without links, so while one is there, devices without links are listed under `unconfirmed_orphans` instead.
- `device` cuts the answer to one device and its neighbors; `scan_failed` stays whole. `links` then lists every neighbor-table row that names the device, seen from it: `neighbor_is` (`parent`, `child`, `sibling` or `unrelated`), `linkquality`, `listed_by` (whose table the row is in) and `route_count`. With `raw`, the graph keeps the same nodes and rows. If the map does not have the device while a new scan runs, the answer says so and asks you to call again. Use it to trace one device's path.
- With routes, the raw map passes the 100,000-character limit of an answer even on a mesh of about 50 devices, so pass `device` with `raw`.

## Data availability caveats

Some fields depend on your Zigbee2MQTT configuration. The server detects what is available and tells you rather than silently returning nothing.

| Field | Requires | If missing |
| --- | --- | --- |
| `last_seen` | `advanced.last_seen` set to e.g. `ISO_8601` (default is `disable`) | Staleness checks are skipped and a hint is returned |
| `availability` | `availability.enabled: true` | Offline detection is skipped and a hint is returned |
| `linkquality`, `battery`, `update` | Live device traffic — Zigbee2MQTT does not retain device state topics | Pass `collect_seconds` to listen briefly, or use `z2m_network_map` for authoritative link quality |
| `z2m_coordinator_check` | An adapter that supports coordinator backups (TI zStack, Silicon Labs EmberZNet; not deCONZ or ZiGate) | Returns an error on unsupported adapters; `z2m_bridge_info` reports the expectation |

## Security notes

- The broker URL may carry credentials (`mqtt://user:pass@host`). They are redacted everywhere the URL is echoed back to a model or written to a log, and error text from the MQTT client is scrubbed before it leaves the process. Zigbee2MQTT logs its own broker URL at startup, so lines relayed by `z2m_get_logs` are scrubbed too.
- `safe` mode can actuate anything on the mesh via `z2m_set_state`, including locks, valves and sirens. Use `off` if that matters.
- The HTTP transport has no TLS of its own and no authentication unless `Z2M_HTTP_AUTH_TOKEN` is set. See [HTTP transport](#http-transport) before binding it beyond loopback.
- `z2m_permit_join` opens the network to any nearby Zigbee device for the duration of the window. It is in `safe` because it is routine and reversible, but it is a security boundary.

## Example prompts

- "Is my Zigbee network healthy?"
- "Which devices have the weakest signal?"
- "Which batteries need replacing?"
- "Any firmware updates available?"
- "Open the network for pairing via the kitchen router for two minutes."
- "This sensor stopped reporting temperature — fix it."
- "Bind the hallway remote to the hallway light so it works if the bridge is down."

## Development

```bash
npm install
npm run build
npm run watch

# Unit tests. No broker required; they run on every push across Node 22 and 24.
npm test

# Manual smoke test against a real instance
Z2M_MQTT_URL=mqtt://192.168.1.10:1883 node scripts/smoke.mjs
Z2M_MQTT_URL=mqtt://192.168.1.10:1883 node scripts/smoke.mjs z2m_list_devices '{"only_problems":true}'

# Sequential read-after-write test. Renames a device and creates a group, then
# restores both, including on failure. Set Z2M_TEST_DEVICE to pick the device,
# or ROUNDTRIP_GROUPS_ONLY=1 to skip the rename.
Z2M_MQTT_URL=mqtt://192.168.1.10:1883 node scripts/roundtrip.mjs

# Home Assistant app image against Mosquitto and a fake Supervisor that also
# plays Home Assistant (needs Docker; CI runs all three modes).
docker build -f homeassistant-app/Dockerfile -t zigbee2mqtt-mcp-ha-app:dev .
scripts/ha-app-e2e.sh zigbee2mqtt-mcp-ha-app:dev socket   # or tcp, nobroker

# The app as a local app that Home Assistant builds itself, to try a branch on
# a real Home Assistant. Copy the folder into Home Assistant's /addons over SSH;
# COPYFILE_DISABLE=1 keeps macOS from adding ._* files. Then Rebuild the app.
node scripts/ha-app-bundle.mjs /tmp/ha-app
COPYFILE_DISABLE=1 tar -C /tmp/ha-app -cf - zigbee2mqtt_mcp_local \
  | ssh <user>@<home assistant> 'rm -rf /addons/zigbee2mqtt_mcp_local && tar -C /addons -xf -'
```

Note that an MCP server may receive requests concurrently. When testing ordering,
await each response before sending the next, as `roundtrip.mjs` does — piping
several requests at once will produce misleading results.

The unit tests cover health classification, capability detection, topic routing,
write-mode gating and configuration parsing. They are broker-free by design, so
anything that needs a live mesh belongs in `scripts/` instead.

A passing suite only proves the tests ran, so `scripts/mutate.mjs` breaks the
source one change at a time and checks the suite notices each one:

```bash
node scripts/mutate.mjs          # every mutant
node scripts/mutate.mjs redact   # only mutants whose name matches
```

A surviving mutant marks behavior nothing actually tests, and exits non-zero.
Add a mutant alongside any fix worth keeping fixed.

Releases are tag-driven: `npm version <patch|minor|major>` then
`git push --follow-tags`. The `version` script copies the new version into
`server.json` and `homeassistant-app/config.yaml`, so all three land in the
version commit, and CI fails if they ever differ. On the tag, CI publishes to
npm with provenance and to the MCP Registry, pushes the Home Assistant app
image to `ghcr.io/alexpfau/zigbee2mqtt-mcp-ha-app`, then creates the GitHub
release. A Home Assistant app installs the image named by the `version` in
`config.yaml` on the default branch, so push the tag no later than the commit.

Publishing runs only from a `v*` tag. The publishing jobs use the `release`
deployment environment, which accepts nothing but `v*` tags, and the npm
trusted publisher accepts tokens only from that environment. Each job also
checks that it runs on the commit the version's tag names. npm, the MCP
Registry, the app image and the GitHub release each skip a version they already
have, so to finish a release that failed partway, use **Re-run failed jobs** on
its run, or run the workflow again from the tag.

## Safety

This server can remove devices from your network and flash firmware. Both are irreversible and OTA failures can brick hardware. Those tools live in the `full` tier, which is **not** enabled by default — you must opt in with `Z2M_WRITE_MODE=full`. Broker credentials are read from the environment and never logged.

## Status

Early release. Developed and tested against a 50-device EmberZNet estate on Zigbee2MQTT 2.12.x. Other adapters (Texas Instruments, deCONZ/ConBee, zStack), TLS and WebSocket brokers, and large estates are unverified. Bug reports and pull requests are very welcome — please include your adapter type and Zigbee2MQTT version from `z2m_bridge_info`.

## License

MIT
