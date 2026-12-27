// Reviewable rebase-behavior smoke test: base-only bump, throwaway.
import { randomUUID } from "node:crypto";
import type {
  Bookmark,
  CloseTabCommand,
  ControllerState,
  OpenUrlCommand,
  Schedule,
  ScheduleEvent
} from "@schedurler/shared";
import {
  assignCurrentEvents,
  assignStartingEvents,
  eventToCatchUp,
  eventsStartingAt,
  formatClockTime,
  reachesDevice
} from "./eventSelection";
import type { OpenCommands } from "./openCommands";
import type { BookmarksStore } from "./storage/bookmarksStore";
import type { DevicesStore } from "./storage/devicesStore";
import type { ControllerStateStore } from "./storage/controllerStateStore";
import type { SchedulesStore } from "./storage/schedulesStore";
import type { ControllerSocketServer } from "./ws/socketServer";
import type { BrowserSocketServer } from "./ws/browserSocketServer";
import type { LogLevel } from "./logBuffer";

const TICK_INTERVAL_MS = 1_000;

export type ScheduleRunnerOptions = {
  stateRef: { current: ControllerState };
  schedulesStore: SchedulesStore;
  bookmarksStore: BookmarksStore;
  devicesStore: DevicesStore;
  socketServer: ControllerSocketServer;
  openCommands: OpenCommands;
  controllerStateStore: ControllerStateStore;
  browserSocketServer: BrowserSocketServer;
  onLog: (level: LogLevel, message: string) => void;
};

export class ScheduleRunner {
  private readonly options: ScheduleRunnerOptions;
  // The minute of startup counts as fired, because devices catch up when they connect.
  private lastFiredMinute = formatClockTime(new Date());
  private readonly timer: ReturnType<typeof setInterval>;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: ScheduleRunnerOptions) {
    this.options = options;
    this.timer = setInterval(() => {
      this.enqueue(() => this.tick()).catch((error) => {
        console.error("[schedurler] schedule runner error", error);
      });
    }, TICK_INTERVAL_MS);
  }

  /** Run jobs that send events one at a time, so they can't send a device the same event twice. */
  private enqueue(job: () => Promise<void>): Promise<void> {
    const result = this.queue.then(job);
    this.queue = result.catch(() => {});
    return result;
  }

  /** Check the current minute and fire any matching schedule events. */
  private async tick(): Promise<void> {
    const now = new Date();
    const minute = formatClockTime(now);
    if (minute === this.lastFiredMinute) return;
    this.lastFiredMinute = minute;

    const { stateRef, bookmarksStore, socketServer } = this.options;

    if (!stateRef.current.scheduleEnabled) return;

    const active = await this.getActiveSchedule();
    if (!active) return;

    const events = eventsStartingAt(active, now);
    if (events.length === 0) return;

    const bookmarks = await bookmarksStore.list();
    const assignments = assignStartingEvents(active, events, socketServer.getConnectedDeviceIds());

    for (const event of events) {
      await this.fireEvent(active, event, assignments.get(event) ?? [], bookmarks);
    }
  }

  /**
   * Start what each device should be playing now, and close the schedule tab on devices with nothing due.
   * Called when a schedule is activated.
   */
  activateNow(schedule: Schedule): Promise<void> {
    return this.enqueue(() => this.startCurrentEvents(schedule));
  }

  private async startCurrentEvents(schedule: Schedule): Promise<void> {
    const { bookmarksStore, socketServer, onLog } = this.options;

    const now = new Date();
    this.lastFiredMinute = formatClockTime(now);

    const bookmarks = await bookmarksStore.list();
    const connectedIds = socketServer.getConnectedDeviceIds();
    const assignments = assignCurrentEvents(schedule, now, connectedIds);

    if (connectedIds.length === 0) {
      onLog("warn", `Schedule "${schedule.name}": activated with no extension connected`);
    }

    const assignedIds = new Set(Array.from(assignments.values()).flat());
    await this.closeScheduleTabs((deviceId) => !assignedIds.has(deviceId));

    for (const [event, deviceIds] of assignments) {
      await this.fireEvent(schedule, event, deviceIds, bookmarks);
    }
  }

  /**
   * Start what a device should be playing now, unless its schedule tab already has it.
   * Called when a device connects.
   */
  catchUpDevice(deviceId: string, scheduleTabUrl: string | undefined): Promise<void> {
    return this.enqueue(() => this.startMissedEvent(deviceId, scheduleTabUrl));
  }

  private async startMissedEvent(
    deviceId: string,
    scheduleTabUrl: string | undefined
  ): Promise<void> {
    const { stateRef, bookmarksStore, openCommands } = this.options;
    if (!stateRef.current.scheduleEnabled || openCommands.hasSentScheduleEvent(deviceId)) return;

    const active = await this.getActiveSchedule();
    if (!active) return;

    const bookmarks = await bookmarksStore.list();
    const urls = new Map(bookmarks.map((b) => [b.id, b.url]));
    const isPlaying = (event: ScheduleEvent): boolean =>
      scheduleTabUrl !== undefined && urls.get(event.bookmarkId) === scheduleTabUrl;

    const now = new Date();
    const event = eventToCatchUp(active, now, deviceId, isPlaying);
    if (!event) return;

    // The next tick starts events due this minute.
    const isTickPending = this.lastFiredMinute !== formatClockTime(now);
    if (isTickPending && eventsStartingAt(active, now).includes(event)) return;

    await this.fireEvent(active, event, [deviceId], bookmarks);
  }

  /** Close the schedule tab on devices that no event of the active schedule reaches. */
  async closeUntargetedTabs(): Promise<void> {
    const active = await this.getActiveSchedule();
    if (!active) return;

    await this.closeScheduleTabs(
      (deviceId) => !active.events.some((event) => reachesDevice(active, event, deviceId))
    );
  }

  /**
   * Close the dedicated schedule tab on every device that has one.
   * Called when a schedule is deactivated.
   */
  async deactivateNow(): Promise<void> {
    await this.closeScheduleTabs(() => true);
  }

  closeTab(deviceId: string, tabId: number): boolean {
    const command: CloseTabCommand = {
      type: "close_tab",
      commandId: randomUUID(),
      sentAt: new Date().toISOString(),
      tabId
    };
    return this.options.socketServer.sendCommand(command, deviceId);
  }

  private async getActiveSchedule(): Promise<Schedule | undefined> {
    const { stateRef, schedulesStore } = this.options;
    if (!stateRef.current.activeScheduleId) return undefined;

    const schedules = await schedulesStore.list();
    return schedules.find((s) => s.id === stateRef.current.activeScheduleId);
  }

  private async closeScheduleTabs(shouldClose: (deviceId: string) => boolean): Promise<void> {
    const { stateRef, onLog } = this.options;
    const entries = Object.entries(stateRef.current.scheduleTabIds);
    const closing = entries.filter(([deviceId]) => shouldClose(deviceId));
    if (closing.length === 0) return;

    stateRef.current = {
      ...stateRef.current,
      scheduleTabIds: Object.fromEntries(entries.filter(([deviceId]) => !shouldClose(deviceId)))
    };

    for (const [deviceId, tabId] of closing) {
      if (this.closeTab(deviceId, tabId)) {
        onLog("info", "Closed schedule tab");
      }
    }

    await this.saveAndBroadcastState();
  }

  private async saveAndBroadcastState(): Promise<void> {
    const { stateRef, controllerStateStore, browserSocketServer, socketServer } = this.options;

    await controllerStateStore.save(stateRef.current);
    browserSocketServer.broadcast({
      type: "state_update",
      state: stateRef.current,
      extensionConnections: socketServer.getConnectionCount()
    });
  }

  /** Send one schedule event to the given devices and update state. Returns whether it reached at least one. */
  private async fireEvent(
    schedule: Schedule,
    event: ScheduleEvent,
    deviceIds: string[],
    bookmarks: Bookmark[]
  ): Promise<boolean> {
    const {
      stateRef,
      socketServer,
      openCommands,
      browserSocketServer,
      schedulesStore,
      devicesStore,
      onLog
    } = this.options;

    const bookmark = bookmarks.find((b) => b.id === event.bookmarkId);

    if (!bookmark) {
      onLog(
        "error",
        `Schedule "${schedule.name}": event at ${event.time} references missing bookmark ${event.bookmarkId}`
      );
      return false;
    }

    if (deviceIds.length === 0) {
      // With devices connected, an empty list means other events took every one of them.
      if (socketServer.getConnectionCount() === 0) {
        onLog(
          "warn",
          `Schedule "${schedule.name}": ${event.time} — no extension connected, skipped "${bookmark.name}"`
        );
      }
      return false;
    }

    const deviceNames = new Map((await devicesStore.list()).map((d) => [d.id, d.name]));
    const sentAt = new Date().toISOString();
    let deliveredCount = 0;

    for (const deviceId of deviceIds) {
      const deviceName = deviceNames.get(deviceId) ?? deviceId;
      const existingTabId = stateRef.current.scheduleTabIds[deviceId];

      const command: OpenUrlCommand = {
        type: "open_url",
        commandId: randomUUID(),
        sentAt,
        url: bookmark.url,
        bookmarkId: bookmark.id,
        source: "schedule",
        ...(existingTabId !== undefined ? { tabId: existingTabId } : {})
      };

      if (!socketServer.sendCommand(command, deviceId)) {
        onLog(
          "warn",
          `Schedule "${schedule.name}": ${event.time} — ${deviceName} not connected, skipped "${bookmark.name}"`
        );
        continue;
      }

      openCommands.add(command.commandId, {
        deviceId,
        source: "schedule",
        scheduleId: schedule.id,
        bookmarkId: bookmark.id,
        sentAt
      });

      deliveredCount += 1;
      const action = existingTabId !== undefined ? "updated tab to" : "opened";
      onLog(
        "info",
        `Schedule "${schedule.name}": ${action} "${bookmark.name}" at ${event.time} on ${deviceName}`
      );
    }

    if (deliveredCount === 0) {
      return false;
    }

    // Set before any await, so a device that answers at once isn't overwritten with "pending".
    stateRef.current = {
      ...stateRef.current,
      currentBookmarkId: bookmark.id,
      activeTabAction: {
        bookmarkId: bookmark.id,
        url: bookmark.url,
        startedAt: sentAt,
        source: "schedule",
        status: "pending"
      }
    };

    await this.options.schedulesStore.recordFire(schedule.id, bookmark.id, sentAt);
    const schedules = await this.options.schedulesStore.list();
    browserSocketServer.broadcast({ type: "schedules_updated", schedules });

    await this.options.bookmarksStore.recordOpen(bookmark.id, sentAt);
    const updatedBookmarks = await this.options.bookmarksStore.list();
    browserSocketServer.broadcast({ type: "bookmarks_updated", bookmarks: updatedBookmarks });

    await this.saveAndBroadcastState();

    // Only retire a one-time event once it has actually fired, so a missing
    // bookmark or no reachable device leaves it enabled to try again.
    if (event.recurrence?.type === "once") {
      await schedulesStore.updateEvent(schedule.id, event.id, { enabled: false });
      browserSocketServer.broadcast({
        type: "schedules_updated",
        schedules: await schedulesStore.list()
      });
    }

    return true;
  }

  /** Stop the runner. Call on controller shutdown. */
  stop(): void {
    clearInterval(this.timer);
  }
}
