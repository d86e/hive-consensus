import fs from "node:fs";
import path from "node:path";

/**
 * Write a file atomically and durably: the bytes go to a temporary sibling, are
 * fsynced, then renamed over the target (the parent directory is fsynced best
 * effort). The old content is either fully replaced or left untouched; readers never
 * see a half-written file.
 */
export function writeFileAtomic(file, data, { mode } = {}) {
  const temp = file + ".tmp-" + process.pid + "-" + Date.now() + "-" + Math.random().toString(36).slice(2);
  const fd = fs.openSync(temp, "wx", mode === undefined ? 0o644 : mode);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    if (mode === undefined) {
      try {
        fs.chmodSync(temp, fs.statSync(file).mode);
      } catch {
        // keep the default mode for a new file
      }
    }
    fs.renameSync(temp, file);
  } finally {
    try {
      if (fs.existsSync(temp)) fs.rmSync(temp, { force: true });
    } catch {
      // the temporary file is gone
    }
  }
  try {
    const dirFd = fs.openSync(path.dirname(file), "r");
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {
    // platform without directory fsync
  }
}
