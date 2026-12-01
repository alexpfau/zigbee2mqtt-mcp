#!/usr/bin/env node
import { fatal, installCrashHandlers, start } from "./start.js";

installCrashHandlers();
start().catch(fatal);
