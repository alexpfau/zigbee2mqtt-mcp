#!/usr/bin/env node
// Copies package.json's version into server.json and the Home Assistant
// app's config.yaml. npm runs it from the "version" script, so
// `npm version <x>` bumps all three in one commit.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(join(root, file), "utf8");
const { version } = JSON.parse(read("package.json"));

const server = JSON.parse(read("server.json"));
server.version = version;
for (const pkg of server.packages ?? []) pkg.version = version;
writeFileSync(join(root, "server.json"), `${JSON.stringify(server, null, 2)}\n`);

const configFile = "homeassistant-app/config.yaml";
const config = read(configFile);
const line = /^version: .*$/m;
if (!line.test(config)) throw new Error(`${configFile} has no version line`);
writeFileSync(join(root, configFile), config.replace(line, `version: "${version}"`));

console.log(`server.json and ${configFile} set to ${version}`);
