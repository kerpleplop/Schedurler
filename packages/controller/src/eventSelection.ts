import type { Schedule, ScheduleEvent, ScheduleEventRecurrence } from "@schedurler/shared";

/** Events to play, each with the ids of the devices that play it. */
export type EventAssignments = Map<ScheduleEvent, string[]>;

const DEFAULT_RECURRENCE: ScheduleEventRecurrence = { type: "daily" };

/** Format a Date as a local YYYY-MM-DD string. */
function formatDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Format a Date as a local HH:MM string. */
export function formatClockTime(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Whether an event's recurrence rule includes the given day. Events without a recurrence fire daily. */
function matchesRecurrence(recurrence: ScheduleEventRecurrence | undefined, day: Date): boolean {
  const rule = recurrence ?? DEFAULT_RECURRENCE;
  switch (rule.type) {
    case "daily":
      return true;
    case "weekdays": {
      const weekday = day.getDay();
      return weekday >= 1 && weekday <= 5;
    }
    case "weekly":
      return rule.daysOfWeek.includes(day.getDay());
    case "once":
      return rule.date === formatDate(day);
  }
}

function eventsOn(schedule: Schedule, day: Date): ScheduleEvent[] {
  return schedule.events.filter((e) => e.enabled && matchesRecurrence(e.recurrence, day));
}

/** Event targets override schedule targets. An empty result means every device. */
function targetsOf(schedule: Schedule, event: ScheduleEvent): string[] {
  return event.targetDeviceIds?.length ? event.targetDeviceIds : schedule.targetDeviceIds ?? [];
}

export function reachesDevice(schedule: Schedule, event: ScheduleEvent, deviceId: string): boolean {
  const targets = targetsOf(schedule, event);
  return targets.length === 0 || targets.includes(deviceId);
}

/** The latest event that reaches a device. At the same time, an event that names the device wins. */
function latestForDevice(
  schedule: Schedule,
  events: ScheduleEvent[],
  deviceId: string
): ScheduleEvent | undefined {
  const namesDevice = (e: ScheduleEvent): boolean => e.targetDeviceIds?.includes(deviceId) ?? false;

  return events
    .filter((e) => reachesDevice(schedule, e, deviceId))
    .reduce<ScheduleEvent | undefined>((best, e) => {
      if (!best || e.time > best.time) return e;
      if (e.time < best.time) return best;
      return namesDevice(best) && !namesDevice(e) ? best : e;
    }, undefined);
}

/** Assign an event to each connected device, and to targeted offline ones so the caller can report them. */
function assign(
  schedule: Schedule,
  events: ScheduleEvent[],
  connectedIds: string[],
  pick: (deviceId: string) => ScheduleEvent | undefined
): EventAssignments {
  const deviceIds = new Set([...connectedIds, ...events.flatMap((e) => targetsOf(schedule, e))]);
  const assignments: EventAssignments = new Map();

  for (const deviceId of deviceIds) {
    const event = pick(deviceId);
    if (event) {
      assignments.set(event, [...(assignments.get(event) ?? []), deviceId]);
    }
  }

  return assignments;
}

/** Events that start at this minute. */
export function eventsStartingAt(schedule: Schedule, now: Date): ScheduleEvent[] {
  const time = formatClockTime(now);
  return eventsOn(schedule, now).filter((e) => e.time === time);
}

/** Pick one of the given same-minute events for each device. */
export function assignStartingEvents(
  schedule: Schedule,
  events: ScheduleEvent[],
  connectedIds: string[]
): EventAssignments {
  return assign(schedule, events, connectedIds, (id) => latestForDevice(schedule, events, id));
}

/** Pick the event each device should be playing now: today's latest so far, or else yesterday's last. */
export function assignCurrentEvents(
  schedule: Schedule,
  now: Date,
  connectedIds: string[]
): EventAssignments {
  const time = formatClockTime(now);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);

  const startedToday = eventsOn(schedule, now).filter((e) => e.time <= time);
  const startedYesterday = eventsOn(schedule, yesterday);

  return assign(
    schedule,
    [...startedToday, ...startedYesterday],
    connectedIds,
    (id) =>
      latestForDevice(schedule, startedToday, id) ?? latestForDevice(schedule, startedYesterday, id)
  );
}

/** The event a connecting device needs to start, or undefined if it has none or is already playing it. */
export function eventToCatchUp(
  schedule: Schedule,
  now: Date,
  deviceId: string,
  isPlaying: (event: ScheduleEvent) => boolean
): ScheduleEvent | undefined {
  // One-time events are disabled when they fire, so one that is playing counts as enabled.
  const events = schedule.events.map((e) =>
    e.recurrence?.type === "once" && isPlaying(e) ? { ...e, enabled: true } : e
  );
  const assignments = assignCurrentEvents({ ...schedule, events }, now, [deviceId]);
  const [event] = Array.from(assignments).find(([, ids]) => ids.includes(deviceId)) ?? [];

  return event && !isPlaying(event) ? event : undefined;
}
