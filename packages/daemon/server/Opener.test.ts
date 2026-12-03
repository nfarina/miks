import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { type Daemon, serve } from "./daemon.ts";

let home: string;
let daemon: Daemon;

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "miks test-"));
  daemon = await serve({ socketPath: path.join(home, "miks.sock"), command: ["/bin/bash", "--norc", "--noprofile"] });
});

afterEach(async () => {
  await daemon.close();
  fs.rmSync(home, { recursive: true, force: true });
});

const state = () => daemon.workspaces.getState();

test("closing a new workspace goes back to the one you were in, unless you went elsewhere since", async () => {
  const first = daemon.workspaces.createWorkspace({ cwd: home });
  const second = daemon.workspaces.createWorkspace({ cwd: home });
  daemon.workspaces.createWorkspace({ cwd: home });
  daemon.workspaces.select(first);

  const made = daemon.workspaces.createWorkspace({ cwd: home });
  daemon.workspaces.closeWorkspace(made);
  await expect.poll(() => state().workspaces.length).toBe(3);
  expect(state().activeWorkspaceId).toBe(first);

  // Been to another since: the one in its place, as before.
  const again = daemon.workspaces.createWorkspace({ cwd: home });
  daemon.workspaces.select(second);
  daemon.workspaces.select(again);
  daemon.workspaces.closeWorkspace(again);
  await expect.poll(() => state().workspaces.length).toBe(3);
  expect(state().activeWorkspaceId).toBe(state().workspaces[2].id);
});

test("closing a new tab goes back to the tab it was opened from", async () => {
  const workspaceId = daemon.workspaces.createWorkspace({ cwd: home });
  const first = state().workspaces[0].tabs[0].id;
  daemon.workspaces.createTab(workspaceId);
  daemon.workspaces.select(workspaceId, first);

  const made = (await daemon.workspaces.newTab(workspaceId))!;
  expect(state().workspaces[0].tabs.map((tab) => tab.id).indexOf(made)).toBe(1);
  daemon.workspaces.closeTab(made);
  await expect.poll(() => state().workspaces[0].tabs.length).toBe(2);
  expect(state().workspaces[0].activeTabId).toBe(first);
});
