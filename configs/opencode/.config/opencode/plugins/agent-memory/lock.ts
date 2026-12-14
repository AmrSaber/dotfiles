import { dlopen, FFIType } from "bun:ffi";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";

const { symbols: libc } = dlopen("libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
const LOCK_EX_NB = 2 | 4;

// Non-blocking exclusive flock. A contender gets undefined and should exit cleanly. The kernel drops the
// lock when the holder dies, so there is no stale-lock cleanup.
export function tryLock(path: string): (() => void) | undefined {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "a");
  if (libc.flock(fd, LOCK_EX_NB) !== 0) {
    closeSync(fd);
    return undefined;
  }
  return () => closeSync(fd);
}
