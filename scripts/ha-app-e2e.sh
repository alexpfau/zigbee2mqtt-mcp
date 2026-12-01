#!/usr/bin/env bash
# Runs the Home Assistant app image the way the Supervisor would, without
# Home Assistant: on its own Docker network with Mosquitto (password login,
# retained Zigbee2MQTT bridge topics) as core-mosquitto, and a fake
# Supervisor that also connects to the announced URL as Home Assistant would.
#
# Usage: scripts/ha-app-e2e.sh <image> <tcp|socket|badlogin|nobroker>
#   tcp       Supervisor API over TCP with a token; http_auth_token set
#   socket    Supervisor API over the app's Unix socket only; no token
#   badlogin  the broker refuses the login: the app keeps serving and says why
#   nobroker  no MQTT service and no mqtt_url: the app must stop with a reason
set -euo pipefail

image="${1:?image}"
mode="${2:?mode}"
here="$(cd "$(dirname "$0")" && pwd)/ha-app-e2e"
id="z2m-e2e-$$"
net="${id}"
work="$(mktemp -d)"
mosquitto_image="eclipse-mosquitto:2"
node_image="node:24-alpine"

cleanup() {
  status=$?
  if [ "${status}" -ne 0 ]; then
    echo "--- app log"; docker logs "${id}-app" 2>&1 | tail -n 60 || true
    echo "--- fake Supervisor log"; docker logs "${id}-supervisor" 2>&1 | tail -n 30 || true
  fi
  docker rm -f "${id}-app" "${id}-supervisor" "${id}-mosquitto" >/dev/null 2>&1 || true
  docker volume rm "${id}-data" "${id}-socket" "${id}-mosquitto" >/dev/null 2>&1 || true
  docker network rm "${net}" >/dev/null 2>&1 || true
  rm -rf "${work}"
  exit "${status}"
}
trap cleanup EXIT

docker network create "${net}" >/dev/null
docker volume create "${id}-data" >/dev/null
docker volume create "${id}-socket" >/dev/null
docker volume create "${id}-mosquitto" >/dev/null

# Mosquitto with a password login, like the Mosquitto broker app.
docker run --rm -i -v "${id}-mosquitto:/mosquitto/config" "${mosquitto_image}" sh -c '
  printf "listener 1883\nallow_anonymous false\npassword_file /mosquitto/config/passwd\n" > /mosquitto/config/mosquitto.conf
  touch /mosquitto/config/passwd
  mosquitto_passwd -b /mosquitto/config/passwd addons pw
  chown -R mosquitto:mosquitto /mosquitto/config
  chmod 0700 /mosquitto/config/passwd'
docker run -d --name "${id}-mosquitto" --network "${net}" --network-alias core-mosquitto \
  -v "${id}-mosquitto:/mosquitto/config" "${mosquitto_image}" >/dev/null
for _ in $(seq 1 30); do
  if docker exec "${id}-mosquitto" mosquitto_pub -h localhost -u addons -P pw -t e2e/ping -m 1 2>/dev/null; then break; fi
  sleep 1
done
# shellcheck disable=SC2016 # the ${...} below is JavaScript, not shell
node -e '
  const bridge = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  for (const [topic, payload] of Object.entries(bridge)) console.log(`${topic}\t${JSON.stringify(payload)}`);
' "${here}/bridge.json" | while IFS=$'\t' read -r topic payload; do
  docker exec "${id}-mosquitto" mosquitto_pub -h localhost -u addons -P pw -r -t "${topic}" -m "${payload}"
done

# The fake Supervisor, and the app's options.
# Waits until the app's log matches a pattern, or fails after a minute.
wait_for_log() {
  for _ in $(seq 1 60); do
    if docker logs "${id}-app" 2>&1 | grep -qE "$1"; then return 0; fi
    sleep 1
  done
  echo "FAIL the app never logged: $1" >&2
  return 1
}

mqtt_service='{"host":"core-mosquitto","port":1883,"ssl":false,"protocol":"3.1.1","username":"addons","password":"pw","addon":"core_mosquitto"}'
options='{"base_topic":"zigbee2mqtt","write_mode":"safe","log_level":"info","env_vars":["Z2M_STALE_HOURS=48"]}'
supervisor_env=(-e "APP_HOSTNAME=z2m-app")
app_env=()
case "${mode}" in
  tcp)
    supervisor_env+=(-e "SUPERVISOR_TOKEN=sup-token" -e "MQTT_SERVICE=${mqtt_service}")
    app_env+=(-e "SUPERVISOR_TOKEN=sup-token")
    options='{"base_topic":"zigbee2mqtt","write_mode":"safe","log_level":"info","env_vars":["Z2M_STALE_HOURS=48"],"http_auth_token":"app-token"}'
    ;;
  socket)
    supervisor_env+=(-e "SOCKET_PATH=/run/supervisor/supervisor.sock" -e "MQTT_SERVICE=${mqtt_service}")
    app_env+=(-e "SUPERVISOR_SOCKET=/run/supervisor/supervisor.sock")
    ;;
  badlogin)
    supervisor_env+=(-e "SUPERVISOR_TOKEN=sup-token" -e "MQTT_SERVICE=${mqtt_service/\"password\":\"pw\"/\"password\":\"wrong\"}")
    app_env+=(-e "SUPERVISOR_TOKEN=sup-token")
    ;;
  nobroker)
    supervisor_env+=(-e "SUPERVISOR_TOKEN=sup-token" -e "MQTT_SERVICE=400")
    app_env+=(-e "SUPERVISOR_TOKEN=sup-token")
    ;;
  *) echo "unknown mode ${mode}" >&2; exit 2 ;;
esac

docker run -d --name "${id}-supervisor" --network "${net}" --network-alias supervisor \
  -p 127.0.0.1::8080 -v "${here}:/e2e:ro" -v "${id}-socket:/run/supervisor" \
  "${supervisor_env[@]}" "${node_image}" node /e2e/fake-supervisor.mjs >/dev/null
admin="http://$(docker port "${id}-supervisor" 8080/tcp | head -n 1)"
for _ in $(seq 1 30); do curl -fsS "${admin}" >/dev/null 2>&1 && break; sleep 1; done

printf '%s' "${options}" | docker run --rm -i -v "${id}-data:/data" "${node_image}" sh -c 'cat > /data/options.json'

# --init as the Supervisor runs apps by default.
docker run -d --init --name "${id}-app" --network "${net}" --hostname z2m-app --network-alias z2m-app \
  -v "${id}-data:/data" -v "${id}-socket:/run/supervisor" "${app_env[@]}" "${image}" >/dev/null

if [ "${mode}" = "nobroker" ]; then
  code="$(docker wait "${id}-app")"
  log="$(docker logs "${id}-app" 2>&1)"
  echo "${log}"
  if [ "${code}" = "0" ] || ! grep -q "No MQTT broker found" <<<"${log}"; then
    echo "FAIL the app should stop with 'No MQTT broker found' (exit ${code})" >&2
    exit 1
  fi
  echo "ok   the app stops and says why when there is no broker (exit ${code})"
  exit 0
fi

if [ "${mode}" = "badlogin" ]; then
  wait_for_log "MQTT broker: not working: .*(Not authorized|Bad username or password)"
  echo "ok   the app says the broker refused its login"
  if [ "$(docker inspect -f '{{.State.Running}}' "${id}-app")" != "true" ]; then
    echo "FAIL the app stopped instead of serving on" >&2
    exit 1
  fi
  echo "ok   the app keeps serving"
  # A refused login is not retried on its own. The fake Home Assistant makes
  # one tool call when the app announces itself, which may log in once more,
  # so count after that call and again 30s later: the counts must not move.
  for _ in $(seq 1 60); do
    curl -fsS "${admin}" > "${work}/result.json"
    if node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1])).result.state; process.exit(s==="done"||s==="failed"?0:1)' "${work}/result.json"; then
      break
    fi
    sleep 1
  done
  count_refusals() {
    app_refusals="$(docker logs "${id}-app" 2>&1 | grep -cE "mqtt error: .*(Not authorized|Bad username or password)" || true)"
    broker_refusals="$(docker logs "${id}-mosquitto" 2>&1 | grep -ciE "not authori[sz]ed" || true)"
  }
  count_refusals
  app_before="${app_refusals}"
  broker_before="${broker_refusals}"
  sleep 30
  count_refusals
  if [ "${app_refusals}" != "${app_before}" ] || [ "${broker_refusals}" != "${broker_before}" ] \
    || [ "${broker_refusals}" -lt 1 ] || [ "${broker_refusals}" -gt 2 ] || [ "${app_refusals}" != "${broker_refusals}" ]; then
    echo "FAIL expected one refused login at start and at most one for the tool call, none in the next 30s;" \
      "the app logged ${app_before} then ${app_refusals}, the broker ${broker_before} then ${broker_refusals}" >&2
    echo "--- broker log"; docker logs "${id}-mosquitto" 2>&1 | tail -n 30 >&2
    exit 1
  fi
  echo "ok   ${broker_refusals} refused login(s), none repeated in 30s"
  exit 0
fi

for _ in $(seq 1 60); do
  curl -fsS "${admin}" > "${work}/result.json"
  if node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1])).result.state; process.exit(s==="done"||s==="failed"?0:1)' "${work}/result.json"; then
    break
  fi
  if [ "$(docker inspect -f '{{.State.Running}}' "${id}-app")" != "true" ]; then
    echo "FAIL the app stopped" >&2
    exit 1
  fi
  sleep 1
done

wait_for_log "MQTT broker: connected to mqtt://core-mosquitto:1883; Zigbee2MQTT 2\.6\.3 answers under 'zigbee2mqtt' with 2 devices"
echo "ok   the app logs that the broker works and Zigbee2MQTT answers"

health=""
for _ in $(seq 1 60); do
  health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "${id}-app")"
  [ "${health}" = "healthy" ] && break
  sleep 1
done
if [ "${health}" != "healthy" ]; then
  echo "FAIL the container health check reports '${health}'" >&2
  docker inspect -f '{{json .State.Health}}' "${id}-app" >&2
  exit 1
fi
echo "ok   the container health check passes"

echo "--- app log"
docker logs "${id}-app" 2>&1 | tail -n 20
node "${here}/check.mjs" "${work}/result.json" "${mode}"
