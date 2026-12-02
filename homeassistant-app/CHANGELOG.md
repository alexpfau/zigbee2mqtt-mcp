# Changelog

## Unreleased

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
