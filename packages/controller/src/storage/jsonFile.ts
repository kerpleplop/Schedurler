import { mkdir, open, readFile, rename } from "node:fs/promises";
import path from "node:path";

const REPLACE_ATTEMPTS = 20;
const REPLACE_RETRY_MS = 50;
const FILE_IN_USE_CODES = ["EPERM", "EACCES", "EBUSY"];

// Reads and writes of the same file are serialized in-process, so a read never sees a
// half-written file when several devices report at once.
const fileQueues = new Map<string, Promise<unknown>>();

function serialized<T>(filePath: string, task: () => Promise<T>): Promise<T> {
  const previous = fileQueues.get(filePath) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.catch(() => undefined);

  fileQueues.set(filePath, tail);
  void tail.then(() => {
    if (fileQueues.get(filePath) === tail) {
      fileQueues.delete(filePath);
    }
  });

  return run;
}

async function ensureParentDirectory(filePath: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
}

/** Move a file over another. Windows refuses while another program has the target open, so keep trying briefly. */
async function replaceFile(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (attempt === REPLACE_ATTEMPTS || !FILE_IN_USE_CODES.includes(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, REPLACE_RETRY_MS));
    }
  }
}

export async function ensureJsonFile<T>(
  filePath: string,
  defaultValue: T
): Promise<void> {
  await ensureParentDirectory(filePath);

  try {
    await readFile(filePath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;

    if (code === "ENOENT") {
      await writeJsonFile(filePath, defaultValue);
      return;
    }

    throw error;
  }
}

export async function readJsonFile(filePath: string): Promise<unknown> {
  const raw = await serialized(filePath, () => readFile(filePath, "utf8"));
  return JSON.parse(raw);
}

export async function writeJsonFile<T>(
  filePath: string,
  value: T
): Promise<void> {
  await serialized(filePath, async () => {
    await ensureParentDirectory(filePath);

    // Swapping in a finished file means a crash or power cut can't leave a half-written one.
    const tempPath = `${filePath}.tmp`;
    const file = await open(tempPath, "w");
    try {
      await file.writeFile(JSON.stringify(value, null, 2) + "\n", "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await replaceFile(tempPath, filePath);
  });
}

