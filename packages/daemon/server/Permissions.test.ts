import { spawn } from "child_process";
import { once } from "events";
import fs from "fs";
import os from "os";
import path from "path";
import { expect, test } from "vitest";
import { isAppGone } from "./Permissions.ts";

test("knows when the executable a process runs from has been deleted, not only replaced or moved", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "miks-gone-"));
  const app = path.join(dir, "Old.app");
  fs.mkdirSync(app);
  // Our ripgrep, waiting on its input: it's in one file, unlike Homebrew's
  // Node, and macOS doesn't mind a copy, as it does of its own programs.
  fs.copyFileSync(path.join(import.meta.dirname, "../ripgrep/build/rg"), path.join(app, "rg"));
  const child = spawn(path.join(app, "rg"), ["anything", "-"]);
  try {
    await once(child, "spawn");
    expect(await isAppGone(child.pid)).toBe(false);

    // As Squirrel does it: moved away, then deleted.
    const moved = path.join(dir, "com.nfarina.miks.ShipIt.abc");
    fs.renameSync(app, path.join(dir, "Moved.app"));
    expect(await isAppGone(child.pid)).toBe(false);
    fs.renameSync(path.join(dir, "Moved.app"), moved);
    expect(await isAppGone(child.pid)).toBe(true);
    fs.rmSync(moved, { recursive: true });
    expect(await isAppGone(child.pid)).toBe(true);
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 10_000);
