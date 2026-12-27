import { once } from "node:events";
import type {
  CloseTabCommand,
  ControllerToExtensionMessage,
  ExtensionToControllerMessage,
  OpenUrlCommand
} from "@schedurler/shared";
import { WebSocket } from "ws";

export type FakeDeviceOptions = {
  /** How long the device takes to act on a command. */
  delayMs?: number;
  /** Leave the schedule tab's URL out of hello, like older extensions do. */
  omitsTabUrl?: boolean;
};

/** Stands in for a Firefox window: keeps tabs and answers commands like the extension does. */
export class FakeDevice {
  /** Every sound the controller asked for, in order. */
  readonly opened: string[] = [];
  private socket: WebSocket | null = null;
  private tabs = new Map<number, string>();
  private scheduleTab: { id: number; url: string } | null = null;
  private nextTabId = 1;

  constructor(
    private readonly url: string,
    readonly id: string,
    private readonly options: FakeDeviceOptions = {}
  ) {}

  /** The sounds in open tabs, in alphabetical order. */
  get playing(): string[] {
    return Array.from(this.tabs.values(), soundOf).sort();
  }

  get scheduleTabId(): number | undefined {
    return this.scheduleTab?.id;
  }

  async connect(): Promise<void> {
    const socket = new WebSocket(this.url);
    this.socket = socket;
    socket.on("message", (data) => {
      const command = JSON.parse(String(data)) as ControllerToExtensionMessage;
      if (command.type === "open_url") this.opened.push(soundOf(command.url));
      setTimeout(() => this.handle(command, socket), this.options.delayMs ?? 0);
    });
    await once(socket, "open");

    this.send(socket, {
      type: "hello",
      extensionId: "fake-device",
      deviceId: this.id,
      deviceName: this.id,
      ...(this.scheduleTab ? { scheduleTabId: this.scheduleTab.id } : {}),
      ...(this.scheduleTab && !this.options.omitsTabUrl ? { scheduleTabUrl: this.scheduleTab.url } : {}),
      browser: "firefox",
      connectedAt: new Date().toISOString()
    });
    this.send(socket, {
      type: "tabs_state",
      tabs: Array.from(this.tabs, ([tabId, url]) => ({ tabId, url })),
      observedAt: new Date().toISOString()
    });
  }

  async disconnect(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    if (!socket || socket.readyState === WebSocket.CLOSED) return;
    socket.close();
    await once(socket, "close");
  }

  /** Lose every tab, as a browser restart does. Call while disconnected. */
  forgetTabs(): void {
    this.tabs.clear();
    this.scheduleTab = null;
  }

  private handle(command: ControllerToExtensionMessage, socket: WebSocket): void {
    if (command.type === "open_url") this.openUrl(command, socket);
    if (command.type === "close_tab") this.closeTab(command, socket);
  }

  private openUrl(command: OpenUrlCommand, socket: WebSocket): void {
    const observedAt = new Date().toISOString();

    if (command.tabId !== undefined && !this.tabs.has(command.tabId)) {
      this.send(socket, {
        type: "command_failed",
        commandId: command.commandId,
        commandType: "open_url",
        errorMessage: `No tab ${command.tabId}`,
        observedAt
      });
      return;
    }

    const tabId = command.tabId ?? this.nextTabId++;
    this.tabs.set(tabId, command.url);
    if (command.source === "schedule") this.scheduleTab = { id: tabId, url: command.url };

    this.send(socket, {
      type: "tab_opened",
      commandId: command.commandId,
      bookmarkId: command.bookmarkId ?? null,
      tabId,
      url: command.url,
      observedAt
    });
  }

  private closeTab({ tabId }: CloseTabCommand, socket: WebSocket): void {
    if (tabId === undefined) return;
    this.tabs.delete(tabId);
    if (this.scheduleTab?.id === tabId) this.scheduleTab = null;
    this.send(socket, { type: "tab_closed", tabId, observedAt: new Date().toISOString() });
  }

  private send(socket: WebSocket, message: ExtensionToControllerMessage): void {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }
}

function soundOf(url: string): string {
  return url.split("/").pop() ?? url;
}
