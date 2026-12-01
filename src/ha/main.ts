#!/usr/bin/env node
// Entry point of the Home Assistant app image. The command line entry point
// is ../index.js; this one reads the app's options instead of the environment.
import { fatal, installCrashHandlers } from "../start.js";
import { runApp } from "./app.js";
import { supervisorFromEnv } from "./supervisor.js";

installCrashHandlers();
runApp({ dataDir: "/data", supervisor: supervisorFromEnv() }).catch(fatal);
