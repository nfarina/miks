import { spawn } from "child_process";
import fs from "fs";
import http from "http";
import net from "net";
import os from "os";
import path from "path";
import { WebSocket, WebSocketServer } from "ws";
import type { AgentKind, ClientInfo, ClientMessage, DaemonMessage } from "../shared/protocol.ts";
import { fetchImageForPanel, findPaths, readImageForPanel, showFolder } from "./Files.ts";
import { findDefinition, stopLanguageServers } from "./Language.ts";
import { listFiles, readFolder, searchFiles } from "./Search.ts";
import type { PaneViewer } from "./Pane.ts";
import { checkPermissions, isAppGone, permissionsApp, requestPermission } from "./Permissions.ts";
import { browseUrl } from "../shared/browse.ts";
import { dictationState, keysPath, transcribe } from "./Dictation.ts";
import { versionInfo, versionReport } from "./Version.ts";
import { isProxyRequest, proxyConnect, proxyRequest } from "./Proxy.ts";
import { Push } from "./Push.ts";
import { type SavedState, Workspaces } from "./Workspaces.ts";

/** How often the iOS app's sockets are pinged; one that misses a ping is gone. */
const DEVICE_PING = 15_000;

export type Daemon = {
  workspaces: Workspaces;
  /** Whether a saved layout was brought back. */
  restored: boolean;
  /** Saves the layout (when persisting), then ends every pane. */
  close(): Promise<void>;
};

/**
 * Serves the daemon on a Unix socket: a WebSocket at `/ws` for UIs, and a
 * small HTTP API for hooks. A Unix socket rather than a TCP port because
 * anything that can connect can type into your shells; this way that's only
 * processes running as you, and no web page can reach it the way it could
 * reach localhost.
 */
/** Its own route for each agent, so a daemon too old to know one turns it away. */
const HOOK_ROUTES: Record<string, AgentKind | undefined> = {
  "/api/hook": "claude",
  "/api/hook/codex": "codex",
  "/api/hook/antigravity": "antigravity",
  "/api/hook/grok": "grok",
};

export async function serve({
  socketPath,
  statePath,
  command,
  claudeCommand,
  codexCommand,
  agyCommand,
  grokCommand,
  onStop,
}: {
  socketPath: string;
  /** Where the layout is saved and restored from; none, no persistence. */
  statePath?: string;
  /** What each pane runs, instead of a login shell. For tests. */
  command?: string[];
  /** What resumes a Claude session. For tests. */
  claudeCommand?: string;
  /** What resumes a Codex session. For tests. */
  codexCommand?: string;
  /** What resumes an Antigravity conversation. For tests. */
  agyCommand?: string;
  /** What resumes a grok session. For tests. */
  grokCommand?: string;
  /**
   * Asked to stop: when the last window left after its Mac's Miks quit, or
   * to restart (Restart daemon… from any window, this Mac's or another's,
   * which can't start one itself). Without it, neither is offered.
   */
  onStop?: (restart: boolean) => void;
}): Promise<Daemon> {
  // macOS caps socket paths at 104 bytes and quietly truncates longer ones.
  if (Buffer.byteLength(socketPath) > 103) {
    throw new Error(`The socket path is too long for macOS (over 103 bytes): ${socketPath}`);
  }

  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  await removeStaleSocket(socketPath);

  const workspaces = new Workspaces({ socketPath, command, claudeCommand, codexCommand, agyCommand, grokCommand });

  const saved = statePath ? readSavedState(statePath) : null;
  const restored = !!saved?.workspaces.some((w) => w.tabs.length > 0);
  if (saved && restored) workspaces.restore(saved);
  const persistence = statePath ? persist(workspaces, statePath) : null;

  const cwdPoll = setInterval(() => workspaces.pollCwds(), 2000);
  cwdPoll.unref();
  // Cheap (one ioctl per pane), so often enough that a tab says `top` about
  // when top appears.
  const foregroundPoll = setInterval(() => workspaces.pollForeground(), 500);
  foregroundPoll.unref();

  // Connected UIs.
  const sockets = new Set<WebSocket>();
  // Which Miks each says it is (`hello`), and which connection each pane viewer is.
  const clients = new Map<WebSocket, ClientInfo>();
  const viewerSockets = new WeakMap<PaneViewer, WebSocket>();
  // Every connection for `miks version`, and whether it's `you`.
  const versionWindows = (you?: WebSocket | null) => [...sockets].map((other) => ({ client: clients.get(other) ?? null, you: other === you }));
  // The iOS app's, by the device each is on, and whether it's showing this Mac.
  const devices = new Map<WebSocket, { deviceId: string; visible: boolean }>();
  const push = new Push({
    home: path.dirname(socketPath),
    onScreen: (deviceId) => [...devices.values()].some((device) => device.deviceId === deviceId && device.visible),
  });
  // A phone that locks with the app open suspends it without a word, and its
  // socket stays open here, showing this Mac, for minutes: one that doesn't
  // answer a ping by the next goes.
  const answered = new Set<WebSocket>();
  const devicePing = setInterval(() => {
    for (const socket of devices.keys()) {
      if (!answered.delete(socket)) {
        socket.terminate();
        continue;
      }
      socket.ping();
    }
  }, DEVICE_PING);
  devicePing.unref();

  /** Tells every window first, so the ones on this Mac wait for the new daemon. */
  const restart = () => {
    if (!onStop) return;
    const out = JSON.stringify({ type: "restarting" } satisfies DaemonMessage);
    for (const socket of sockets) if (socket.readyState === WebSocket.OPEN) socket.send(out);
    setImmediate(() => onStop(true));
  };
  let stopWhenIdle = false;

  const server = http.createServer((req, res) => {
    // The panel's browser, going out from this Mac (Proxy.ts).
    if (isProxyRequest(req)) return proxyRequest(req, res);

    const url = new URL(req.url ?? "/", "http://miks");

    if (req.method === "GET" && url.pathname === "/api/ping") {
      // How many UIs are connected, so one quitting can tell whether another
      // (the dev build beside Miks.app, say) still needs the daemon.
      return json(res, 200, { ok: true, pid: process.pid, clients: sockets.size, stopWhenIdle });
    }

    // `miks version`, as text.
    if (req.method === "GET" && url.pathname === "/api/version") {
      // The window typing is the one last in use in the tab it was typed in.
      const viewer = workspaces.getPane(url.searchParams.get("pane") ?? "")?.viewerInUse;
      const socket = viewer && viewerSockets.get(viewer);
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      return res.end(versionReport(versionInfo(versionWindows(socket)), { color: url.searchParams.get("color") === "1" }));
    }

    if (req.method === "POST" && url.pathname === "/api/restart") {
      if (!onStop) return json(res, 501, { message: "This daemon can't restart itself." });
      json(res, 200, { ok: true });
      restart();
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/running") {
      return json(res, 200, { running: workspaces.running() });
    }

    if (req.method === "GET" && url.pathname === "/api/state") {
      return json(res, 200, workspaces.getState());
    }

    if (req.method === "POST" && url.pathname === "/api/keep") {
      const pane = url.searchParams.get("pane");
      return readText(req).then((command) => {
        if (pane) workspaces.keep(pane, command);
        json(res, 200, { ok: true });
      });
    }

    // `miks open` and `miks edit`: the body is the file's absolute path. With
    // wait=1, answered once the file's closed in the panel (`--wait`).
    if (req.method === "POST" && url.pathname === "/api/open") {
      const pane = url.searchParams.get("pane") ?? "";
      return readText(req).then(async (file) => {
        if (!workspaces.getPane(pane)) return json(res, 404, { message: "No such tab." });
        if (!path.isAbsolute(file)) return json(res, 400, { message: "The path must be absolute." });
        const edit = url.searchParams.get("edit") === "1";
        const wait = url.searchParams.get("wait") === "1";
        await workspaces.openFile(pane, file, { edit, wait });
        json(res, 200, { ok: true });
      });
    }

    // `miks browse`: the body is what it was given, a URL or nearly.
    if (req.method === "POST" && url.pathname === "/api/browse") {
      const pane = url.searchParams.get("pane") ?? "";
      return readText(req).then((input) => {
        if (!workspaces.getPane(pane)) return json(res, 404, { message: "No such tab." });
        const address = browseUrl(input);
        if (!address) return json(res, 400, { message: `Not a web address: ${input}` });
        workspaces.openPage(pane, address);
        json(res, 200, { url: address });
      });
    }

    if (req.method === "POST" && url.pathname === "/api/drop") {
      const pane = workspaces.getPane(url.searchParams.get("pane") ?? "");
      const into = url.searchParams.get("into");
      return (async () => {
        const folder = into === "cwd" ? ((await pane?.cwd()) ?? os.homedir()) : fs.mkdtempSync(path.join(os.tmpdir(), "miks-drop-"));
        return receiveDrop(req, folder);
      })().then(
        (saved) => json(res, 200, { path: saved }),
        (error) => json(res, 500, { message: String(error?.message ?? error) }),
      );
    }

    // Claude asking questions (claude-hook.sh): held until they're answered,
    // here or in its terminal (Workspaces.ask), what it's told the answer.
    if (req.method === "POST" && url.pathname === "/api/hook/ask") {
      const pane = url.searchParams.get("pane") ?? "";
      return readJson(req).then((payload) => {
        const respond = (output: object | null) => {
          if (res.writableEnded) return;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(output ? JSON.stringify(output) : "");
        };
        // Its hook gone (timed out, or Claude Code quit): nothing to answer.
        res.on("close", () => workspaces.releaseAsk(pane, null, respond));
        workspaces.ask(pane, payload, respond);
      });
    }

    const hookAgent = HOOK_ROUTES[url.pathname];
    if (req.method === "POST" && hookAgent) {
      const pane = url.searchParams.get("pane");
      return readJson(req).then((payload) => {
        if (pane) workspaces.applyHook(pane, payload, hookAgent);
        json(res, 200, { ok: true });
      });
    }

    json(res, 404, { message: "Not found." });
  });

  //
  // UI connections.
  //

  server.on("connect", proxyConnect);

  const wss = new WebSocketServer({ server, path: "/ws" });

  // Whether there's a Groq key, so the microphone can say so before you talk.
  const home = path.dirname(socketPath);
  const checkDictation = () => workspaces.setDictation(dictationState(home));
  checkDictation();
  fs.watchFile(keysPath(home), { interval: 2000, persistent: false }, checkDictation);

  // Whether an update deleted the app we run from. It relaunches the UI, so
  // each window connecting is when to look.
  const checkApp = async () => {
    if (!workspaces.getState().appGone && (await isAppGone())) workspaces.setAppGone();
  };

  let broadcastPending = false;
  workspaces.on("change", () => {
    // Coalesce bursts (a tab closing changes several things at once).
    if (broadcastPending) return;
    broadcastPending = true;
    setImmediate(() => {
      broadcastPending = false;
      const state = workspaces.getState();
      push.update(state);
      const message = JSON.stringify({ type: "state", state } satisfies DaemonMessage);
      for (const socket of sockets) socket.send(message);
    });
  });

  // After the state with its tab in it.
  workspaces.on("reopenedDraft", (tabId, text) =>
    setImmediate(() => {
      const message = JSON.stringify({ type: "draft", tabId, text } satisfies DaemonMessage);
      for (const socket of sockets) if (socket.readyState === WebSocket.OPEN) socket.send(message);
    }),
  );

  wss.on("connection", (socket) => {
    sockets.add(socket);

    const send = (message: DaemonMessage) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
    };

    // This connection's viewer for each pane it has attached to.
    const viewers = new Map<string, PaneViewer>();
    // And the conversations it's watching, by tab, and the open files.
    const chats = new Map<string, () => void>();
    const files = new Map<string, ReturnType<Workspaces["watchFile"]>>();

    // This window's searches running, by request: what stops each.
    const searches = new Map<string, () => void>();

    const sendPermissions = async () =>
      send({ type: "permissions", app: await permissionsApp(), permissions: await checkPermissions() });

    socket.on("message", (raw) => {
      let message: ClientMessage;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }

      switch (message.type) {
        case "hello":
          if (message.client) clients.set(socket, message.client);
          send({ type: "state", state: workspaces.getState() });
          void checkApp();
          // Every tab's, empty ones too: a window that was away (the iOS app,
          // suspended) still has the draft that was sent while it was gone.
          for (const [tabId, text] of workspaces.getDrafts()) send({ type: "draft", tabId, text });
          return;
        case "running":
          return send({ type: "running", requestId: message.requestId, running: workspaces.running() });
        case "version":
          return send({ type: "version", requestId: message.requestId, info: versionInfo(versionWindows(socket)) });
        case "restart":
          restart();
          return;
        case "machineSettings":
          return workspaces.setMachineSettings(message.changes);
        case "draft": {
          const { tabId, text } = message;
          workspaces.setDraft(tabId, text);
          // To the others: the window it came from has it.
          const out = JSON.stringify({ type: "draft", tabId, text } satisfies DaemonMessage);
          for (const other of sockets) if (other !== socket && other.readyState === WebSocket.OPEN) other.send(out);
          return;
        }
        case "panel":
          return workspaces.setPanel(message.tabId, { open: message.open, view: message.view });
        case "answer":
          return workspaces.answer(message.tabId, message);
        case "skipAsk":
          return workspaces.skipAsk(message.tabId, message.text);
        case "createWorkspace":
          workspaces.createWorkspace(message);
          return;
        case "closeWorkspace":
          return workspaces.closeWorkspace(message.workspaceId);
        case "renameWorkspace":
          return workspaces.renameWorkspace(message.workspaceId, message.title);
        case "createTab": {
          const url = message.url && browseUrl(message.url);
          // The page after the tab's own broadcast, so it arrives in a tab on screen and opens its panel (ChatPanel).
          void workspaces.newTab(message.workspaceId).then((tabId) => tabId && url && setImmediate(() => workspaces.openPage(tabId, url, { fill: true })));
          return;
        }
        case "moveWorkspace":
          return workspaces.moveWorkspace(message.workspaceId, message.index);
        case "moveTab":
          return workspaces.moveTab(message.tabId, message.index);
        case "stopWhenIdle":
          stopWhenIdle = message.value;
          return;
        case "appearance":
          return workspaces.setDark(message.dark);
        case "closeTab":
          return workspaces.closeTab(message.tabId);
        case "reopen":
          return workspaces.reopen();
        case "select": {
          workspaces.select(message.workspaceId, message.tabId);
          const workspace = workspaces.getState().workspaces.find((w) => w.id === message.workspaceId);
          const tabId = message.tabId ?? workspace?.activeTabId;
          if (tabId) push.seen(tabId);
          return;
        }
        case "seen":
          // On a device, someone's looking; a window here may just be left on it.
          if (devices.has(socket)) push.seen(message.tabId);
          else void push.seenAtMac(message.tabId);
          return workspaces.markSeen(message.tabId);
        case "device":
          if (message.device) push.register({ ...message.device, deviceId: message.deviceId });
          if (!devices.has(socket)) {
            answered.add(socket);
            socket.on("pong", () => answered.add(socket));
          }
          devices.set(socket, { deviceId: message.deviceId, visible: message.visible });
          return;
        case "attach": {
          const pane = workspaces.getPane(message.tabId);
          if (!pane) return;

          const { tabId } = message;
          const previous = viewers.get(tabId);
          if (previous) pane.detach(previous);

          const viewer: PaneViewer = {
            snapshot: (data, cols, rows) => send({ type: "snapshot", tabId, data, cols, rows }),
            output: (data) => send({ type: "output", tabId, data }),
            size: (cols, rows) => send({ type: "size", tabId, cols, rows }),
          };
          viewers.set(tabId, viewer);
          viewerSockets.set(viewer, socket);
          const { cols, rows } = message;
          pane.attach(viewer, cols && rows ? { cols, rows } : undefined);
          return;
        }
        case "detach": {
          const viewer = viewers.get(message.tabId);
          if (viewer) workspaces.getPane(message.tabId)?.detach(viewer);
          viewers.delete(message.tabId);
          return;
        }
        case "watchChat": {
          const { tabId } = message;
          chats.get(tabId)?.();
          chats.set(
            tabId,
            workspaces.watchChat(tabId, (chat) => send({ type: "chat", tabId, ...chat })),
          );
          return;
        }
        case "unwatchChat":
          chats.get(message.tabId)?.();
          chats.delete(message.tabId);
          return;
        case "watchFile": {
          const { tabId, fileId } = message;
          const key = `${tabId}:${fileId ?? ""}`;
          files.get(key)?.stop();
          files.set(
            key,
            workspaces.watchFile(tabId, fileId, (file) => send({ type: "file", tabId, ...file })),
          );
          return;
        }
        case "unwatchFile": {
          const key = `${message.tabId}:${message.fileId ?? ""}`;
          files.get(key)?.stop();
          files.delete(key);
          return;
        }
        case "fileUnsaved":
          return files.get(`${message.tabId}:${message.fileId}`)?.unsaved(message.unsaved);
        case "saveFile": {
          const { tabId, fileId, content, mtime, force } = message;
          void workspaces
            .saveFile(tabId, fileId, content, mtime, force)
            .then((result) => send({ type: "fileSaved", tabId, fileId, ...result }));
          return;
        }
        case "closeFile":
          return workspaces.closeFileByHand(message.tabId, message.fileId);
        case "openFile":
          if (!path.isAbsolute(message.path)) return;
          return void workspaces.openFile(message.tabId, message.path, { edit: false, wait: false, preview: message.preview, at: message.at });
        case "keepFile":
          return workspaces.keepFile(message.tabId, message.fileId);
        case "readFolder": {
          const { requestId } = message;
          if (!path.isAbsolute(message.path)) return send({ type: "folder", requestId, error: "The path must be absolute." });
          void readFolder(message.path).then(
            (entries) => send({ type: "folder", requestId, entries }),
            (error) => send({ type: "folder", requestId, error: String(error?.message ?? error) }),
          );
          return;
        }
        case "search": {
          const { requestId } = message;
          searches.set(
            requestId,
            searchFiles(message.options, (files, end) => {
              if (end) searches.delete(requestId);
              send({ type: "searchResults", requestId, files, ...end });
            }),
          );
          return;
        }
        case "cancelSearch":
          searches.get(message.requestId)?.();
          searches.delete(message.requestId);
          return;
        case "listFiles": {
          const { requestId } = message;
          if (!path.isAbsolute(message.path)) return;
          void listFiles(message.path, message.roots, workspaces.recentFiles).then((list) => send({ type: "fileList", requestId, ...list }));
          return;
        }
        case "findDefinition": {
          const { requestId } = message;
          if (!path.isAbsolute(message.path)) return send({ type: "definition", requestId, error: "The path must be absolute." });
          void findDefinition(message.path, message.text, message.line, message.column).then(
            (found) => send({ type: "definition", requestId, found: found ?? undefined }),
            (error) => send({ type: "definition", requestId, error: String(error?.message ?? error) }),
          );
          return;
        }
        case "readImage": {
          const { requestId } = message;
          if (!path.isAbsolute(message.path)) return send({ type: "image", requestId, error: "The path must be absolute." });
          void readImageForPanel(message.path, message.mtime).then((image) => send({ type: "image", requestId, ...image }));
          return;
        }
        case "fetchImage": {
          const { requestId } = message;
          void fetchImageForPanel(message.url).then((image) => send({ type: "image", requestId, ...image }));
          return;
        }
        case "findPaths": {
          const { requestId, tabId } = message;
          void workspaces
            .tabCwd(tabId, { now: message.now })
            .then((cwd) => findPaths(message.paths.slice(0, 100), cwd, { search: message.search }))
            .then((found) => send({ type: "paths", requestId, found }));
          return;
        }
        case "showFolder":
          if (path.isAbsolute(message.path)) void showFolder(message.path, { reveal: message.reveal });
          return;
        case "transcribe": {
          const { requestId } = message;
          const audio = Buffer.from(message.audio, "base64");
          void transcribe(path.dirname(socketPath), audio, message.mime, { id: message.id, keep: message.keep }).then((result) => send({ type: "transcribed", requestId, ...result }));
          return;
        }
        case "sendFile": {
          const { requestId } = message;
          try {
            send({ type: "fileSent", requestId, path: saveSentFile(message.name, Buffer.from(message.data, "base64")) });
          } catch (error: any) {
            send({ type: "fileSent", requestId, error: String(error?.message ?? error) });
          }
          return;
        }
        case "closePage":
          return workspaces.closePage(message.tabId);
        case "pageNavigated":
          return workspaces.pageNavigated(message.tabId, message.url);
        case "input": {
          const pane = workspaces.getPane(message.tabId);
          const viewer = viewers.get(message.tabId);
          if (message.reply && viewer) return pane?.reply(message.data, viewer);
          return pane?.write(message.data, viewer);
        }
        case "clear":
          return workspaces.getPane(message.tabId)?.clear();
        case "resize":
          return workspaces.getPane(message.tabId)?.resize(message.cols, message.rows, viewers.get(message.tabId));
        case "permissions":
          void checkApp();
          return void sendPermissions();
        case "requestPermission":
          return void requestPermission(message.id, sendPermissions);
      }
    });

    socket.on("close", () => {
      for (const stop of searches.values()) stop();
      sockets.delete(socket);
      clients.delete(socket);
      devices.delete(socket);
      answered.delete(socket);
      for (const [tabId, viewer] of viewers) workspaces.getPane(tabId)?.detach(viewer);
      for (const unwatch of chats.values()) unwatch();
      for (const watch of files.values()) watch.stop();
      if (stopWhenIdle && sockets.size === 0) onStop?.(false);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  fs.chmodSync(socketPath, 0o600);

  return {
    workspaces,
    restored,
    close: async () => {
      // Saved before the panes go: each one exiting removes its tab, and
      // that layout, emptied, is not the one to come back to.
      clearInterval(cwdPoll);
      clearInterval(foregroundPoll);
      push.close();
      stopLanguageServers();
      clearInterval(devicePing);
      fs.unwatchFile(keysPath(home), checkDictation);
      await persistence?.final();
      await workspaces.killAll();
      for (const socket of sockets) socket.terminate();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Keeps `state.json` current: shortly after any change, and every so often
 * for what changes no event announces (a shell cd'ing somewhere).
 */
function persist(workspaces: Workspaces, statePath: string) {
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let writing = Promise.resolve();

  const write = (state: SavedState) => {
    const temporary = `${statePath}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(state, null, 2));
    fs.renameSync(temporary, statePath);
  };

  const schedule = () => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      writing = writing.then(async () => {
        const state = await workspaces.save();
        if (!stopped) write(state);
      });
    }, 1000);
  };

  workspaces.on("change", schedule);
  workspaces.on("draft", schedule);
  const interval = setInterval(schedule, 30_000);
  interval.unref();

  return {
    /** One last save, after which nothing more is written. */
    final: async () => {
      if (timer) clearTimeout(timer);
      clearInterval(interval);
      await writing;
      const state = await workspaces.save();
      stopped = true;
      write(state);
    },
  };
}

/**
 * Unpacks a file or folder dropped on a window on another Mac (a tar of it,
 * streamed through the gateway) into `folder`, under its own name, or
 * Finder's "name 2" when that's taken: never over anything. Returns where.
 */
async function receiveDrop(body: NodeJS.ReadableStream, folder: string): Promise<string> {
  // Beside where it ends up, so moving it there is a rename.
  const staging = fs.mkdtempSync(path.join(folder, ".miks-drop-"));
  try {
    const tar = spawn("tar", ["-xf", "-", "-C", staging], { stdio: ["pipe", "ignore", "pipe"] });
    let errors = "";
    tar.stderr.on("data", (chunk) => (errors += chunk));
    body.pipe(tar.stdin);
    const code = await new Promise<number | null>((resolve) => tar.on("close", resolve));
    if (code !== 0) throw new Error(errors.trim() || `tar exited with ${code}.`);

    const [name, ...extra] = fs.readdirSync(staging);
    if (!name || extra.length > 0) throw new Error("Expected one file or folder.");
    const saved = freeName(folder, name);
    fs.renameSync(path.join(staging, name), saved);
    return saved;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** A device's file, as a drop from a remote window is: in a folder of its own in the tmpdir, under its own name. */
function saveSentFile(name: string, data: Buffer): string {
  const base = path.basename(name);
  if (!base || base === "." || base === "..") throw new Error("The file has no name.");
  const saved = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "miks-drop-")), base);
  fs.writeFileSync(saved, data);
  return saved;
}

/** `name` in `folder`, or "name 2", "name 3"… (before any extension) if taken. */
function freeName(folder: string, name: string): string {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 1; ; i++) {
    const candidate = path.join(folder, i === 1 ? name : `${stem} ${i}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
}

function readSavedState(statePath: string): SavedState | null {
  try {
    const saved = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return saved?.version === 1 && Array.isArray(saved.workspaces) ? saved : null;
  } catch {
    return null;
  }
}

/**
 * A socket file left behind by a daemon that died is removed; one that
 * something is still listening on means a daemon is already running.
 */
async function removeStaleSocket(socketPath: string) {
  if (!fs.existsSync(socketPath)) return;

  const alive = await new Promise<boolean>((resolve) => {
    const probe = net.connect(socketPath);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });

  if (alive) throw new Error(`A Miks daemon is already running at ${socketPath}.`);
  fs.unlinkSync(socketPath);
}

function json(res: http.ServerResponse, status: number, body: any) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readText(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

async function readJson(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);

  try {
    return JSON.parse(Buffer.concat(chunks).toString() || "null");
  } catch {
    return null;
  }
}
