// Opens a separate Firefox window and loads the Schedurler extension into it.
// Usage: npm run start:firefox -- [controller host:port]
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_CONTROLLER = "127.0.0.1:4312";
const REMOTE_PORT = 9410;
const CONNECT_ATTEMPTS = 120;
const CONNECT_DELAY_MS = 500;

// Written once, so local edits to user.js are kept.
const PREFS = `user_pref("media.autoplay.default", 0);
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("datareporting.policy.dataSubmissionEnabled", false);
// Keep the device ID when Firefox removes the temporary extension at exit.
user_pref("extensions.webextensions.keepStorageOnUninstall", true);
user_pref("extensions.webextensions.keepUuidOnUninstall", true);
`;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const profileDir = path.join(root, "data", "firefox-profile");
const extensionDir = path.join(root, "data", "extension");
const controller = process.argv[2] ?? DEFAULT_CONTROLLER;
const firefoxPath = process.env.FIREFOX_PATH ??
  (process.platform === "win32" ? "C:/Program Files/Mozilla Firefox/firefox.exe" : "firefox");

// Node 20 has no built-in WebSocket.
const WebSocket = globalThis.WebSocket ?? (await import("ws")).WebSocket;

/** Copy the extension and point the copy at the chosen controller. */
function prepareExtension() {
  cpSync(path.join(root, "packages", "extension"), extensionDir, { recursive: true });

  const script = path.join(extensionDir, "src", "background.js");
  const source = readFileSync(script, "utf8");
  const defaultUrl = `ws://${DEFAULT_CONTROLLER}/ws`;

  if (!source.includes(defaultUrl)) {
    throw new Error(`Could not find ${defaultUrl} in the extension`);
  }

  writeFileSync(script, source.replace(defaultUrl, `ws://${controller}/ws`));
}

function prepareProfile() {
  const prefsFile = path.join(profileDir, "user.js");
  mkdirSync(profileDir, { recursive: true });

  if (!existsSync(prefsFile)) {
    writeFileSync(prefsFile, PREFS);
  }
}

function openSocket() {
  return new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${REMOTE_PORT}/session`);
    socket.onopen = () => resolve(socket);
    socket.onerror = () => resolve(null);
  });
}

async function connectToFirefox() {
  for (let i = 0; i < CONNECT_ATTEMPTS; i++) {
    const socket = await openSocket();
    if (socket) return socket;
    await new Promise((resolve) => setTimeout(resolve, CONNECT_DELAY_MS));
  }

  throw new Error("Could not connect to Firefox");
}

/** Install the extension through WebDriver BiDi, Firefox's remote-control protocol. */
async function installExtension(socket) {
  const pending = new Map();
  let nextId = 0;

  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  };

  const call = async (method, params) => {
    const id = ++nextId;
    const reply = await new Promise((resolve) => {
      pending.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    });
    if (reply.type === "error") throw new Error(`${method}: ${reply.message}`);
    return reply.result;
  };

  await call("session.new", { capabilities: {} });
  await call("webExtension.install", { extensionData: { type: "path", path: extensionDir } });
  await call("session.end", {});
  socket.close();
}

if (await openSocket()) {
  throw new Error(`Port ${REMOTE_PORT} is in use. Is the Schedurler window already open?`);
}

prepareExtension();
prepareProfile();

const firefox = spawn(
  firefoxPath,
  ["-no-remote", "-profile", profileDir, "--remote-debugging-port", String(REMOTE_PORT), `http://${controller}/`],
  { stdio: "ignore" }
);
firefox.on("error", (error) => {
  console.error(`Could not start Firefox at ${firefoxPath}. Set FIREFOX_PATH to its location.`, error.message);
  process.exit(1);
});
firefox.on("exit", (code) => process.exit(code ?? 0));

await installExtension(await connectToFirefox());
console.log(`Extension loaded, using the controller at ${controller}`);
