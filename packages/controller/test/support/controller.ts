import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { ControllerState } from "@schedurler/shared";
import { FakeDevice, type FakeDeviceOptions } from "./fakeDevice";

const ENTRY = path.resolve(__dirname, "../../src/index.ts");
const CLOCK = pathToFileURL(path.resolve(__dirname, "clock.mjs")).href;
const TIMEOUT_MS = 10_000;

/** 2026-01-07 is a Wednesday. */
export function at(hours: number, minutes: number, seconds = 0): Date {
  return new Date(2026, 0, 7, hours, minutes, seconds);
}

/** [time, sound, target device ids] */
export type EventSpec = [time: string, sound: string, deviceIds?: string[]];

/** Wait for a condition, and fail with its description if it never holds. */
export async function until(what: string, condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (!(await condition())) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting until ${what}`);
    await sleep(20);
  }
}

/** Give the controller time to send something it shouldn't. Longer than its one-second tick. */
export function settle(): Promise<void> {
  return sleep(1_300);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function findFreePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
}

/** A real controller in its own process, with its own data folder and a clock the test sets. */
export class TestController {
  private process: ChildProcess | null = null;
  private readonly devices: FakeDevice[] = [];
  private readonly bookmarkIds = new Map<string, string>();

  private constructor(
    private readonly port: number,
    private readonly dataDir: string,
    private now: Date
  ) {}

  /** Start a controller that is stopped and deleted when the test ends. */
  static async start(t: TestContext, now: Date): Promise<TestController> {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "schedurler-test-"));
    const controller = new TestController(await findFreePort(), dataDir, now);

    t.after(async () => {
      for (const device of controller.devices) await device.disconnect();
      await controller.stop();
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
    });

    await controller.launch();
    return controller;
  }

  async restart(now: Date = this.now): Promise<void> {
    await this.stop();
    this.now = now;
    await this.launch();
  }

  async setClock(now: Date): Promise<void> {
    assert.ok(this.process);
    this.now = now;
    const reply = once(this.process, "message");
    this.process.send(now.getTime());
    await reply;
  }

  /** Create a device and connect it. */
  async connect(id: string, options?: FakeDeviceOptions): Promise<FakeDevice> {
    const device = new FakeDevice(`ws://127.0.0.1:${this.port}/ws`, id, options);
    this.devices.push(device);
    await this.reconnect(device);
    return device;
  }

  /** Connect a device and wait until the controller lists it as online. */
  async reconnect(device: FakeDevice): Promise<void> {
    await device.connect();
    await until(`${device.id} is online`, () => this.isOnline(device.id));
  }

  async disconnect(device: FakeDevice): Promise<void> {
    await device.disconnect();
    await until(`${device.id} is offline`, async () => !(await this.isOnline(device.id)));
  }

  async isOnline(deviceId: string): Promise<boolean> {
    const { devices } = await this.api("GET", "/api/devices");
    return devices.some((d: { id: string; online: boolean }) => d.id === deviceId && d.online);
  }

  async state(): Promise<ControllerState> {
    return (await this.api("GET", "/api/state")).state;
  }

  /** The id of the bookmark for a sound, created on first use. Its URL is soundUrl(name). */
  async bookmark(sound: string): Promise<string> {
    let id = this.bookmarkIds.get(sound);
    if (!id) {
      const body = { name: sound, url: soundUrl(sound), keywords: [] };
      id = (await this.api("POST", "/api/bookmarks", body)).bookmark.id as string;
      this.bookmarkIds.set(sound, id);
    }
    return id;
  }

  async addEvent(scheduleId: string, [time, sound, deviceIds]: EventSpec, extra: object = {}): Promise<void> {
    await this.api("POST", `/api/schedules/${scheduleId}/events`, {
      time,
      bookmarkId: await this.bookmark(sound),
      enabled: true,
      ...(deviceIds ? { targetDeviceIds: deviceIds } : {}),
      ...extra
    });
  }

  async createSchedule(events: EventSpec[]): Promise<string> {
    const id = (await this.api("POST", "/api/schedules", { name: "test" })).schedule.id as string;
    for (const event of events) await this.addEvent(id, event);
    return id;
  }

  async activate(scheduleId: string): Promise<void> {
    await this.api("POST", `/api/schedules/${scheduleId}/activate`);
  }

  async deactivate(scheduleId: string): Promise<void> {
    await this.api("POST", `/api/schedules/${scheduleId}/deactivate`);
  }

  /** Open a sound by hand, outside any schedule. */
  async openManually(sound: string, deviceIds: string[]): Promise<void> {
    await this.api("POST", "/api/commands/open-url", { url: soundUrl(sound), deviceIds, source: "manual" });
  }

  /** Call the HTTP API, and fail the test on an error response. */
  async api(method: string, route: string, body?: object): Promise<any> {
    const response = await fetch(`http://127.0.0.1:${this.port}${route}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body && JSON.stringify(body)
    });
    const text = await response.text();
    assert.ok(response.ok, `${method} ${route}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  }

  private async launch(): Promise<void> {
    this.process = spawn(process.execPath, ["--import", "tsx", "--import", CLOCK, ENTRY], {
      env: {
        ...process.env,
        TEST_NOW: String(this.now.getTime()),
        HOST: "127.0.0.1",
        PORT: String(this.port),
        SHARED_DATA_DIR: path.join(this.dataDir, "shared"),
        LOCAL_DATA_DIR: path.join(this.dataDir, "local")
      },
      stdio: ["ignore", "ignore", "inherit", "ipc"]
    });

    await until("the controller answers", async () => {
      assert.equal(this.process?.exitCode, null, "The controller exited while starting");
      return fetch(`http://127.0.0.1:${this.port}/health`).then((r) => r.ok, () => false);
    });
  }

  private async stop(): Promise<void> {
    const child = this.process;
    this.process = null;
    if (!child || child.exitCode !== null) return;
    child.kill();
    await once(child, "exit");
  }
}

export function soundUrl(sound: string): string {
  return `https://example.com/${sound}`;
}
