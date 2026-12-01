#!/usr/bin/env node
// Writes the Home Assistant app as a local app that Home Assistant builds
// on the device, for trying a branch on a real Home Assistant before any
// image is published.
//
//   node scripts/ha-app-bundle.mjs <output folder>
//
// Copy the zigbee2mqtt_mcp_local folder it writes into Home Assistant's
// /addons folder, then Settings > Apps > Install app > menu > Check for
// updates. It appears under Local apps. Its host port is 9585, so it can sit
// next to the published app. After copying a newer bundle, use Rebuild on the
// app's page.
//
// From a Mac, copy without the ._* files macOS adds for extended attributes,
// which tar, Finder and SMB shares otherwise carry along. Over SSH (the
// Terminal & SSH or Advanced SSH & Web Terminal app):
//
//   COPYFILE_DISABLE=1 tar -C <output folder> -cf - zigbee2mqtt_mcp_local \
//     | ssh <user>@<home assistant> 'rm -rf /addons/zigbee2mqtt_mcp_local && tar -C /addons -xf -'
//
// After copying with Finder, delete any ._* files it left in /addons.

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = process.argv[2];
if (!out) {
  console.error("usage: node scripts/ha-app-bundle.mjs <output folder>");
  process.exit(2);
}

const target = join(resolve(out), "zigbee2mqtt_mcp_local");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

function replaceOnce(text, pattern, replacement) {
  if (!pattern.test(text)) throw new Error(`config.yaml no longer matches ${pattern}`);
  return text.replace(pattern, replacement);
}

let config = readFileSync(join(root, "homeassistant-app/config.yaml"), "utf8");
config = replaceOnce(config, /^name: .*$/m, "name: Zigbee2MQTT MCP (local build)");
config = replaceOnce(
  config,
  /^# Kept equal to package\.json.*\n(?:^#.*\n)*^version: .*$/m,
  `# A local build of this branch; the Supervisor builds it on the device.\nversion: "${version}-local"`,
);
config = replaceOnce(config, /^slug: .*$/m, "slug: zigbee2mqtt_mcp_local");
// Without an image the Supervisor builds the app from this folder.
config = replaceOnce(config, /^# One multi-arch image.*\n^image: .*\n/m, "");
config = replaceOnce(config, /^(  9584\/tcp): 9584$/m, "$1: 9585");

if (existsSync(target)) rmSync(target, { recursive: true });
mkdirSync(target, { recursive: true });
writeFileSync(join(target, "config.yaml"), config);
for (const file of [
  "homeassistant-app/Dockerfile",
  "homeassistant-app/DOCS.md",
  "homeassistant-app/README.md",
  "homeassistant-app/translations",
]) {
  cpSync(join(root, file), join(target, file.replace("homeassistant-app/", "")), { recursive: true });
}
for (const file of ["package.json", "package-lock.json", "tsconfig.json", "src"]) {
  cpSync(join(root, file), join(target, file), { recursive: true });
}
console.log(`wrote ${target} (version ${version}-local, host port 9585)
Copy it into Home Assistant's /addons without macOS ._* files, for example:
  COPYFILE_DISABLE=1 tar -C ${resolve(out)} -cf - zigbee2mqtt_mcp_local \\
    | ssh <user>@<home assistant> 'rm -rf /addons/zigbee2mqtt_mcp_local && tar -C /addons -xf -'`);
