# Changelog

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
