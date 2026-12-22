#!/usr/bin/env node

import { createReadStream } from "node:fs";
import { readFile, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const usage = `node desktop/scripts/coding-agent.mjs <command>
  pair <scope.json|->
  action <action.json|->
  garden-list
  garden-upload <local-file> [garden-path] [import-key]
  garden-link-video <relative-filename> [--frame-analysis]
  garden-videos
  disconnect

Set BREADBOARD_AGENT_SESSION to a private session file. Override discovery
with BREADBOARD_AGENT_ENDPOINT_FILE for a custom Breadboard profile.`;

async function stdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function input(file) {
  if (!file) throw new Error("Provide a JSON file or - for stdin.");
  return JSON.parse(file === "-" ? await stdin() : await readFile(file, "utf8"));
}

function checkedEndpoint(value) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1\/coding-agent$/.test(value)) throw new Error("Invalid local Breadboard API URL.");
  return new URL(value).href;
}

async function discover() {
  const base = process.platform === "win32" ? process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming")
    : process.platform === "darwin" ? path.join(os.homedir(), "Library", "Application Support")
      : process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
  const files = process.env.BREADBOARD_AGENT_ENDPOINT_FILE ? [process.env.BREADBOARD_AGENT_ENDPOINT_FILE]
    : ["breadboard-desktop", "Breadboard"].map(profile => path.join(base, profile, "coding-agent-api.json"));
  for (const file of files) {
    try {
      const { version, url } = JSON.parse(await readFile(file, "utf8"));
      if (version === 1) return checkedEndpoint(url);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  throw new Error("Breadboard's coding agent API endpoint is missing. Open a Breadboard build that supports the API.");
}

async function call(session, route, { token = session.token, headers, timeout = 30_000, ...options } = {}) {
  const endpoint = checkedEndpoint(session.url);
  const response = await fetch(endpoint + route, {
    ...options,
    redirect: "error",
    signal: AbortSignal.timeout(timeout),
    headers: { ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? `Breadboard returned HTTP ${response.status}.`);
  return result;
}

async function main([command, arg, destination, key]) {
  if (!command || command === "--help") {
    console.log(usage);
    return;
  }
  const file = process.env.BREADBOARD_AGENT_SESSION;
  if (!file) throw new Error("Set BREADBOARD_AGENT_SESSION to a private file for this run.");
  if (command === "pair") {
    const url = await discover();
    const scope = await input(arg);
    const { token, expiresAt, scope: approved } = await call({ url }, "/pair", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(scope), timeout: 150_000,
    });
    try { await writeFile(file, JSON.stringify({ url, token, expiresAt }), { flag: "wx", mode: 0o600 }); }
    catch (error) {
      await call({ url, token }, "/session", { method: "DELETE", timeout: 5_000 }).catch(() => undefined);
      throw error;
    }
    return { connected: true, expiresAt: new Date(expiresAt).toISOString(), scope: approved };
  }
  const session = JSON.parse(await readFile(file, "utf8"));
  if (command === "disconnect") {
    const result = await call(session, "/session", { method: "DELETE" });
    await unlink(file);
    return result;
  }
  if (command === "action") return call(session, "/actions", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(await input(arg)),
  });
  if (command === "garden-list") return call(session, "/garden/files");
  if (command === "garden-videos") return call(session, "/garden/videos");
  if (command === "garden-link-video") {
    if (!arg) throw new Error("Provide the filename inside the approved video folder.");
    if (destination !== undefined && destination !== "--frame-analysis") throw new Error("Use --frame-analysis to analyze video frames.");
    return call(session, "/garden/videos", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ filename: arg, ...(destination === "--frame-analysis" && { analysis: "watch" }) }),
    });
  }
  if (command === "garden-upload") {
    if (!arg) throw new Error("Provide the local file to upload.");
    const entry = await stat(arg);
    if (!entry.isFile()) throw new Error("The upload must be a regular file.");
    return call(session, "/garden/files", {
      method: "POST", duplex: "half", timeout: 600_000,
      headers: { "content-type": "application/octet-stream", "content-length": String(entry.size),
        "x-file-path": encodeURIComponent(destination ?? path.basename(arg)), ...(key ? { "x-file-import-key": key } : {}) },
      ...(entry.size ? { body: createReadStream(arg) } : {}),
    });
  }
  throw new Error("Unknown command. Run with --help.");
}

try {
  const result = await main(process.argv.slice(2));
  if (result !== undefined) console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error.cause?.code === "ECONNREFUSED" ? "Breadboard's API is offline. Open the app and pair again." : error.message);
  process.exitCode = 1;
}
