# Changelog

## 0.9.1

- Clients that reach the app over IPv6 are no longer reset. On Home
  Assistant's network, Docker passes IPv6 connections to the published port
  on to the app's IPv6 address, and the app listened on IPv4 only. It now
  listens on both, and on IPv4 only where the host has no IPv6. This affected
  URLs with `homeassistant.local`, which Macs and Windows often resolve to an
  IPv6 address first.
- `z2m_check_updates` stays within Home Assistant's 30 seconds. A call stops
  after 20 seconds (`wait_seconds`) with the devices it has checked, and says
  how to continue with the rest. A device that has not answered by then is
  listed and not asked again; Zigbee2MQTT keeps checking it, and the answer
  shows up on the device later.
- `z2m_network_map`:
  - A router's parent is its strongest link to another router or the
    coordinator. Before, it could be one of its own end devices.
  - While routers are in `scan_failed`, devices without links are listed
    under the new `unconfirmed_orphans`, because they may belong to a router
    that did not answer. `orphans` lists only the devices no router lists.
  - The new `device` option returns one device, its neighbors and its links,
    which traces one device's path and keeps a large map within one answer.
  - A scan that runs past its estimate says so and asks you to check back
    less often. On a large mesh the scan may now take up to 30 minutes before
    the server gives up on it, since every router that does not answer costs
    Zigbee2MQTT about half a minute.
- `z2m_coordinator_check` stays within Home Assistant's 30 seconds too. A
  call waits up to 20 seconds (`wait_seconds`); if the coordinator has not
  answered by then, it says the check is still running and when to ask again.
  Only one check runs at a time, since each one reads a backup from the
  adapter, and an answer that comes in later is returned by the next call.
- Two servers on one broker, such as the app and a desktop client's own
  server, can no longer take each other's answers from Zigbee2MQTT.

## 0.9.0

- `z2m_network_map` no longer times out in Assist and other MCP clients on a
  larger mesh. The scan runs in the background, one at a time however many
  clients ask. A call waits up to 20 seconds (`wait_seconds`), then answers
  with the newest map and its age, and while the scan is still running it says
  when to ask again. A map is reused for an hour unless `refresh` is set. A
  failed scan shows up as `last_error` on later calls.
- `z2m_network_map` reads Zigbee2MQTT's links in the right direction. Before,
  it listed every end device as an orphan; now an end device's parent is the
  router that lists it as a child, and only devices no router lists are
  orphans. The new `scan_failed` lists routers that did not answer, and
  `unknown_neighbors` lists addresses that routers report but Zigbee2MQTT does
  not know.
- Breaking for scripts that read `z2m_network_map`: the answer starts with
  `note`, `scanned_at`, `age_seconds`, `includes_routes` and, while a scan
  runs, `scan`, and the first call may have no map yet. With `raw`, the graph
  is under `map`. Nodes no longer have `relationship`, `depth` is the node's
  own depth (left out when unknown), and `route_count` counts the routes in
  the node's own table. `timeout_ms` limits the background scan and defaults
  to 10 minutes.

## 0.8.2

- `z2m_connection_status` no longer calls the broker unreachable when it
  refused the login. It reports the broker as reachable, sets the new
  `login_refused` field, and says how to fix the login: correct
  `mqtt_username` and `mqtt_password` (or the Mosquitto broker app) and
  restart the app, or fix the login on the broker, which works from the next
  tool call. Before, it pointed at the network, or, after a working
  connection, at the base topic.
- Tool descriptions use American spelling.

## 0.8.1

- Adds an icon and logo for the app store.
- A refused broker login is no longer retried on its own. The start-up check
  used to try it three times, five seconds apart; it now stops at the first
  refusal and says how to recover. When a working connection drops and the
  broker then refuses the login, the app stops trying until the next tool
  call, which logs in once more. Before, tool calls kept failing with "Lost
  the connection" until the app was restarted.
- `z2m_health_report` adds `totals.affected_devices`, the number of distinct
  devices with at least one issue. `totals.issue_count` keeps counting
  findings, so a device that is offline, stale and low on battery adds three.
- The log no longer shows the MCP library's warning about binding to 0.0.0.0
  without DNS rebinding protection. The app still accepts any `Host` name, and
  the secret path (and the token, if set) still guards it.

## 0.8.0

- First release of the Home Assistant app, running zigbee2mqtt-mcp 0.8.0.
- Takes the broker from Home Assistant's MQTT service, usually the Mosquitto
  broker app, unless `mqtt_url` is set.
- Serves MCP over Streamable HTTP on port 9584 at a generated secret path,
  with an optional access token.
- Announces itself to Home Assistant's Model Context Protocol integration
  (Home Assistant 2026.10 and newer), so Assist can use its tools.
- Checks the MQTT broker at start and logs whether it works, and why not.
- Has a health check, so the Supervisor's watchdog can restart a server that
  stops answering.
