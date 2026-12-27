import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { at, settle, sleep, TestController, until } from "./support/controller";
import type { FakeDevice } from "./support/fakeDevice";

const TODAY = "2026-01-07";

async function untilPlaying(device: FakeDevice, ...sounds: string[]): Promise<void> {
  const expected = sounds.sort().join();
  await until(`${device.id} plays [${expected}]`, () => device.playing.join() === expected);
}

describe("controller with connected devices", { concurrency: 4 }, () => {
  test("activating a schedule starts each device's own sound", async (t) => {
    const c = await TestController.start(t, at(10, 0));
    const [a, b] = [await c.connect("a"), await c.connect("b")];

    await c.activate(await c.createSchedule([["08:00", "rain", ["a"]], ["08:00", "waves", ["b"]]]));

    await untilPlaying(a, "rain");
    await untilPlaying(b, "waves");
  });

  test("an event starts at its minute, once per device, in the same tab", async (t) => {
    const c = await TestController.start(t, at(9, 58));
    const [a, b] = [await c.connect("a"), await c.connect("b", { delayMs: 50 })];
    await c.activate(
      await c.createSchedule([["08:00", "wind"], ["10:00", "rain"], ["10:00", "waves", ["b"]]])
    );
    await untilPlaying(a, "wind");
    await untilPlaying(b, "wind");
    const tabs = [a.scheduleTabId, b.scheduleTabId];

    await c.setClock(at(10, 0));

    await untilPlaying(a, "rain");
    await untilPlaying(b, "waves");
    await settle();
    assert.deepEqual(a.opened, ["wind", "rain"]);
    assert.deepEqual(b.opened, ["wind", "waves"]);
    assert.deepEqual([a.scheduleTabId, b.scheduleTabId], tabs);
  });

  test("deactivating closes the schedule's tab but not one opened by hand", async (t) => {
    const c = await TestController.start(t, at(10, 0));
    const a = await c.connect("a");
    const schedule = await c.createSchedule([["08:00", "rain"]]);
    await c.activate(schedule);
    await untilPlaying(a, "rain");
    await c.openManually("music", ["a"]);
    await untilPlaying(a, "music", "rain");

    await c.deactivate(schedule);

    await untilPlaying(a, "music");
  });

  test("deactivating stops a sound that a slow device hasn't opened yet", async (t) => {
    const c = await TestController.start(t, at(10, 0));
    const a = await c.connect("a", { delayMs: 200 });
    const schedule = await c.createSchedule([["08:00", "rain"]]);

    await c.activate(schedule);
    await c.deactivate(schedule);

    await until("the device was asked to open the sound", () => a.opened.length === 1);
    await settle();
    assert.deepEqual(a.playing, []);
  });

  test("a slow answer to a manual open isn't taken for the schedule's tab", async (t) => {
    const c = await TestController.start(t, at(10, 0));
    const [a, b] = [await c.connect("a"), await c.connect("b", { delayMs: 200 })];
    const schedule = await c.createSchedule([["08:00", "rain", ["a"]]]);

    await c.openManually("music", ["b"]);
    await c.activate(schedule);
    await untilPlaying(a, "rain");
    await untilPlaying(b, "music");
    await c.deactivate(schedule);

    await untilPlaying(a);
    await settle();
    assert.deepEqual(b.playing, ["music"]);
  });

  test("deleting an event or the active schedule stops the devices it leaves without a sound", async (t) => {
    const c = await TestController.start(t, at(10, 0));
    const [a, b] = [await c.connect("a"), await c.connect("b")];
    const schedule = await c.createSchedule([["08:00", "rain", ["a"]], ["08:00", "waves", ["b"]]]);
    await c.activate(schedule);
    await untilPlaying(a, "rain");
    await untilPlaying(b, "waves");

    const { schedules } = await c.api("GET", "/api/schedules");
    const rain = schedules[0].events.find((e: { targetDeviceIds: string[] }) => e.targetDeviceIds[0] === "a");
    await c.api("DELETE", `/api/schedules/${schedule}/events/${rain.id}`);
    await untilPlaying(a);
    assert.deepEqual(b.playing, ["waves"]);

    await c.api("DELETE", `/api/schedules/${schedule}`);
    await untilPlaying(b);
  });
});

describe("devices that connect during a schedule", { concurrency: 4 }, () => {
  test("a device that connects late starts its current sound", async (t) => {
    const c = await TestController.start(t, at(10, 0));
    const a = await c.connect("a");
    await c.disconnect(a);
    await c.activate(await c.createSchedule([["08:00", "rain", ["a"]]]));

    await c.reconnect(a);

    await untilPlaying(a, "rain");
    await until("the tab is recorded", async () => (await c.state()).scheduleTabIds.a === a.scheduleTabId);
  });

  test("a device plays again after its browser restarts", async (t) => {
    const c = await TestController.start(t, at(10, 0));
    const a = await c.connect("a");
    await c.activate(await c.createSchedule([["08:00", "rain"]]));
    await untilPlaying(a, "rain");

    await c.disconnect(a);
    a.forgetTabs();
    await c.reconnect(a);

    await untilPlaying(a, "rain");
  });

  test("reconnecting doesn't restart a sound that is already right", async (t) => {
    const c = await TestController.start(t, at(10, 0));
    const a = await c.connect("a");
    await c.activate(await c.createSchedule([["08:00", "rain"]]));
    await untilPlaying(a, "rain");

    for (let i = 0; i < 5; i++) {
      await c.disconnect(a);
      await c.reconnect(a);
    }

    await settle();
    assert.deepEqual(a.opened, ["rain"]);
  });

  test("a device that was offline for an event switches to it in the same tab", async (t) => {
    const c = await TestController.start(t, at(9, 58));
    const a = await c.connect("a");
    await c.activate(await c.createSchedule([["08:00", "rain"], ["10:00", "waves"]]));
    await untilPlaying(a, "rain");
    const tab = a.scheduleTabId;

    await c.disconnect(a);
    await c.setClock(at(10, 5));
    await c.reconnect(a);

    await untilPlaying(a, "waves");
    assert.equal(a.scheduleTabId, tab);
  });

  test("a one-time sound that is playing survives a reconnect", async (t) => {
    const c = await TestController.start(t, at(10, 0));
    const a = await c.connect("a");
    const schedule = await c.createSchedule([["08:00", "rain"]]);
    await c.addEvent(schedule, ["09:00", "bells"], { recurrence: { type: "once", date: TODAY } });
    await c.activate(schedule);
    await untilPlaying(a, "bells");

    await c.disconnect(a);
    await c.reconnect(a);

    await settle();
    assert.deepEqual(a.opened, ["bells"]);
  });

  test("an event is skipped while the schedule is paused", async (t) => {
    const c = await TestController.start(t, at(9, 58));
    const a = await c.connect("a");
    await c.activate(await c.createSchedule([["08:00", "wind"], ["10:00", "rain"]]));
    await untilPlaying(a, "wind");
    await c.api("POST", "/api/state/schedule-enabled", { enabled: false });

    await c.setClock(at(10, 0));

    await settle();
    assert.deepEqual(a.opened, ["wind"]);
  });

  test("a device that connects while the schedule is paused starts nothing", async (t) => {
    const c = await TestController.start(t, at(10, 0));
    const a = await c.connect("a");
    await c.disconnect(a);
    await c.activate(await c.createSchedule([["08:00", "rain"]]));
    await c.api("POST", "/api/state/schedule-enabled", { enabled: false });

    await c.reconnect(a);

    await settle();
    assert.deepEqual(a.opened, []);
  });

  test("a schedule tab without a reported URL is left alone", async (t) => {
    const c = await TestController.start(t, at(10, 0));
    const a = await c.connect("a", { omitsTabUrl: true });
    await c.activate(await c.createSchedule([["08:00", "rain"]]));
    await untilPlaying(a, "rain");

    await c.disconnect(a);
    await c.reconnect(a);

    await settle();
    assert.deepEqual(a.opened, ["rain"]);
  });

  test("a schedule tab is closed if the schedule stopped while the device was offline", async (t) => {
    const c = await TestController.start(t, at(10, 0));
    const a = await c.connect("a");
    const schedule = await c.createSchedule([["08:00", "rain"]]);
    await c.activate(schedule);
    await untilPlaying(a, "rain");

    await c.disconnect(a);
    await c.deactivate(schedule);
    await c.reconnect(a);

    await untilPlaying(a);
  });
});

describe("controller restarts", { concurrency: 4 }, () => {
  test("a restart in an event's minute doesn't restart its sound", async (t) => {
    const c = await TestController.start(t, at(10, 0));
    const a = await c.connect("a");
    await c.activate(await c.createSchedule([["08:00", "wind"], ["10:00", "rain"]]));
    await untilPlaying(a, "rain");

    await c.restart(at(10, 0, 5));
    await c.reconnect(a);

    await settle();
    assert.deepEqual(a.opened, ["rain"]);
  });

  test("an event isn't missed when its minute ends right after a restart", async (t) => {
    const c = await TestController.start(t, at(10, 0));
    const a = await c.connect("a");
    await c.activate(await c.createSchedule([["08:00", "wind"], ["10:00", "rain"]]));
    await untilPlaying(a, "rain");

    await c.disconnect(a);
    a.forgetTabs();
    await c.restart(at(10, 0, 30));
    await c.reconnect(a);
    // Lets the controller handle the connection, but not reach its first tick.
    await sleep(200);
    await c.setClock(at(10, 1));

    await untilPlaying(a, "rain");
  });
});
