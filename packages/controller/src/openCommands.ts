import type { ActiveTabActionSource } from "@schedurler/shared";

/** Why an open_url command was sent. */
export type OpenCommand = {
  deviceId: string;
  source: ActiveTabActionSource;
  /** Set only when a schedule event sent the command. */
  scheduleId: string | null;
  bookmarkId: string | null;
  sentAt: string;
};

/** Sent open_url commands that are waiting for an answer, so each answer is matched to its own command. */
export class OpenCommands {
  private readonly byId = new Map<string, OpenCommand>();
  private readonly scheduledDevices = new Set<string>();

  add(commandId: string, command: OpenCommand): void {
    this.byId.set(commandId, command);
    if (command.scheduleId !== null) {
      this.scheduledDevices.add(command.deviceId);
    }
  }

  /** Return and forget the command with this id. */
  take(commandId: string): OpenCommand | undefined {
    const command = this.byId.get(commandId);
    this.byId.delete(commandId);
    return command;
  }

  /** Whether a schedule event was sent to this device since it connected. */
  hasSentScheduleEvent(deviceId: string): boolean {
    return this.scheduledDevices.has(deviceId);
  }

  clearDevice(deviceId: string): void {
    this.scheduledDevices.delete(deviceId);
    for (const [commandId, command] of this.byId) {
      if (command.deviceId === deviceId) {
        this.byId.delete(commandId);
      }
    }
  }
}
