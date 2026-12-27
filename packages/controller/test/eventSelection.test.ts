import assert from "node:assert/strict";
import { test } from "node:test";
import type { Schedule, ScheduleEvent } from "@schedurler/shared";
import {
  assignCurrentEvents,
  assignStartingEvents,
  eventToCatchUp,
  eventsStartingAt,
  type EventAssignments
} from "../src/eventSelection";

// 2026-01-07 is a Wednesday.
const WEDNESDAY_10AM = new Date(2026, 0, 7, 10, 0);
const WEDNESDAY_8AM = new Date(2026, 0, 7, 8, 0);

function event(id: string, time: string, extra: Partial<ScheduleEvent> = {}): ScheduleEvent {
  return { id, time, bookmarkId: id, enabled: true, ...extra };
}

function schedule(events: ScheduleEvent[], targetDeviceIds?: string[]): Schedule {
  return { id: "s", name: "s", events, targetDeviceIds };
}

/** Turn assignments into { device: event id }, which is easier to compare. */
function byDevice(assignments: EventAssignments): Record<string, string> {
  return Object.fromEntries(
    Array.from(assignments).flatMap(([e, deviceIds]) => deviceIds.map((id) => [id, e.id]))
  );
}

function starting(s: Schedule, now: Date, connectedIds: string[]): Record<string, string> {
  return byDevice(assignStartingEvents(s, eventsStartingAt(s, now), connectedIds));
}

function current(s: Schedule, connectedIds: string[]): Record<string, string> {
  return byDevice(assignCurrentEvents(s, WEDNESDAY_10AM, connectedIds));
}

test("each device gets its own current event", () => {
  const s = schedule([
    event("rain", "08:00", { targetDeviceIds: ["a"] }),
    event("waves", "09:00", { targetDeviceIds: ["b"] })
  ]);
  assert.deepEqual(current(s, ["a", "b"]), { a: "rain", b: "waves" });
});

test("a device takes its latest event, even when an earlier one names it", () => {
  const s = schedule([event("waves", "07:00", { targetDeviceIds: ["b"] }), event("rain", "08:00")]);
  assert.deepEqual(current(s, ["a", "b"]), { a: "rain", b: "rain" });
});

test("at the same time, an event that names the device wins in either order", () => {
  const rain = event("rain", "08:00");
  const waves = event("waves", "08:00", { targetDeviceIds: ["b"] });
  for (const events of [[rain, waves], [waves, rain]]) {
    assert.deepEqual(starting(schedule(events), WEDNESDAY_8AM, ["a", "b"]), { a: "rain", b: "waves" });
  }
});

test("event targets override schedule targets", () => {
  const s = schedule([event("rain", "08:00"), event("waves", "08:00", { targetDeviceIds: ["b"] })], ["a"]);
  assert.deepEqual(starting(s, WEDNESDAY_8AM, ["a", "b", "c"]), { a: "rain", b: "waves" });
});

test("an empty target list means no override", () => {
  const s = schedule([event("rain", "08:00", { targetDeviceIds: [] })], ["a"]);
  assert.deepEqual(starting(s, WEDNESDAY_8AM, ["a", "b"]), { a: "rain" });
});

test("a targeted device that is offline is still assigned, so it can be reported", () => {
  const s = schedule([event("rain", "08:00", { targetDeviceIds: ["a"] })]);
  assert.deepEqual(starting(s, WEDNESDAY_8AM, ["b"]), { a: "rain" });
});

test("before a device's first event of the day, it gets yesterday's last one", () => {
  const s = schedule([event("rain", "20:00"), event("waves", "22:00")]);
  assert.deepEqual(current(s, ["a"]), { a: "waves" });
});

test("yesterday's events follow yesterday's recurrence", () => {
  const tuesday = event("tuesday", "22:00", { recurrence: { type: "weekly", daysOfWeek: [2] } });
  const wednesday = event("wednesday", "23:00", { recurrence: { type: "weekly", daysOfWeek: [3] } });
  assert.deepEqual(current(schedule([tuesday, wednesday]), ["a"]), { a: "tuesday" });
});

test("a one-time event later today does not start early", () => {
  const s = schedule([event("later", "22:00", { recurrence: { type: "once", date: "2026-01-07" } })]);
  assert.deepEqual(current(s, ["a"]), {});
});

test("disabled events are ignored", () => {
  assert.deepEqual(current(schedule([event("rain", "08:00", { enabled: false })]), ["a"]), {});
});

/** The id of the event a connecting device "a" starts, given the events its tab matches. */
function catchUp(s: Schedule, playingIds: string[] = []): string | undefined {
  return eventToCatchUp(s, WEDNESDAY_10AM, "a", (e) => playingIds.includes(e.id))?.id;
}

test("a connecting device starts its own current event", () => {
  const s = schedule([
    event("rain", "08:00", { targetDeviceIds: ["a"] }),
    event("waves", "09:00", { targetDeviceIds: ["b"] })
  ]);
  assert.equal(catchUp(s), "rain");
});

test("a connecting device that missed an event switches to it", () => {
  assert.equal(catchUp(schedule([event("rain", "08:00"), event("waves", "09:00")]), ["rain"]), "waves");
});

test("a connecting device already playing its event is left alone", () => {
  assert.equal(catchUp(schedule([event("rain", "08:00"), event("waves", "09:00")]), ["waves"]), undefined);
});

test("a connecting device that no event reaches starts nothing", () => {
  assert.equal(catchUp(schedule([event("waves", "09:00", { targetDeviceIds: ["b"] })])), undefined);
});

test("a one-time event that is still playing isn't replaced by an earlier one", () => {
  const once = event("once", "09:00", { enabled: false, recurrence: { type: "once", date: "2026-01-07" } });
  assert.equal(catchUp(schedule([event("rain", "08:00"), once]), ["once"]), undefined);
});

test("a one-time event gives way to a later event", () => {
  const once = event("once", "08:00", { enabled: false, recurrence: { type: "once", date: "2026-01-07" } });
  assert.equal(catchUp(schedule([once, event("waves", "09:00")]), ["once"]), "waves");
});
