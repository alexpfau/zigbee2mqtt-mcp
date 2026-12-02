# Zigbee2MQTT MCP

This app runs [zigbee2mqtt-mcp](https://github.com/alexpfau/zigbee2mqtt-mcp)
on your Home Assistant. It is a Model Context Protocol (MCP) server for the
layer underneath your Zigbee devices: mesh health, weak links, stale
batteries, devices that keep dropping off, firmware updates, pairing, binding
and device options. These are the things you would otherwise open the
Zigbee2MQTT frontend for.

It talks to Zigbee2MQTT over MQTT, so Zigbee2MQTT can run as an app on this
Home Assistant or anywhere else that reaches the same broker.

- **Assist.** Home Assistant 2026.10 and newer discover the app, and its tools
  become available to your AI conversation agents.
- **Other MCP clients.** VS Code, Claude Desktop and other clients on your
  network can connect to the same server.
- **Remote clients.** Clients outside your network connect through your own
  reverse proxy or tunnel.

## Requirements

- Home Assistant OS or Supervised on a 64-bit machine (aarch64 or amd64),
  with Home Assistant 2026.10 or newer. The app store does not offer to
  install it on an older release.
- Zigbee2MQTT 2.x connected to an MQTT broker.
- The Mosquitto broker app for a setup without configuration, or the address
  and login of any other broker.

## Installation

1. Add this repository to Home Assistant:

   [![Add repository](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Falexpfau%2Fzigbee2mqtt-mcp)

   Or go to **Settings > Apps > Install app**, open the menu at the top right,
   choose **Repositories** and add `https://github.com/alexpfau/zigbee2mqtt-mcp`.
2. Open **Zigbee2MQTT MCP** in the app store, select **Install**, then
   **Start**.
3. Turn on **Watchdog** on the app's **Info** tab, so Home Assistant restarts
   the app if it stops or stops answering.
4. Open the **Log** tab. It shows the server's URL, then whether the MQTT
   broker works, for example:

   ```text
   From your network: http://<your Home Assistant address>:9584/private_zctpwlX7ZkIAr7oqdfLPxw
   App URL, for Home Assistant and other apps such as a tunnel: http://abcd1234-zigbee2mqtt-mcp:9584/private_zctpwlX7ZkIAr7oqdfLPxw
   ...
   MQTT broker: connected to mqtt://core-mosquitto:1883; Zigbee2MQTT 2.6.3 answers under 'zigbee2mqtt' with 42 devices.
   ```

   A line starting `MQTT broker: not working` instead says what failed: the
   address, the login, or a `base_topic` no Zigbee2MQTT answers under. See
   [Tools fail with "Not authorized"](#tools-fail-with-not-authorized) when
   the broker refused the login.

With the Mosquitto broker app installed, the app needs no configuration: it
asks Home Assistant for the broker's address and gets a login of its own. If
your Zigbee2MQTT uses a different `base_topic`, set it in the app's
configuration.

## Use it with Assist

You need Home Assistant 2026.10 or newer and a conversation agent backed by an
AI model, such as OpenAI, Anthropic, Google Gemini or Ollama. The built-in
Home Assistant agent does not use tools.

1. Go to **Settings > Devices & services**. Under **Discovered**, the
   **Zigbee2MQTT MCP** card belongs to **Model Context Protocol Client**. Select
   **Add**, then **Submit** to connect to the server provided by the app. This
   creates an entry named **Zigbee2MQTT MCP**.
2. In **Settings > Devices & services**, open your AI integration, for example
   OpenAI or Ollama, and reconfigure its conversation agent. Under **AI
   tools**, select **Zigbee2MQTT MCP**. Keep **Device control** selected too
   if Assist should still control your devices.
3. Ask, for example, "Is my Zigbee network healthy?" or "Which batteries need
   replacing?"

Good to know:

- **Fewer tools work better.** The agent receives every tool's description
  with every message. `write_mode: safe` offers 19 tools and `off` offers 9;
  `full` offers 24, which is a lot for a small local model. Choose `off` if
  Assist should only look, not change anything.
- **30 seconds per tool call.** Home Assistant stops waiting for a tool after
  30 seconds. Installing firmware updates takes longer: Zigbee2MQTT finishes
  the job, but Assist reports a timeout. Use a desktop MCP client for that.
  Other tools that wait for Zigbee2MQTT can also run past the limit when it or
  a device answers slowly: interviewing, configuring, binding or removing a
  device, Touchlink, and changing bridge options. Three tools stop after about
  20 seconds and say how to continue:
  - Checking the coordinator (`z2m_coordinator_check`): a slow adapter can
    take a minute or more to answer. The call then says the check is still
    running, and asking again returns its answer without starting another.
  - Checking for updates (`z2m_check_updates`) answers with the devices it
    has checked, and Assist calls it again for the rest. A device that has
    not answered by then is listed; Zigbee2MQTT keeps checking it, and the
    answer shows up on the device later.
  - Mapping the mesh (`z2m_network_map`): on a larger mesh, the first call
    starts the scan and says when to ask again, and later calls return the
    newest map with its age.

  A `wait_seconds` above about 25 on any of them, or a long `collect_seconds`
  or `watch_seconds` on others, makes a call outlast the limit.
- **Not discovered?** Restart the app, which announces it again. You can
  also add the integration by hand: **Settings >
  Devices & services > Add integration > Model Context Protocol Client**, with the
  app URL from the log. That works only while
  [`http_auth_token`](#http_auth_token) is empty, because Home Assistant has
  no way to send a token for a server added by hand.
- **Ignore** on the discovered entry hides it if you do not want Assist to use
  the app.

## Use it from other MCP clients

Any client that speaks MCP over Streamable HTTP can use the URL from the log
under **From your network**. Replace `<your Home Assistant address>` with your
Home Assistant's IP address or host name, for example `192.168.1.20` or
`homeassistant.local`.

VS Code (`.vscode/mcp.json`):

```json
{
  "servers": {
    "zigbee2mqtt": {
      "type": "http",
      "url": "http://homeassistant.local:9584/private_zctpwlX7ZkIAr7oqdfLPxw"
    }
  }
}
```

Clients that take a `headers` setting can also send the
[access token](#http_auth_token): add
`"headers": { "Authorization": "Bearer <token>" }`.

## Remote access

The app speaks plain HTTP on your local network. To reach it from outside,
put HTTPS in front of it with a reverse proxy or tunnel you already run, and
never forward port 9584 on your router.

- **Cloudflare Tunnel** (the Cloudflared app): add a host that points at the
  app, for example

  ```yaml
  additional_hosts:
    - hostname: z2m-mcp.example.com
      service: http://abcd1234-zigbee2mqtt-mcp:9584
  ```

  using the app hostname from the log. The remote URL is then
  `https://z2m-mcp.example.com/private_zctpwlX7ZkIAr7oqdfLPxw`. If an AI
  service cannot connect while your browser can, turn off **Block AI training
  bots** for that domain in Cloudflare, which blocks AI clients by default.
- **Reverse proxy** (NGINX Proxy Manager, Caddy, Traefik and others): forward
  `https://z2m-mcp.example.com` to `http://<your Home Assistant address>:9584`
  and keep the path. Turn off response buffering if your proxy buffers by
  default, because some replies stream.

Then use the HTTPS URL, including the secret path, in your client. Clients
that can send headers should also get the [access token](#http_auth_token).

Home Assistant Cloud (Nabu Casa) cannot reach the app yet. Follow
[issue #23](https://github.com/alexpfau/zigbee2mqtt-mcp/issues/23) for that.

## Configuration

```yaml
base_topic: zigbee2mqtt
write_mode: safe
log_level: info
env_vars: []
```

### `mqtt_url`, `mqtt_username`, `mqtt_password`

Leave `mqtt_url` empty to use the broker Home Assistant provides, which is
usually the Mosquitto broker app; the app then gets its own login. Set it to
use another broker, for example `mqtt://192.168.1.10:1883`. `mqtt://`,
`mqtts://`, `ws://` and `wss://` work. The username and password are only
used with `mqtt_url`.

### `base_topic`

Must match `mqtt.base_topic` in your Zigbee2MQTT configuration. The default is
`zigbee2mqtt`.

### `write_mode`

- `off`: read-only tools, such as the health report, device lists and the
  network map.
- `safe` (default): adds changes that are easy to undo, such as pairing,
  renaming, device options, binding and switching devices. It can still
  operate anything on the mesh, including locks and valves.
- `full`: adds device removal, firmware updates, Touchlink and restarting the
  bridge. Removing devices and flashing firmware cannot be undone.

Tools above the chosen mode are not offered at all. Restart the app and reload
the Model Context Protocol Client entry after changing it.

### `log_level`

`silent`, `error`, `warn`, `info` (default) or `debug`. The server's URL is
logged at every start whatever the level.

### `http_auth_token`

Optional. When set, every request must also carry `Authorization: Bearer
<token>`, so a leaked URL alone is not enough. The app passes the token to
Home Assistant along with the URL.

> **Home Assistant 2026.12 or newer only.** Older releases ignore the token,
> so the discovered entry cannot connect. Leave this empty on Home Assistant
> 2026.10 and 2026.11, and whenever you add the integration by hand.

Clients that only take a URL, such as some AI web apps, cannot send a token.
Leave it empty if you use one of those.

### `secret_path`

Optional. The app generates a random secret path such as
`/private_zctpwlX7ZkIAr7oqdfLPxw` on its first start and keeps it. Set this
option to use a path of your own instead, for example to replace one that
leaked. Use letters, digits and `. _ ~ -` only, and make it long. Clear the
option to go back to the generated path. After a change, every client
needs the new URL; Home Assistant gets it automatically when the app
restarts.

### `env_vars`

Further server settings, one `Z2M_NAME=value` per entry, for example:

```yaml
env_vars:
  - Z2M_STALE_HOURS=48
  - Z2M_LOW_BATTERY_THRESHOLD=25
```

See the [configuration reference](https://github.com/alexpfau/zigbee2mqtt-mcp#configuration).
Settings that have an option above, and `Z2M_TRANSPORT` and `Z2M_HTTP_*`, are
ignored here with a warning in the log.

### Network

Port 9584 is published on the Home Assistant host so clients on your network
can connect. Disable it under **Network** in the app's configuration to keep
the server reachable only from Home Assistant and other apps.

## Security

- **The URL is the password.** The secret path holds 128 random bits.
  Anyone who has the full URL and can reach the port can use every tool in the
  current write mode. Share it like a password; set
  [`http_auth_token`](#http_auth_token) for a second factor where your clients
  allow it.
- **Plain HTTP.** The app has no TLS of its own. Keep it to your local network
  and use HTTPS through a proxy or tunnel for anything else.
- **Host names.** The app accepts any `Host` header so that tunnels and
  proxies work. A web page cannot use DNS rebinding to reach it without
  knowing the secret path.
- **Permissions.** The app asks the Supervisor only for the MQTT service and
  for discovery. It has no access to the Home Assistant API, and it stores
  nothing but the secret path in its data folder.

## Removing the app

Uninstall the app under **Settings > Apps**. Home Assistant then removes its
Model Context Protocol entry by itself.

Uninstall first rather than deleting the entry first. When you delete the
entry while the app is still installed, Home Assistant offers the app again as
a Discovered card, and that card stays after the uninstall and fails with
"Failed to connect". If you see one, select **Ignore**.

## Troubleshooting

### The app stops with "No MQTT broker found"

Install and start the Mosquitto broker app, then restart this app. Or set
`mqtt_url` and the login of the broker Zigbee2MQTT uses.

### Tools fail with "Not authorized"

The broker refused the app's login. The app does not try a refused login
again on its own, so the broker's log shows one failed login. Each tool call
after that tries once more.

- If the login comes from the Mosquitto broker app, restart this app so it
  asks Home Assistant for the login again.
- If you set `mqtt_username` and `mqtt_password`, correct them and restart
  the app. It reads its login only at start.
- If the login is fixed on the broker instead, for example by adding the user
  to the Mosquitto broker app, the next tool call connects without a restart.

### Tools fail with "received no retained … bridge/devices message"

Zigbee2MQTT is not running, or `base_topic` does not match its
`mqtt.base_topic`.

### The discovered entry fails to connect

- If `http_auth_token` is set, your Home Assistant must be 2026.12 or newer.
- After changing `secret_path` or the token, restart the app; Home Assistant
  then picks up the new URL.
- If the card belongs to an app that is no longer installed, select
  **Ignore**. Home Assistant keeps a Discovered card after its app is
  uninstalled, and that card can no longer connect. See
  [Removing the app](#removing-the-app) for how to avoid it.

### The app restarts by itself

With **Watchdog** on, Home Assistant restarts the app when its health check
fails, which happens when the server stops answering. The log shows what
happened before the restart.

### The network map is slow, or lists unconfirmed orphans

Zigbee2MQTT maps the mesh by asking every router in turn. A router that
doesn't answer holds the scan up for up to half a minute, or a minute with
routes, so on a large mesh a scan can take many minutes. While it runs past
its estimate, the answer says so (`scan.overdue_seconds`) and asks less often;
the app waits for it for up to 30 minutes.

Routers that didn't answer are listed under `scan_failed`. Their children have
no links in the map, so they're listed under `unconfirmed_orphans` rather than
`orphans`. Map again later, and check those routers' power and placement if
they keep failing.

To follow one device's path, ask for that device: the map's `device` option
returns only the device, its neighbors and its links. With routes, the whole
raw map is more than one answer can hold even on a mesh of about 50 devices.

### I lost the URL

Restart the app and read it from the log, or set
[`secret_path`](#secret_path) to a new value.

## Credits

The secret path and the discovery announcement follow the
[Home Assistant MCP Server app](https://github.com/homeassistant-ai/ha-mcp).
Taking the broker from Home Assistant's MQTT service follows Tom Wilkie's
[zigbee2mqtt_mcp add-on](https://github.com/tomwilkie/home-assistant-addons/tree/main/zigbee2mqtt_mcp).
