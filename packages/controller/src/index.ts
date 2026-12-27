import { randomUUID } from "node:crypto";
import type {
  ControllerState,
  ExtensionToControllerMessage
} from "@schedurler/shared";
import { broadcastDevices } from "./api/devices";
import { loadControllerConfig, persistResolvedSettings } from "./config";
import { LogBuffer } from "./logBuffer";
import { OpenCommands, type OpenCommand } from "./openCommands";
import { ScheduleRunner } from "./scheduler";
import { startControllerServer } from "./server";
import { BookmarksStore } from "./storage/bookmarksStore";
import { ControllerStateStore } from "./storage/controllerStateStore";
import { DevicesStore } from "./storage/devicesStore";
import { SchedulesStore } from "./storage/schedulesStore";
import { resolveStoragePaths } from "./storage/paths";
import { TabRegistry } from "./tabRegistry";
import type { ControllerSocketServer } from "./ws/socketServer";
import type { BrowserSocketServer } from "./ws/browserSocketServer";

async function main(): Promise<void> {
  const { settings, wsPath } = loadControllerConfig();
  const storagePaths = resolveStoragePaths(settings);

  const bookmarksStore = new BookmarksStore(storagePaths.bookmarksFile);
  const schedulesStore = new SchedulesStore(storagePaths.schedulesFile);
  const devicesStore = new DevicesStore(storagePaths.devicesFile);
  const controllerStateStore = new ControllerStateStore(
    storagePaths.controllerStateFile
  );

  await bookmarksStore.ensure();
  await schedulesStore.ensure();
  await devicesStore.ensure();
  await persistResolvedSettings(storagePaths, settings);

  const stateRef = {
    current: await controllerStateStore.loadOrCreate(createDefaultState())
  };

  // Volatile in-memory tab registry — repopulated by each extension on connect.
  // Not persisted; stale scheduleTabIds from disk are cleared as each device says hello.
  const tabRegistry = new TabRegistry();
  const openCommands = new OpenCommands();

  const logBuffer = new LogBuffer();

  // scheduleRunnerRef is populated after the server starts.
  // Closures below can reference it safely because HTTP callbacks
  // only fire after the event loop returns from main().
  const scheduleRunnerRef: { current: ScheduleRunner | null } = { current: null };

  // log is declared before startControllerServer so closures can reference it,
  // then assigned after to get access to browserSocketServer.
  let log: (level: "info" | "warn" | "error", message: string) => void = () => {};

  const { socketServer, browserSocketServer } = await startControllerServer({
    settings,
    wsPath,
    stateRef,
    bookmarksStore,
    schedulesStore,
    devicesStore,
    controllerStateStore,
    scheduleRunnerRef,
    tabRegistry,
    openCommands,
    getLogs: () => logBuffer.getAll(),
    onExtensionMessage: async (message, deviceId) => {
      await handleExtensionMessage(message, deviceId, {
        stateRef,
        tabRegistry,
        openCommands,
        scheduleRunnerRef,
        controllerStateStore,
        socketServer,
        browserSocketServer,
        bookmarksStore,
        schedulesStore,
        devicesStore,
        log: (...args) => log(...args)
      });
    },
    onExtensionClose: (deviceId) => {
      handleDeviceClosed(deviceId, {
        stateRef,
        tabRegistry,
        openCommands,
        scheduleRunnerRef,
        controllerStateStore,
        socketServer,
        browserSocketServer,
        devicesStore,
        log: (...args) => log(...args)
      }).catch((error) => {
        console.error("[schedurler] failed to handle device disconnect", error);
      });
    },
    onDeviceReplaced: (deviceId) => {
      devicesStore.list()
        .then((devices) => {
          const name = devices.find((d) => d.id === deviceId)?.name ?? deviceId;
          log(
            "warn",
            `${name} connected again while its old connection was open. ` +
              "If this repeats, two machines may share a device id."
          );
        })
        .catch((error) => {
          console.error("[schedurler] failed to report a replaced device", error);
        });
    },
    onOutdatedExtension: () => {
      log("warn", "An extension connected without a device id and was ignored. Update it to use it.");
    }
  });

  log = (level, message) => {
    const entry = logBuffer.add(level, message);
    browserSocketServer.broadcast({ type: "log_entry", entry });
  };

  scheduleRunnerRef.current = new ScheduleRunner({
    stateRef,
    schedulesStore,
    bookmarksStore,
    devicesStore,
    socketServer,
    openCommands,
    controllerStateStore,
    browserSocketServer,
    onLog: log
  });

  const base = `http://${settings.host}:${settings.port}`;
  console.log(`[schedurler] controller listening on ${base}`);
  console.log(`[schedurler] web UI available at ${base}/`);
  console.log(`[schedurler] websocket endpoint ws://${settings.host}:${settings.port}${wsPath}`);
}

function createDefaultState(): ControllerState {
  return {
    controllerId: randomUUID(),
    activeScheduleId: null,
    scheduleEnabled: false,
    currentBookmarkId: null,
    scheduleTabIds: {},
    activeTabAction: {
      bookmarkId: null,
      url: null,
      startedAt: null,
      source: "system",
      status: "idle"
    }
  };
}

type MessageContext = {
  stateRef: { current: ControllerState };
  tabRegistry: TabRegistry;
  openCommands: OpenCommands;
  scheduleRunnerRef: { current: ScheduleRunner | null };
  controllerStateStore: ControllerStateStore;
  socketServer: ControllerSocketServer;
  browserSocketServer: BrowserSocketServer;
  bookmarksStore: BookmarksStore;
  schedulesStore: SchedulesStore;
  devicesStore: DevicesStore;
  log: (level: "info" | "warn" | "error", message: string) => void;
};

/** Return a copy of the per-device schedule tab map without one device. */
function withoutScheduleTab(
  scheduleTabIds: Record<string, number>,
  deviceId: string
): Record<string, number> {
  const { [deviceId]: _removed, ...rest } = scheduleTabIds;
  return rest;
}

/** A device's socket went away: forget its tabs, and stamp when it was last seen. */
async function handleDeviceClosed(
  deviceId: string,
  ctx: Omit<MessageContext, "bookmarksStore" | "schedulesStore">
): Promise<void> {
  const { stateRef, tabRegistry, openCommands, controllerStateStore, socketServer, browserSocketServer, devicesStore, log } = ctx;

  // Cleared before any await, so a device that reconnects at once keeps its new state.
  tabRegistry.clearDevice(deviceId);
  openCommands.clearDevice(deviceId);
  stateRef.current = {
    ...stateRef.current,
    scheduleTabIds: withoutScheduleTab(stateRef.current.scheduleTabIds, deviceId)
  };

  const devices = await devicesStore.list();
  const name = devices.find((d) => d.id === deviceId)?.name ?? deviceId;
  log("info", `Extension disconnected: ${name}`);

  await devicesStore.touch(deviceId, new Date().toISOString());
  await controllerStateStore.save(stateRef.current);

  browserSocketServer.broadcast({ type: "tabs_updated", tabs: tabRegistry.all() });
  browserSocketServer.broadcast({
    type: "state_update",
    state: stateRef.current,
    extensionConnections: socketServer.getConnectionCount()
  });
  await broadcastDevices({ devicesStore, socketServer, tabRegistry, browserSocketServer });
}

async function handleExtensionMessage(
  message: ExtensionToControllerMessage,
  deviceId: string,
  ctx: MessageContext
): Promise<void> {
  const {
    stateRef,
    tabRegistry,
    openCommands,
    scheduleRunnerRef,
    controllerStateStore,
    socketServer,
    browserSocketServer,
    devicesStore,
    log
  } = ctx;

  switch (message.type) {
    case "hello": {
      // Set before any await, so an event that fires now reuses the device's schedule tab.
      const { scheduleTabId, scheduleTabUrl } = message;
      const isScheduleActive = stateRef.current.activeScheduleId !== null;
      const otherTabs = withoutScheduleTab(stateRef.current.scheduleTabIds, deviceId);

      openCommands.clearDevice(deviceId);
      stateRef.current = {
        ...stateRef.current,
        scheduleTabIds:
          scheduleTabId !== undefined && isScheduleActive
            ? { ...otherTabs, [deviceId]: scheduleTabId }
            : otherTabs
      };

      if (scheduleTabId !== undefined && !isScheduleActive) {
        scheduleRunnerRef.current?.closeTab(deviceId, scheduleTabId);
      }

      const device = await devicesStore.registerSeen(message, new Date().toISOString());
      log(
        "info",
        `Extension connected: ${device.name} (${message.browser} v${message.version ?? "unknown"})`
      );
      await controllerStateStore.save(stateRef.current);
      await scheduleRunnerRef.current?.closeUntargetedTabs();
      browserSocketServer.broadcast({
        type: "state_update",
        state: stateRef.current,
        extensionConnections: socketServer.getConnectionCount()
      });
      await broadcastDevices({ devicesStore, socketServer, tabRegistry, browserSocketServer });

      // Older extensions don't report the URL, so their open schedule tab is left alone.
      if (scheduleTabId === undefined || scheduleTabUrl !== undefined) {
        await scheduleRunnerRef.current?.catchUpDevice(deviceId, scheduleTabUrl);
      }
      return;
    }

    case "tab_opened": {
      const command = openCommands.take(message.commandId);

      if (command?.scheduleId) {
        recordScheduleTab(deviceId, message.tabId, command.scheduleId, ctx);
      }

      stateRef.current = {
        ...stateRef.current,
        currentBookmarkId: message.bookmarkId ?? stateRef.current.currentBookmarkId,
        activeTabAction: {
          bookmarkId: message.bookmarkId ?? null,
          url: message.url,
          startedAt: command?.sentAt ?? message.observedAt,
          source: command?.source ?? "system",
          status: "completed"
        }
      };

      // Update tab registry entry with label
      const existing = tabRegistry.get(deviceId, message.tabId);
      if (existing) {
        existing.url = message.url;
      } else {
        const label = await resolveTabLabel(command, ctx);
        tabRegistry.set({
          deviceId,
          tabId: message.tabId,
          url: message.url,
          openedAt: message.observedAt,
          label
        });
      }

      // Notify UI of the updated tab list
      browserSocketServer.broadcast({
        type: "tabs_updated",
        tabs: tabRegistry.all()
      });
      await broadcastDevices({ devicesStore, socketServer, tabRegistry, browserSocketServer });
      break;
    }

    case "tab_closed": {
      const wasScheduleTab = stateRef.current.scheduleTabIds[deviceId] === message.tabId;
      tabRegistry.delete(deviceId, message.tabId);

      if (wasScheduleTab) {
        log("warn", "Schedule tab was closed by user — will re-open on next event");
        stateRef.current = {
          ...stateRef.current,
          scheduleTabIds: withoutScheduleTab(stateRef.current.scheduleTabIds, deviceId)
        };
      }

      browserSocketServer.broadcast({
        type: "tabs_updated",
        tabs: tabRegistry.all()
      });
      await broadcastDevices({ devicesStore, socketServer, tabRegistry, browserSocketServer });

      if (wasScheduleTab) {
        await controllerStateStore.save(stateRef.current);
        browserSocketServer.broadcast({
          type: "state_update",
          state: stateRef.current,
          extensionConnections: socketServer.getConnectionCount()
        });
      }
      return;
    }

    case "tabs_state": {
      const now = new Date().toISOString();
      log("info", `Tab snapshot received: ${message.tabs.length} tab(s)`);
      // Merge incoming snapshot into this device's registry (preserve openedAt for known tabs)
      const incoming = new Set(message.tabs.map((t) => t.tabId));

      // Remove tabs no longer open
      for (const id of tabRegistry.tabIdsForDevice(deviceId)) {
        if (!incoming.has(id)) tabRegistry.delete(deviceId, id);
      }

      // Add/update tabs from snapshot
      for (const t of message.tabs) {
        const existing = tabRegistry.get(deviceId, t.tabId);
        const label = resolveTabLabelFromId(t.tabId, stateRef, ctx);
        tabRegistry.set({
          deviceId,
          tabId: t.tabId,
          url: t.url,
          title: t.title,
          favIconUrl: t.favIconUrl,
          label,
          openedAt: existing?.openedAt ?? now
        });
      }

      browserSocketServer.broadcast({
        type: "tabs_updated",
        tabs: tabRegistry.all()
      });
      await broadcastDevices({ devicesStore, socketServer, tabRegistry, browserSocketServer });
      return;
    }

    case "command_failed": {
      const command = openCommands.take(message.commandId);
      stateRef.current = {
        ...stateRef.current,
        activeTabAction: {
          bookmarkId: message.bookmarkId ?? stateRef.current.activeTabAction.bookmarkId,
          url: stateRef.current.activeTabAction.url,
          startedAt: command?.sentAt ?? stateRef.current.activeTabAction.startedAt,
          source: command?.source ?? stateRef.current.activeTabAction.source,
          status: "failed",
          errorMessage: message.errorMessage
        }
      };
      break;
    }

    case "status": {
      if (message.status === "error") {
        stateRef.current = {
          ...stateRef.current,
          activeTabAction: {
            ...stateRef.current.activeTabAction,
            status: "failed",
            errorMessage: message.message ?? "Extension reported an error"
          }
        };
      }
      break;
    }
  }

  await controllerStateStore.save(stateRef.current);

  browserSocketServer.broadcast({
    type: "state_update",
    state: stateRef.current,
    extensionConnections: socketServer.getConnectionCount()
  });
}

/** Track a tab opened by a schedule event. Each device keeps one schedule tab, so any other one is closed. */
function recordScheduleTab(
  deviceId: string,
  tabId: number,
  scheduleId: string,
  ctx: MessageContext
): void {
  const { stateRef, scheduleRunnerRef } = ctx;
  const currentTabId = stateRef.current.scheduleTabIds[deviceId];

  if (tabId === currentTabId) return;

  // The schedule was stopped or switched before the device answered.
  if (scheduleId !== stateRef.current.activeScheduleId) {
    scheduleRunnerRef.current?.closeTab(deviceId, tabId);
    return;
  }

  if (currentTabId !== undefined) {
    scheduleRunnerRef.current?.closeTab(deviceId, currentTabId);
  }

  stateRef.current = {
    ...stateRef.current,
    scheduleTabIds: { ...stateRef.current.scheduleTabIds, [deviceId]: tabId }
  };
}

/** Build a tab label from the command that opened it. */
async function resolveTabLabel(
  command: OpenCommand | undefined,
  ctx: MessageContext
): Promise<string | undefined> {
  if (command?.scheduleId) {
    const schedules = await ctx.schedulesStore.list();
    const schedule = schedules.find((s) => s.id === command.scheduleId);
    if (schedule) return `Scheduled: ${schedule.name}`;
  } else if (command?.bookmarkId) {
    const bookmarks = await ctx.bookmarksStore.list();
    const bookmark = bookmarks.find((b) => b.id === command.bookmarkId);
    if (bookmark) return `Bookmark: ${bookmark.name}`;
  }
  return undefined;
}

/** Synchronous label resolution used in tabs_state (uses current in-memory state only). */
function resolveTabLabelFromId(
  tabId: number,
  stateRef: { current: ControllerState },
  _ctx: MessageContext
): string | undefined {
  // Preserve existing label if we already know it
  return undefined; // labels are enriched on tab_opened; tabs_state just carries raw data
}

main().catch((error) => {
  console.error("[schedurler] controller failed to start", error);
  process.exitCode = 1;
});
