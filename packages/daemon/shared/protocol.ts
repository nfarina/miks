// The wire contract between the daemon and its clients. Clients talk to the
// daemon over a WebSocket on its Unix socket, one JSON message per frame.
// This file is the only edge between the daemon and the UI.

import type { MachineSettings } from "./settings.ts";

/**
 * Bumped when a message changes shape or appears, so a UI talking to another
 * Mac's daemon can tell it's a different Miks. Before 2 there was none.
 */
export const PROTOCOL_VERSION = 27;

/**
 * What a coding agent in a pane is up to, as reported by its hooks.
 *
 * - `working`: busy on a prompt.
 * - `waiting`: blocked on you (a permission prompt, a question).
 * - `done`: finished a turn you haven't looked at yet.
 * - `idle`: running, nothing new.
 */
export type AgentStatus = "working" | "waiting" | "done" | "idle";

/** The agents Miks follows. Older windows only ever saw `claude`, and don't look at it. */
export type AgentKind = "claude" | "codex" | "antigravity" | "grok";

export const AGENT_NAMES: Record<AgentKind, string> = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity", grok: "Grok" };

export type AgentState = {
  kind: AgentKind;
  status: AgentStatus;
  /** The agent's own words for why it's waiting, when it gave any. */
  message?: string;
  /** Epoch milliseconds of the last status change. */
  since: number;
  /** How many lines the turn that just ended replied with. Since protocol 5. */
  replyLines?: number;
  /** The start of that reply, as written (markdown), for a notification. */
  reply?: string;
  /** A session a restore brought back, rather than one you started. Since protocol 14. */
  restored?: boolean;
};

/**
 * One thing in a tab's agent conversation, as the chat panel shows it,
 * read from the session's transcript. Since protocol 5.
 *
 * - `prompt`: what you sent.
 * - `reply`: the agent's text, as markdown.
 * - `tool`: a tool call: its name, a line saying what it did, and, when
 *   there's more to it, the details (a command, an edit).
 */
export type ChatEntry =
  | { id: string; kind: "prompt"; text: string; time: number }
  | { id: string; kind: "reply"; text: string; time: number }
  | {
      id: string;
      kind: "tool";
      name: string;
      summary: string;
      detail?: string;
      time: number;
      /** Questions the agent asked you (Claude Code's AskUserQuestion), with the call's ID. Since protocol 24. */
      ask?: { toolUseId: string; questions: AskQuestion[] };
      /** Your answers to an `ask`: a line of its own, as they come later. Since protocol 24. */
      answered?: AskAnswers & { toolUseId: string };
    };

/** One of the questions in an AskUserQuestion, as Claude Code's tool takes them. */
export type AskQuestion = {
  question: string;
  /** A short label for it ("Auth method"). */
  header?: string;
  multiSelect?: boolean;
  options: { label: string; description?: string; preview?: string }[];
};

/**
 * Answers, by each question's text: an option's label, your own words, or
 * for `multiSelect`, the labels picked. Notes go with an answer.
 */
export type AskAnswers = { answers: Record<string, string | string[]>; notes?: Record<string, string> };

export type Tab = {
  /** Also the pane's id; a tab holds exactly one pane for now. */
  id: string;
  /**
   * The same tab across daemon restarts, unlike `id` (a new pane each
   * time): for what the UI keeps about a tab, like its chat draft. Since
   * protocol 6.
   */
  key?: string;
  /** The title the program set (OSC 0/2), or the shell's name. */
  title: string;
  /** Where the tab's shell is, checked every couple of seconds. */
  cwd: string | null;
  agent: AgentState | null;
  /** The program in front of the tab's shell, which closing it would stop; missing before protocol 2. */
  running?: string | null;
  /** Whether a restore brings back what's running (`miks keep`, or an agent session). Since protocol 3. */
  kept?: boolean;
  /** A file shown in the tab's panel (`miks open`, `miks edit`): the latest of `files`. Since protocol 8. */
  file?: OpenFile;
  /** Every file open in the tab's panel, in the order they opened. Since protocol 10. */
  files?: OpenFile[];
  /** A page `miks browse` put in the tab's panel. */
  page?: OpenPage;
  /** What its Claude session has running in the background, while anything is. */
  background?: Background;
  /** Its panel, as a window last left it, for every window to show alike. Since protocol 23. */
  panel?: TabPanel;
  /**
   * Its agent is asking you questions (`AskQuestion`) that an `answer` from
   * here can answer, while its terminal asks them too. Since protocol 24.
   */
  asking?: boolean;
};

/**
 * Whether a tab's panel is open, and what it shows: "chat", "files",
 * "search", "page", or `file:<OpenFile id>`.
 */
export type TabPanel = { open: boolean; view?: string };

/** A Claude Code session's background work, as its own footer counts it ("1 shell, 1 monitor"). */
export type Background = { shells: number; monitors: number; agents: number };

/** A file `miks open` or `miks edit` put in a tab's panel. */
export type OpenFile = {
  /** This opening of it: opening it again is another. */
  id: string;
  /** Absolute, on the daemon's Mac. */
  path: string;
  /** Opened for editing (`miks edit`), not just to read. */
  edit: boolean;
  /** Something's waiting for it to close (`miks edit --wait`, as $EDITOR). */
  wait: boolean;
  /** Goes up each time it's opened again while open, which brings it to the front. Since protocol 10. */
  opened?: number;
  /** Only passing through (a click in Files or Search): the next one takes its place, until it's kept. Since protocol 20. */
  preview?: boolean;
  /** Where it was last opened at (a search result), to show and select: 1-based, with the match's offset in the line and length. Since protocol 20. */
  at?: FileSpot;
};

export type FileSpot = { line: number; column: number; length: number };

/** Where a symbol is defined: `line` from 1, as in `FileSpot`. */
export type Definition = FileSpot & { path: string };

/** Files a language server answers for. */
export const hasDefinitions = (path: string) => /\.[cm]?[jt]sx?$/i.test(path);

/** What's in a folder, for the panel's Files. */
export type FolderEntry = { name: string; folder: boolean; ignored?: boolean };

/** A Find in files. Lists of globs are comma-separated. */
export type SearchOptions = {
  query: string;
  /** Absolute, or from `~`. */
  roots: string[];
  regex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  /** Ignored and hidden files too. */
  everything: boolean;
  include: string;
  exclude: string;
};

/** A file's matches: `ranges` are the hits in `text`, which is the line cut to size. */
export type SearchFile = {
  path: string;
  matches: { line: number; column: number; length: number; text: string; ranges: [number, number][] }[];
};

/** Why a file's contents aren't there to show. */
/**
 * A web page `miks browse` put in a tab's panel, loaded through the daemon
 * (its Mac's `localhost`, DNS and network), wherever the window is.
 */
export type OpenPage = {
  /** This opening of it: browsing again, even to the same URL, is another. */
  id: string;
  url: string;
  /** Opened in a tab of its own (a link to localhost, in the iOS app), so its panel fills the tab. */
  fill?: boolean;
};

export type FileProblem = "binary" | "large" | "unreadable";

export type Workspace = {
  id: string;
  /** A name you gave it, or null to go by its active tab's title. */
  title: string | null;
  cwd: string;
  tabs: Tab[];
  activeTabId: string | null;
};

/** A tab's program, for what stopping or restarting the daemon would end (`/api/running`). */
export type RunningProgram = { program: string; cwd: string | null; kept?: boolean; active?: boolean; background?: Background };

export type DaemonState = {
  /** The daemon's PROTOCOL_VERSION; missing before 2. */
  protocol?: number;
  /** The daemon's home directory, for showing paths with `~`. */
  home: string;
  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  /** Its gateway for your other devices on Tailscale, while it's turned on. */
  gateway?: GatewayState;
  /** Its Mac's settings for every window on it (`machine.json`). Since protocol 11. */
  machine?: MachineSettings;
  /** How "Stay awake, self-locked" is going, while it's chosen. Since protocol 17. */
  keeper?: KeeperState;
  /** Whether its Mac can dictate (`transcribe`), and if not, why. Since protocol 26. */
  dictation?: { error?: string };
  /**
   * Its app was updated and the one it runs from deleted, so macOS can't tell
   * who it is and denies its terminals everything until it restarts
   * (Permissions.ts). Since protocol 27.
   */
  appGone?: boolean;
};

/** What the keeper (daemon/keeper) says: whether it can hold the keyboard, whether the Mac's plugged in, and whether the screen's dark. */
export type KeeperState = { accessibility: boolean; plugged: boolean; shielded: boolean };

/** Where your other devices open Miks (a browser, on Tailscale), or why they can't. */
export type GatewayState = { url: string } | { error: string };

/**
 * Something macOS lets programs in the daemon's terminals do, once asked
 * (`ask`: a dialog, the first time one tries) or once switched on in System
 * Settings (`settings`). Since protocol 7.
 */
export type Permission = {
  id: string;
  name: string;
  detail: string;
  kind: "ask" | "settings";
  /** For `settings`, `denied` and `notAsked` both mean it's off. */
  status: PermissionStatus;
  /** Being asked for right now (a dialog up, waiting on you). */
  asking: boolean;
};

export type PermissionStatus = "granted" | "denied" | "notAsked" | "unknown";

//
// Client → daemon.
//

/** A device the iOS app registered for pushes (server/Push.ts). */
export type PushDevice = {
  /** The relay's id for it (push/worker.js): its token, sealed. */
  id: string;
  /** The same device across registrations, each install's own. */
  deviceId: string;
  /** What it is ("iPhone"), for the log. */
  name: string;
  /** How that device reaches this Mac, so tapping a push opens it there. */
  host: string;
};

/**
 * Which Miks something is: its version, short commit ("+changes" with work
 * not committed yet), and when it was built (null: run from source).
 */
export type Build = { version: string; commit: string | null; built: string | null };

/** Which Miks a connection is, for `miks version`. Since protocol 15. */
export type ClientInfo = {
  /** Miks.app (or the dev build), a page the gateway served, or the iOS app. */
  kind: "mac" | "browser" | "ios";
  /** The Mac or device it's on. */
  machine: string;
  /** Its UI (packages/ui/vite.config.ts); `dev` from Vite's dev server, where it's the commit it started on. */
  ui: Build & { dev?: boolean };
  /** The iOS app's own version and build number. */
  app?: { version: string; build: string };
  /** The iOS app watching a Mac it isn't showing, for what its agents are doing. */
  watching?: boolean;
};

/** What `miks version` says, for its dialog too (`version`). Since protocol 16. */
export type VersionInfo = {
  /** The daemon's Mac. */
  machine: string;
  /** What the daemon runs. */
  running: Build;
  protocol: number;
  pid: number;
  started: string;
  /** What's installed there now, which it runs once restarted, and where: Miks.app's path, or the repo's. */
  installed: Build & { at: string };
  /** Every connection, and whether it's the one asking (or typing `miks version`). */
  windows: { client: ClientInfo | null; you: boolean }[];
};

export type ClientMessage =
  /** Asks for the full state; the daemon answers with `state`. */
  | { type: "hello"; client?: ClientInfo }
  | { type: "createWorkspace"; cwd?: string; title?: string }
  | { type: "closeWorkspace"; workspaceId: string }
  /** An empty title goes back to following the active tab. */
  | { type: "renameWorkspace"; workspaceId: string; title: string }
  /** After the active tab; with `url`, showing that page, filling it (a link to localhost, in the iOS app). */
  | { type: "createTab"; workspaceId: string; url?: string }
  /** Closes the tab's page (`miks browse`). */
  | { type: "closePage"; tabId: string }
  /** Where the tab's page has gone, to restore it there. */
  | { type: "pageNavigated"; tabId: string; url: string }
  /** Moves a workspace to a position in the sidebar (counted without it). */
  | { type: "moveWorkspace"; workspaceId: string; index: number }
  /** Moves a tab to a position in its workspace's tab bar (counted without it). */
  | { type: "moveTab"; tabId: string; index: number }
  /** The UI's light or dark appearance, for programs that follow it. */
  | { type: "appearance"; dark: boolean }
  | { type: "closeTab"; tabId: string }
  /** Brings back what was closed last: a tab, workspace, file or page (⌘⇧T). Since protocol 19. */
  | { type: "reopen" }
  /** Selecting a tab also marks its agent's `done` as seen. */
  | { type: "select"; workspaceId: string; tabId?: string }
  /**
   * The tab is on screen in a focused window, so its `done` has been seen,
   * and its push (waiting too) is no longer news.
   */
  | { type: "seen"; tabId: string }
  /**
   * From the iOS app, to every Mac it has: where to push to (none, without
   * permission), and whether it's showing this Mac right now (never pushed
   * to then). Since protocol 13.
   */
  | { type: "device"; deviceId: string; device: PushDevice | null; visible: boolean }
  /**
   * Starts streaming a pane: one `snapshot`, then `output` from exactly where
   * it left off. With a size, the pane is resized first; without one (a tab
   * that isn't on screen), it keeps its size and the snapshot reports it.
   */
  | { type: "attach"; tabId: string; cols?: number; rows?: number }
  | { type: "detach"; tabId: string }
  /**
   * Starts sending the tab's agent conversation: one `chat` with all of
   * it, then a `chat` with each new entry. Since protocol 5.
   */
  | { type: "watchChat"; tabId: string }
  | { type: "unwatchChat"; tabId: string }
  /**
   * From the Mac's own Miks: true when it quit while a window on another Mac
   * still had the daemon, which then stops once the last window goes; false
   * when it's back, taking the daemon over again. Since protocol 3.
   */
  | { type: "stopWhenIdle"; value: boolean }
  /** The UI cleared its terminal (⌘K); the daemon's copy follows. */
  | { type: "clear"; tabId: string }
  /**
   * `reply` when it's the terminal answering a query (cursor position,
   * colors), which the daemon passes on from only one window. Older windows
   * send replies as typing.
   */
  | { type: "input"; tabId: string; data: string; reply?: boolean }
  | { type: "resize"; tabId: string; cols: number; rows: number }
  /** Asks how the permissions stand; the daemon answers with `permissions`. Since protocol 7. */
  | { type: "permissions" }
  /**
   * Asks macOS for one, in a dialog on the daemon's Mac, or opens its pane in
   * System Settings there; `permissions` follows as it changes. Since protocol 7.
   */
  | { type: "requestPermission"; id: string }
  /**
   * Starts sending one of the tab's open files (`fileId`, or else `Tab.file`):
   * a `file` now, and another whenever it changes on disk. Since protocol 8;
   * `fileId` since 10.
   */
  | { type: "watchFile"; tabId: string; fileId?: string }
  | { type: "unwatchFile"; tabId: string; fileId?: string }
  /**
   * Writes one of the tab's open files; answered by `fileSaved`. Refused if it
   * changed on disk since `mtime` (what the editor last read or saved; null
   * for a new file), unless `force`.
   */
  | { type: "saveFile"; tabId: string; fileId?: string; content: string; mtime: number | null; force?: boolean }
  /** Closes one of the tab's files, letting a `miks edit --wait` on it go. */
  | { type: "closeFile"; tabId: string; fileId?: string }
  /**
   * Whether this window has changes to one of its files it hasn't saved
   * (sent as that changes, while it watches the file): the daemon closes
   * files with none to make room for more. Since protocol 10.
   */
  | { type: "fileUnsaved"; tabId: string; fileId: string; unsaved: boolean }
  /**
   * Shows another file in the tab's panel, read-only, as `miks open` does: a
   * link in a markdown file. `path` is absolute, on the daemon's Mac. Since
   * protocol 10.
   */
  | { type: "openFile"; tabId: string; path: string; preview?: boolean; at?: FileSpot }
  /** Keeps a passing file open: it isn't replaced by the next. Since protocol 20. */
  | { type: "keepFile"; tabId: string; fileId: string }
  /** What's in a folder (absolute): answered by `folder`. Since protocol 20. */
  | { type: "readFolder"; requestId: string; path: string }
  /** Searches files: answered by `searchResults`, a few at a time. Since protocol 20. */
  | { type: "search"; requestId: string; options: SearchOptions }
  | { type: "cancelSearch"; requestId: string }
  /**
   * Every file in the repo around a folder (or that folder), for ⌘P, or with
   * `roots` (absolute, or from `~`; since protocol 21), in those instead:
   * answered by `fileList`. Since protocol 20.
   */
  | { type: "listFiles"; requestId: string; path: string; roots?: string[] }
  /**
   * Where the symbol at `line` and `column` of a file is defined, `text` being
   * the file as its editor has it, answered by `definition`. Since protocol 22.
   */
  | { type: "findDefinition"; requestId: string; path: string; text: string; line: number; column: number }
  /**
   * Reads an image a markdown file in a panel shows (`path` absolute, on the
   * daemon's Mac, and an image by its extension); answered by `image` with
   * the same `requestId`. With `mtime`, the one the window has: if the file's
   * is the same, `unchanged` comes back rather than the image again. Since
   * protocol 10.
   */
  | { type: "readImage"; requestId: string; path: string; mtime?: number }
  /**
   * Fetches an image from the web (http or https) for a markdown file in a
   * panel, from the daemon's Mac, once you've said to show them; answered
   * by `image` with the same `requestId`. Since protocol 10.
   */
  | { type: "fetchImage"; requestId: string; url: string }
  /**
   * Which of these, as written in the tab's terminal, are there on the
   * daemon's Mac: relative to the tab's folder, `~` its home, and any
   * `:line:column` left off. Answered by `paths`. The folder is the one
   * last polled (up to 2s old), or with `now`, where the shell is this
   * moment (an `lsof`: for a click, not every hover). Since protocol 10.
   * With `search`, one that isn't there is looked for in the repo by how
   * its path ends (`codeMenu.tsx`, `ui/codeMenu.tsx`), for a click on code
   * in a chat; an older daemon ignores it.
   */
  | { type: "findPaths"; requestId: string; tabId: string; paths: string[]; now?: boolean; search?: boolean }
  /**
   * Shows a folder (absolute) in Finder, on the daemon's Mac. Since protocol
   * 10. With `reveal`, a file or folder selected in its own folder's window
   * instead (since protocol 18; before, nothing for a file).
   */
  | { type: "showFolder"; path: string; reveal?: boolean }
  /**
   * Speech to text for the chat panel's microphone, base64 audio of `mime`,
   * by Groq from the daemon's Mac, which keeps the key. Answered by
   * `transcribed`. Since protocol 11. With an `id` (since protocol 26), the
   * daemon saves the audio as `dictations/<id>.<extension>` in its home
   * first and keeps it unless it becomes words, saying where (`saved`); with
   * `keep` too, it only saves it.
   */
  | { type: "transcribe"; requestId: string; audio: string; mime: string; id?: string; keep?: boolean }
  /**
   * A file from a device without the Mac's files (the iOS app's attachments),
   * base64, into a folder of its own in the daemon's tmpdir under its own
   * name. Answered by `fileSent`. Since protocol 11.
   */
  | { type: "sendFile"; requestId: string; name: string; data: string }
  /** What's running in each tab, as `/api/running` says: answered by `running`. Since protocol 11. */
  | { type: "running"; requestId: string }
  /** What `miks version` says: answered by `version`. Since protocol 16. */
  | { type: "version"; requestId: string }
  /** Restarts the daemon (through launchd), as `/api/restart` does, for a window that has only the socket (the iOS app's). Since protocol 11. */
  | { type: "restart" }
  /** Changes this daemon's Mac's settings, for every window on it. Since protocol 11. */
  | { type: "machineSettings"; changes: Partial<MachineSettings> }
  /** What's written in a tab's chat panel so far, for its other windows (`draft` to them). Since protocol 11. */
  | { type: "draft"; tabId: string; text: string }
  /** A tab's panel opened, closed or showing something else, in some window: it goes to the others in `state`. Since protocol 23. */
  | { type: "panel"; tabId: string; open?: boolean; view?: string }
  /** Answers the questions the tab's agent is `asking`. Since protocol 24. */
  | ({ type: "answer"; tabId: string } & AskAnswers)
  /** Turns down the questions the tab's agent is `asking`, telling it this instead. Since protocol 25. */
  | { type: "skipAsk"; tabId: string; text: string };

//
// Daemon → client.
//

export type DaemonMessage =
  | { type: "state"; state: DaemonState }
  /**
   * It's about to restart (`/api/restart` or `restart`, from any window), so
   * a window on its Mac waits for the new one rather than taking it for a
   * stop. Since protocol 12.
   */
  | { type: "restarting" }
  /** The pane's screen and scrollback as VT sequences, to write into a fresh terminal. */
  | { type: "snapshot"; tabId: string; data: string; cols: number; rows: number }
  | { type: "output"; tabId: string; data: string }
  /**
   * The pane took another window's size (on another Mac or device, the one
   * in use), from this point in its output. Never to the window that sized it.
   */
  | { type: "size"; tabId: string; cols: number; rows: number }
  /**
   * Entries in the tab's conversation. With `reset`, the whole of it (on
   * watching, or when the tab's session changes); otherwise more to append.
   * `session` is the agent session's ID, or null when the tab has none.
   */
  | { type: "chat"; tabId: string; session: string | null; entries: ChatEntry[]; reset: boolean }
  /** `app` is what macOS calls the daemon in its dialogs ("Miks Helper"), if anything. */
  | { type: "permissions"; app: string | null; permissions: Permission[] }
  /**
   * The tab's open file as it is on disk: its text, or why there's none to
   * show. A file not there yet (`miks edit` of a new one) is empty, with no
   * `mtime`.
   */
  | { type: "file"; tabId: string; id: string; content: string | null; mtime: number | null; problem?: FileProblem }
  /** How a `saveFile` went: saved (its new `mtime`), or changed on disk since, or an error. */
  | { type: "fileSaved"; tabId: string; fileId?: string; mtime?: number; changed?: boolean; error?: string }
  /** A `readImage`'s (or `fetchImage`'s) image, base64 with its file's `mtime`, or `unchanged`, or why there's none. */
  | { type: "image"; requestId: string; data?: string; mime?: string; mtime?: number; unchanged?: boolean; error?: string }
  /** A `findPaths`'s answer, in its order: each one's absolute path, or null if it isn't there. */
  /** `missing`: not there yet, but its folder is (only with `search`). */
  | { type: "paths"; requestId: string; found: ({ path: string; folder: boolean; missing?: boolean } | null)[] }
  /** A `readFolder`'s answer. */
  | { type: "folder"; requestId: string; entries?: FolderEntry[]; error?: string }
  /** More of a `search`'s results; `done` on the last. */
  | { type: "searchResults"; requestId: string; files: SearchFile[]; done?: boolean; truncated?: boolean; error?: string }
  /** A `listFiles`'s answer: paths relative to `root`; `recent`, those opened before, latest first (since protocol 22), which `paths` may not have. */
  | { type: "fileList"; requestId: string; root: string; paths: string[]; recent?: string[]; truncated: boolean }
  /** A `findDefinition`'s answer: `found` left out if there's none. */
  | { type: "definition"; requestId: string; found?: Definition; error?: string }
  /** A `running`'s answer. */
  | { type: "running"; requestId: string; running: RunningProgram[] }
  /** A `version`'s answer. */
  | { type: "version"; requestId: string; info: VersionInfo }
  /** A `transcribe`'s words, or why there are none. */
  | { type: "transcribed"; requestId: string; text?: string; error?: string; saved?: string }
  /** Where a `sendFile`'s file is now, or why it isn't. */
  | { type: "fileSent"; requestId: string; path?: string; error?: string }
  /** A tab's draft, as another window has it now (and each one's, after `hello`). */
  | { type: "draft"; tabId: string; text: string };

// A pane whose program exits simply disappears from the next `state`.
