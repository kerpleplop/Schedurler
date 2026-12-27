import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ControllerState, OpenUrlCommand, Schedule } from "@schedurler/shared";
import { OpenCommands } from "../src/openCommands";
import { ScheduleRunner, type ScheduleRunnerOptions } from "../src/scheduler";

const BEFORE = new Date(2026, 0, 7, 9, 59, 30);
const EVENT_TIME = new Date(2026, 0, 7, 10, 0);

const SCHEDULE: Schedule = {
  id: "s",
  name: "s",
  events: [{ id: "rain", time: "10:00", bookmarkId: "rain", enabled: true }]
};

/** A runner with one connected device, in-memory data, and a clock that only moves when told to. */
function startRunner(t: TestContext): { runner: ScheduleRunner; sent: OpenUrlCommand[] } {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: BEFORE });

  const sent: OpenUrlCommand[] = [];
  const state = { activeScheduleId: "s", scheduleEnabled: true, scheduleTabIds: {} };
  const options = {
    stateRef: { current: state as unknown as ControllerState },
    schedulesStore: { list: async () => [SCHEDULE], recordFire: async () => {} },
    bookmarksStore: {
      list: async () => [{ id: "rain", name: "rain", url: "https://example.com/rain" }],
      recordOpen: async () => {}
    },
    devicesStore: { list: async () => [] },
    socketServer: {
      getConnectedDeviceIds: () => ["a"],
      getConnectionCount: () => 1,
      sendCommand: (command: OpenUrlCommand) => sent.push(command) > 0
    },
    openCommands: new OpenCommands(),
    controllerStateStore: { save: async () => {} },
    browserSocketServer: { broadcast: () => {} },
    onLog: () => {}
  };

  const runner = new ScheduleRunner(options as unknown as ScheduleRunnerOptions);
  t.after(() => runner.stop());
  return { runner, sent };
}

/** Let the runner finish the work it has started. */
async function finishWork(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

test("a device that connects while its event is being sent gets it once", async (t) => {
  const { runner, sent } = startRunner(t);

  t.mock.timers.tick(EVENT_TIME.getTime() - BEFORE.getTime());
  await runner.catchUpDevice("a", undefined);

  await finishWork();
  assert.equal(sent.length, 1);
});

test("a device that connects just before its event is sent gets it once", async (t) => {
  const { runner, sent } = startRunner(t);
  t.mock.timers.setTime(EVENT_TIME.getTime());

  await runner.catchUpDevice("a", undefined);
  t.mock.timers.tick(1_000);

  await finishWork();
  assert.equal(sent.length, 1);
});
