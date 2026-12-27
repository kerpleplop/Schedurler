import assert from "node:assert/strict";
import { link, mkdtemp, open, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { readJsonFile, writeJsonFile } from "../src/storage/jsonFile";

async function createDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "schedurler-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("saving swaps in a new file, so a crash can't leave a half-written one", async (t) => {
  const dir = await createDir(t);
  const file = path.join(dir, "data.json");
  const oldFile = path.join(dir, "old.json");
  await writeJsonFile(file, "old");
  // A second name for the same file, which shows whether its content is ever overwritten.
  await link(file, oldFile);

  await writeJsonFile(file, "new");

  assert.equal(await readJsonFile(file), "new");
  assert.equal(JSON.parse(await readFile(oldFile, "utf8")), "old");
});

// Only Windows refuses to replace an open file, so this can't fail elsewhere.
test("saving waits for another program to let go of the file", async (t) => {
  const file = path.join(await createDir(t), "data.json");
  await writeJsonFile(file, "old");
  const heldOpen = await open(file, "r");
  setTimeout(() => heldOpen.close(), 200);

  await writeJsonFile(file, "new");

  assert.equal(await readJsonFile(file), "new");
});
