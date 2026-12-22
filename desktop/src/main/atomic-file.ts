import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

// Windows readers can briefly hold either name without FILE_SHARE_DELETE.
// Most saves need one rename. Keep the synchronous UI-thread wait below 100ms.
export function renameWithRetrySync(temporary: string, destination: string): void {
  for (let delay = 5; ; delay *= 2) {
    try { fs.renameSync(temporary, destination); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || delay > 40 ||
          (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
  }
}

/** Publish a complete file in its destination directory. Private by default. */
export function atomicWriteFile(filePath: string, contents: string | Buffer, mode = 0o600): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const temporary = path.join(dir, `.${path.basename(filePath)}.${randomUUID()}.tmp`);
  const fd = fs.openSync(temporary, "wx", mode);
  try {
    try {
      fs.writeFileSync(fd, contents, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    renameWithRetrySync(temporary, filePath);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch { /* Preserve the original storage error. */ }
    throw error;
  }
}
