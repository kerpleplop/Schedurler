import assert from "node:assert/strict";
import { link, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readJsonFile, writeJsonFile } from "../src/storage/jsonFile";

test("saving swaps in a new file, so a crash can't leave a half-written one", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "schedurler-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "data.json");
  const oldFile = path.join(dir, "old.json");
  await writeJsonFile(file, "old");
  // A second name for the same file, which shows whether its content is ever overwritten.
  await link(file, oldFile);

  await writeJsonFile(file, "new");

  assert.equal(await readJsonFile(file), "new");
  assert.equal(JSON.parse(await readFile(oldFile, "utf8")), "old");
});
