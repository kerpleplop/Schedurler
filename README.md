# Schedurler

Schedurler is a local-first monorepo for a controller service, a Firefox extension, and shared contracts that coordinate scheduled browser tab actions.

The intended finished product is a single controller running on one machine and serving a browser-based web app to other devices on the same trusted local network. People should be able to open the local web app from a phone, laptop, or desktop browser, manage bookmarks and schedules there, and have the controller instruct one or more connected Firefox extensions to carry out the actual browser tab actions on their machines.

## Product Direction
- One controller instance runs at a time and remains the source of truth for bookmarks, schedules, and device-local active state.
- The controller will host a user-friendly web app for trusted local-network use only, not public-internet deployment.
- Multiple web clients may be connected to the controller web UI at the same time.
- Multiple Firefox extensions may be connected to the controller at the same time so the same bookmark or schedule action can be applied across multiple computers. Each extension install is a named device; schedules and individual events can target specific devices, and default to every connected device.
- Bookmarks are saved in the controller-owned library and should support create, edit, rename, keyword tagging, sorting, and manual loading.
- Schedules are controller-owned 24-hour cycle definitions that map saved bookmarks to times of day and should support create, edit, rename, duplicate, activate, and event-level changes.
- The extension remains thin: it executes controller-issued browser actions and reports results back, but it does not own bookmark or schedule data.

## Current Status
- The controller already owns storage access, a small HTTP API, and the WebSocket connection to extensions.
- The Firefox extension already executes the controller command loop for opening, closing, muting, unmuting, and reporting tab state.
- The next major implementation surface is the controller-hosted web UI and the controller-local HTTP/API layer that supports it.

## Packages
- `packages/shared`: shared types, protocol definitions, constants, and validation helpers
- `packages/controller`: local Node controller with storage access, HTTP API, and WebSocket server
- `packages/extension`: Firefox extension that performs browser tab actions on controller commands

## Local Development
1. Install dependencies:
   ```bash
   npm install
   ```
2. Start the controller:
   ```bash
   npm run dev:controller
   ```
3. Temporarily load the Firefox extension:
   - Open `about:debugging`
   - Select `This Firefox`
   - Choose `Load Temporary Add-on...`
   - Pick `packages/extension/manifest.json`

   Firefox forgets a temporary add-on's data when it closes, so the browser would come back as a new device and schedules that target the old one would skip it. To keep the device ID, set `extensions.webextensions.keepStorageOnUninstall` and `extensions.webextensions.keepUuidOnUninstall` to `true` in `about:config`.
4. Trigger an end-to-end command once the extension is connected:
   ```bash
   curl -X POST http://127.0.0.1:4312/api/commands/open-url \
     -H "content-type: application/json" \
     -d '{"url":"https://example.com","source":"manual"}'
   ```

## Set Up Devices
One machine runs the controller. Every machine that plays something, including that one, runs a Firefox window with the extension loaded.

### Controller
Set `HOST` to the machine's address on your home network, such as `10.0.0.5`. Schedurler has no login, so anyone who can reach that address can control your devices. Reserve the address in your router so it doesn't change.

```bash
HOST=10.0.0.5 npm run start:controller
```

On Windows, use PowerShell:

```powershell
$env:HOST = "10.0.0.5"; npm run start:controller
```

Open `http://10.0.0.5:4312` on a phone or computer on the same network to use the web app.

### Firefox window
Each device needs Node 20 or later, Firefox, a copy of this repo, and `npm install`. Then run:

```bash
npm run start:firefox -- 10.0.0.5:4312
```

The script opens a Firefox window with its own profile and loads the extension. Keep the window open, because closing it disconnects the device. Run the command again to reopen it.

- Leave out the address when the controller uses the default `127.0.0.1:4312`.
- Set `FIREFOX_PATH` if the script can't find Firefox.
- The window allows sites to play sound without a click. To change its settings, edit `data/firefox-profile/user.js`. For example, `user_pref("media.volume_scale", "0.3");` lowers the volume to 30%.
- To start the window over SSH on a Raspberry Pi, the desktop must be logged in. Add `WAYLAND_DISPLAY=wayland-0 XDG_RUNTIME_DIR=/run/user/$(id -u)` before the command.

## Environment Variables
- `SHARED_DATA_DIR`: shared path for `bookmarks.json`, `schedules.json`, and `devices.json`
- `LOCAL_DATA_DIR`: local path for `controllerState.json` and `settings.json`
- `HOST`: controller bind host, defaults to `127.0.0.1`
- `PORT`: controller port, defaults to `4312`

If the storage env vars are unset, the controller uses local development folders under `./data/shared` and `./data/local` and creates the JSON files on first start.

## Command Flow
```mermaid
flowchart LR
  UI[Web UI] -->|HTTP| C[Controller]
  C -->|/ws| E[Firefox extension]
  E -->|tabs_state| C
  C -->|/ws/ui| UI
```
