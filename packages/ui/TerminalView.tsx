import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { ITheme, Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useMatchMedia } from "crosswing/hooks/useMatchMedia";
import { ModalContext, type ModalContextValue } from "crosswing/modals/context";
import { displayPath } from "miks/shared/settings";
import { DragEvent, HTMLAttributes, use, useEffect, useRef, useState } from "react";
import { styled } from "styled-components";
import { safeArea } from "crosswing/safearea";
import { daemon, isRemote } from "./daemon";
import { autoFocus, DEVICE_SETTINGS, getSettings, useSettings } from "./settings";
import { trackCommands } from "./commandMarks";
import { charactersAfter, Composer, type Composing } from "./Composer";
import { FindBar, focusFind, onFind } from "./find";
import { handleClipboardWrites } from "./osc52";
import { handlePathLinks } from "./pathLinks";
import { keepDeleteRepeating, withModifiers, withoutFiller } from "./keys";
import { handleWheel } from "./wheel";
import { openLink } from "./links";

/**
 * One pane's terminal. Every tab's terminal stays mounted (stacked, with only
 * the active one visible) so each keeps its size, scrollback, and stream; the
 * daemon owns the real state, so this is a view that can be rebuilt anytime.
 */
export function TerminalView({
  tabId,
  active,
  ...rest
}: HTMLAttributes<HTMLDivElement> & {
  tabId: string;
  active: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<View | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const dark = useMatchMedia("(prefers-color-scheme: dark)");
  const { showToast } = use(ModalContext);
  const { fontSize, optionAsMeta } = useSettings();
  const findRef = useRef<HTMLInputElement>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findResult, setFindResult] = useState({ count: 0, current: -1 });
  const [composing, setComposing] = useState<Composing | null>(null);

  useEffect(() => {
    const terminal = new Terminal({
      fontFamily: `"SF Mono", Menlo, Monaco, monospace`,
      fontSize: getSettings().fontSize,
      lineHeight: 1.15,
      scrollback: 10_000,
      allowProposedApi: true,
      macOptionClickForcesSelection: true,
      macOptionIsMeta: getSettings().optionAsMeta,
      theme: dark ? darkTheme : lightTheme,
    });
    const fit = new FitAddon();
    const commands = trackCommands(terminal, () => rememberComposable(tabId));
    const search = new SearchAddon();
    terminal.loadAddon(search);
    const searched = search.onDidChangeResults(({ resultIndex, resultCount }) => setFindResult({ count: resultCount, current: resultIndex }));
    const view: View = { tabId, terminal, fit, commands, search, elsewhere: false, compose: setComposing, asked: 0 };
    viewRef.current = view;
    views.set(tabId, view);

    terminal.loadAddon(fit);
    // The shell's line, for the composer this window asked for (every
    // window on the tab sees it).
    terminal.parser.registerOscHandler(6973, (data) => {
      const [kind, cursor, encoded] = data.split(";");
      if (kind !== "compose" || Date.now() - view.asked > COMPOSE_WAIT_MS) return true;
      view.asked = 0;
      setComposing({ text: decodeBase64(encoded ?? ""), cursor: Number(cursor) || 0, captured: true });
      return true;
    });
    const settling = settle(containerRef.current!);
    // ⌃V in a window on another Mac: this Mac's clipboard image, for Claude.
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown" || !isRemote() || !isPasteImageKey(event)) return true;
      event.preventDefault();
      void pasteClipboardImage(tabId);
      return false;
    });
    terminal.loadAddon(new Unicode11Addon());
    terminal.unicode.activeVersion = "11";
    terminal.loadAddon(new WebLinksAddon((_event, uri) => openLink(uri, tabId)));
    const pathLinks = handlePathLinks(terminal, tabId);
    terminal.open(containerRef.current!);
    const wheel = handleWheel(terminal, (data) => daemon.send({ type: "input", tabId, data }));
    keepDeleteRepeating(terminal, (data) => daemon.send({ type: "input", tabId, data }));
    handleClipboardWrites(terminal, (text) => window.miks?.copy(text));

    const unstream = daemon.stream(tabId, (event) => {
      // Another window (on another Mac, or device) is in use and sized the
      // pane: draw at its size, from this point in the output, until this
      // one is used again.
      if (event.type === "size") {
        if (event.cols !== terminal.cols || event.rows !== terminal.rows) terminal.resize(event.cols, event.rows);
        view.elsewhere = true;
        return;
      }
      if (event.type === "snapshot") {
        terminal.reset();
        wheel.reset();
        // A tab that isn't on screen takes the pane's size as it is.
        if (event.cols !== terminal.cols || event.rows !== terminal.rows) {
          terminal.resize(event.cols, event.rows);
        }
      }
      // Once it's parsed, where the cursor is: the snapshot carries no marks.
      if (event.type === "snapshot") terminal.write(event.data, () => commands.attached());
      else terminal.write(event.data);
      if (event.type === "output") settling.output();
      if (event.type === "output") for (const watcher of outputWatchers.get(tabId) ?? []) watcher(event.data);
    });

    // Only the tab on screen decides its pane's size, and only once its
    // renderer is in place: the WebGL and DOM renderers measure characters
    // differently, and every size change is a SIGWINCH that makes full-screen
    // programs redraw.
    const attach = () => {
      if (activeRef.current) daemon.send({ type: "attach", tabId, cols: terminal.cols, rows: terminal.rows });
      else daemon.send({ type: "attach", tabId });
    };
    const unconnect = daemon.onConnect(attach);

    // xterm.js fires its (internal) onUserInput just before onData for keys,
    // pastes, clicks and compositions, but not for its answers to queries
    // (and focus reports), which the daemon passes on from one window only.
    // Without it, everything goes as typing.
    let typed = false;
    const userInput = (terminal as any)._core?.coreService?.onUserInput?.(() => (typed = true));
    const input = terminal.onData((data) => {
      if (typed || !userInput) {
        // With the key bar's Ctrl, if it's on (keys.ts).
        const keys = withModifiers(withoutFiller(data));
        if (keys === "\x16" && DEVICE_SETTINGS && hasAgent(tabId)) pasteImageFromDevice();
        else if (keys) daemon.send({ type: "input", tabId, data: keys });
      } else {
        daemon.send({ type: "input", tabId, data, reply: true });
      }
      typed = false;
    });
    const binary = terminal.onBinary((data) => daemon.send({ type: "input", tabId, data }));

    // ⌃V on a device: Claude would read the Mac's clipboard, not this one.
    const pasteImageFromDevice = () => {
      void pasteClipboardImage(tabId).then((pasted) => pasted || showToast({ title: "No image on the clipboard" }));
    };
    // A paste with only an image on a device, as a drop: xterm.js takes text.
    const container = containerRef.current!;
    const onPaste = (event: ClipboardEvent) => {
      const images = clipboardImages(event.clipboardData);
      if (!DEVICE_SETTINGS || images.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      void attachedText(images, tabId, showToast).then((text) => text && terminal.paste(text));
    };
    container.addEventListener("paste", onPaste, { capture: true });

    if (activeRef.current) prepareActive(terminal, fit);
    if (daemon.connected) attach();

    // Adopting the pane's size from a snapshot echoes it back here too, which
    // the daemon ignores since nothing changed.
    // The daemon hears about a new size once it settles. Dragging the sidebar
    // or the window edge refits on every frame, and each size the pane takes
    // is a SIGWINCH that makes Claude Code or vim redraw.
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const sendSize = () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = null;
      daemon.send({ type: "resize", tabId, cols: terminal.cols, rows: terminal.rows });
      settling.sent();
    };
    const resize = terminal.onResize(() => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(sendSize, RESIZE_WAIT_MS);
    });

    // On a device, the terminal itself waits too: refitting (rewrapping the
    // scrollback, a new canvas, the blur over it) on each frame of the
    // sidebar or the on-screen keyboard sliding made them sluggish. A Mac
    // keeps up, and shows the text rewrap as you drag.
    let refitTimer: ReturnType<typeof setTimeout> | null = null;
    const refit = () => {
      refitTimer = null;
      release(container);
      if (!activeRef.current) return;
      const { cols, rows } = terminal;
      fit.fit();
      drawNow(terminal);
      if (terminal.cols === cols && terminal.rows === rows) return;
      settling.start();
      // It's held still already.
      sendSize();
    };

    const observer = new ResizeObserver(() => {
      if (!activeRef.current) return;
      if (DEVICE_SETTINGS) {
        hold(container, terminal, fit);
        if (refitTimer) clearTimeout(refitTimer);
        refitTimer = setTimeout(refit, RESIZE_WAIT_MS);
      } else {
        fit.fit();
        drawNow(terminal);
      }
    });
    observer.observe(container);

    return () => {
      observer.disconnect();
      if (refitTimer) clearTimeout(refitTimer);
      container.removeEventListener("paste", onPaste, { capture: true });
      searched.dispose();
      input.dispose();
      userInput?.dispose();
      binary.dispose();
      resize.dispose();
      pathLinks.dispose();
      if (resizeTimer) clearTimeout(resizeTimer);
      unconnect();
      unstream();
      daemon.send({ type: "detach", tabId });
      dropWebgl(terminal);
      terminal.dispose();
      viewRef.current = null;
      if (views.get(tabId) === view) views.delete(tabId);
    };
    // The theme is applied below, without rebuilding the terminal.
  }, [tabId]);

  useEffect(() => {
    if (viewRef.current) viewRef.current.terminal.options.theme = dark ? darkTheme : lightTheme;
  }, [dark]);

  useEffect(() => {
    if (viewRef.current) viewRef.current.terminal.options.macOptionIsMeta = optionAsMeta;
  }, [optionAsMeta]);

  // A new font size changes how many cells fit, so the visible terminal
  // refits (resizing its pane); hidden ones refit when they come on screen.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || view.terminal.options.fontSize === fontSize) return;

    view.terminal.options.fontSize = fontSize;
    if (activeRef.current) view.fit.fit();
  }, [fontSize]);

  // Coming on screen: switch to WebGL and fit to the area, which resizes the
  // pane only if the area actually changed while the tab was hidden.
  useEffect(() => {
    const view = viewRef.current;
    if (!active || !view) return;

    prepareActive(view.terminal, view.fit);
    if (autoFocus()) view.terminal.focus();
    activeView = view;

    // The last screen used decides the pane's size: coming back to this
    // window (focusing it, or a phone's page showing again), or the first key,
    // click or tap in it after another took the pane, takes it back at this
    // window's size, refitted from the one it was drawing at.
    const takeOver = () => {
      view.elsewhere = false;
      view.fit.fit();
      daemon.send({ type: "resize", tabId: view.tabId, cols: view.terminal.cols, rows: view.terminal.rows });
    };
    const takeBack = () => {
      if (view.elsewhere) takeOver();
    };
    const shown = () => {
      if (document.visibilityState === "visible") takeOver();
    };
    window.addEventListener("focus", takeOver);
    document.addEventListener("visibilitychange", shown);
    // Capturing, so the pane has this size before the key that follows.
    window.addEventListener("keydown", takeBack, { capture: true });
    window.addEventListener("pointerdown", takeBack, { capture: true });

    return () => {
      window.removeEventListener("focus", takeOver);
      document.removeEventListener("visibilitychange", shown);
      window.removeEventListener("keydown", takeBack, { capture: true });
      window.removeEventListener("pointerdown", takeBack, { capture: true });
      if (activeView === view) activeView = null;
    };
  }, [active]);

  // ⌘F (find.tsx): through the scrollback, or what's on screen in a
  // full-screen program, which is all there is of what it's shown.
  useEffect(() =>
    onFind([containerRef.current], () => {
      setFindOpen(true);
      focusFind(findRef.current);
    }),
  );

  function find(query: string, direction: 1 | -1, incremental = false) {
    const search = viewRef.current?.search;
    if (!query) return search?.clearDecorations();
    const options = { incremental, decorations: dark ? findDecorationsDark : findDecorationsLight };
    if (direction > 0) search?.findNext(query, options);
    else search?.findPrevious(query, options);
  }

  function closeFind() {
    setFindOpen(false);
    viewRef.current?.search.clearDecorations();
    viewRef.current?.terminal.clearSelection();
    viewRef.current?.terminal.focus();
  }

  async function onDrop(event: DragEvent<HTMLDivElement>) {
    const text = await droppedText(event, tabId, showToast);
    if (!text) return;

    viewRef.current?.terminal.paste(text);
    viewRef.current?.terminal.focus();
  }

  function closeComposer(text: string, run: boolean, cursor?: number) {
    const view = viewRef.current;
    setComposing(null);
    if (!view) return;
    view.terminal.focus();
    if (run) return text ? sendToTerminal(tabId, text) : daemon.send({ type: "input", tabId, data: "\r" });
    if (!text) return;
    view.terminal.paste(text);
    // Back to where the cursor was in it.
    const back = charactersAfter(text, cursor ?? Array.from(text).length);
    const left = `\x1b${view.terminal.modes.applicationCursorKeysMode ? "O" : "["}D`;
    if (back > 0) daemon.send({ type: "input", tabId, data: left.repeat(back) });
  }

  return (
    <StyledTerminalView ref={containerRef} data-active={active} data-find="terminal" onDragOver={onDragOver} onDrop={onDrop} {...rest}>
      {composing && viewRef.current && (
        <Composer
          terminal={viewRef.current.terminal}
          composing={composing}
          colors={{ background: TERMINAL_BACKGROUND[dark ? "dark" : "light"], foreground: (dark ? darkTheme : lightTheme).foreground! }}
          onRun={(text) => closeComposer(text, true)}
          onPutBack={(text, cursor) => closeComposer(text, false, cursor)}
        />
      )}
      {findOpen && (
        <FindBar
          inputRef={findRef}
          query={findQuery}
          status={!findQuery ? "" : findResult.count ? `${findResult.current + 1} of ${findResult.count}` : "No results"}
          onQuery={(query) => {
            setFindQuery(query);
            find(query, 1, true);
          }}
          onStep={(direction) => find(findQuery, direction)}
          onClose={closeFind}
        />
      )}
    </StyledTerminalView>
  );
}

export function onDragOver(event: DragEvent) {
  event.preventDefault();
  // Finder's "+": what it does with ⌥ held, and never a move.
  event.dataTransfer.dropEffect = "copy";
}

/**
 * What dropping files on a tab types: their paths, escaped the way
 * Terminal.app does it, which is also how Claude Code recognizes a dropped
 * image. On a window on another Mac they're copied to a temporary folder
 * there first. With ⌥ held they're copied into the tab's folder instead (on
 * either Mac), with a toast, and nothing is typed.
 */
export async function droppedText(
  event: DragEvent,
  tabId: string,
  showToast: ModalContextValue["showToast"],
): Promise<string | null> {
  event.preventDefault();
  const altKey = event.altKey;
  const files = Array.from(event.dataTransfer.files);
  const dropped = files.map((file) => window.miks?.pathForFile(file)).filter(Boolean) as string[];
  // A device without the Mac's files (the iOS app): sent over.
  if (dropped.length === 0 && files.length > 0) return attachedText(files, tabId, showToast);
  if (dropped.length === 0 || !window.miks) return null;

  if (altKey) {
    const saved = await window.miks.sendFiles(tabId, dropped, "cwd");
    if (saved.length === 0) {
      showToast({ title: "Couldn't copy into this folder", destructive: true });
      return null;
    }
    const folder = saved[0].slice(0, saved[0].lastIndexOf("/"));
    const { hidePathPrefix } = getSettings();
    showToast({
      title: saved.length === 1 ? `Copied ${saved[0].slice(folder.length + 1)}` : `Copied ${saved.length} items`,
      message: `Into ${displayPath(folder, hidePathPrefix, daemon.getSnapshot().state?.home ?? null)}`,
    });
    return null;
  }

  const paths = isRemote() ? await window.miks.sendFiles(tabId, dropped, "tmp") : dropped;
  return paths.length > 0 ? paths.map(shellEscape).join(" ") + " " : null;
}

/**
 * Files to type, as paths on the tab's Mac, as a drop's are (Claude Code
 * attaches an image by its path): their own on this Mac, copies on a
 * remote, and from a device without the Mac's files (the iOS app's
 * attachments), copies the daemon makes in its tmpdir.
 */
export async function attachedText(files: File[], tabId: string, showToast: ModalContextValue["showToast"]): Promise<string | null> {
  const local = files.map((file) => window.miks?.pathForFile(file)).filter(Boolean) as string[];
  let paths: string[];
  if (local.length === files.length && window.miks) {
    paths = isRemote() ? await window.miks.sendFiles(tabId, local, "tmp") : local;
  } else {
    const sent = await Promise.all(files.map((file) => daemon.sendFile(file)));
    const failed = sent.find((result) => result.error);
    if (failed) showToast({ title: "Couldn't attach a file", message: failed.error, destructive: true });
    paths = sent.flatMap((result) => (result.path ? [result.path] : []));
  }
  return paths.length > 0 ? paths.map(shellEscape).join(" ") + " " : null;
}

/** The images in a paste, unless it has text, which is then what's pasted. */
export function clipboardImages(clipboard: DataTransfer | null): File[] {
  if (!clipboard || clipboard.getData("text/plain")) return [];
  return [...clipboard.files].filter((file) => file.type.startsWith("image/"));
}

/**
 * The image on this device's clipboard, if any, for a window with no Mac's
 * clipboard to go to (`pasteClipboardImage` is the Mac's). Call it from the
 * tap or key itself: iOS asks with its own Paste button, which needs one. Not
 * in a page that isn't a secure context, which has no clipboard API.
 */
export async function clipboardImageFile(): Promise<File | null> {
  try {
    for (const item of await navigator.clipboard.read()) {
      const type = item.types.find((other) => other.startsWith("image/"));
      if (type) return new File([await item.getType(type)], `pasted-image.${type.slice("image/".length).replace("jpeg", "jpg")}`, { type });
    }
  } catch {}
  return null;
}

const hasAgent = (tabId: string) =>
  !!daemon.getSnapshot().state?.workspaces.some((workspace) => workspace.tabs.some((tab) => tab.id === tabId && tab.agent));

function shellEscape(path: string): string {
  // Only ASCII characters the shell treats specially; "é" stays as it is.
  return path.replace(/[\s!"#$&'()*;<>?[\\\]^`{|}~]/g, "\\$&");
}

type View = {
  tabId: string;
  terminal: Terminal;
  fit: FitAddon;
  commands: ReturnType<typeof trackCommands>;
  search: SearchAddon;
  /** Drawn at another screen's size, for the one in use, until this one is used again. */
  elsewhere: boolean;
  /** Opens the composer. */
  compose: (composing: Composing) => void;
  /** When this window asked the shell for its line, for the composer. */
  asked: number;
};

let activeView: View | null = null;
const views = new Map<string, View>();

/**
 * Blurs the terminal while a new size settles, on a device (the on-screen
 * keyboard coming or going, turning it): what's on screen until the
 * program redraws at the new size is its old screen cut to fit, so it shows
 * once the redraw has come and gone quiet, or after a while if none comes
 * (a shell at its prompt may draw nothing).
 */
function settle(element: HTMLElement) {
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let limit: ReturnType<typeof setTimeout> | undefined;
  let sent = false;
  const done = () => {
    clearTimeout(quiet);
    clearTimeout(limit);
    limit = undefined;
    delete element.dataset.settling;
  };
  return {
    start() {
      element.dataset.settling = "true";
      sent = false;
      clearTimeout(quiet);
      clearTimeout(limit);
      limit = setTimeout(done, SETTLE_LIMIT_MS);
    },
    /** The new size has gone to the pane, so what comes next is the redraw. */
    sent() {
      sent = true;
    },
    output() {
      if (!limit || !sent) return;
      clearTimeout(quiet);
      quiet = setTimeout(done, SETTLE_QUIET_MS);
    },
  };
}

/** Long enough for Claude Code's redraw to arrive from another Mac. */
const SETTLE_LIMIT_MS = 700;
/** Output that stops this long after the resize is the redraw done. */
const SETTLE_QUIET_MS = 80;

/** How long a size holds before it counts as the new one. */
const RESIZE_WAIT_MS = 100;

/**
 * Keeps the terminal as it's drawn while its area changes size, cut off at
 * the area's edges, and moved up as the area gets shorter by as much as
 * refitting will move it: so the cursor's line stays above the on-screen
 * keyboard as it comes up.
 */
function hold(container: HTMLElement, terminal: Terminal, fit: FitAddon) {
  const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
  const rows = fit.proposeDimensions()?.rows;
  if (!screen || !rows) return;
  const hidden = Math.max(0, terminal.buffer.active.cursorY + 1 - rows);
  container.dataset.holding = "true";
  terminal.element!.style.transform = hidden ? `translateY(${(-hidden * screen.offsetHeight) / terminal.rows}px)` : "";
}

/** Ends hold(), as the terminal takes the new size. */
function release(container: HTMLElement) {
  delete container.dataset.holding;
  const element = container.querySelector<HTMLElement>(".xterm");
  if (element) element.style.transform = "";
}

/**
 * Draws what's waiting to be drawn now, not on the next frame. A refit
 * resizes the canvas at once and draws on the next animation frame, but a
 * ResizeObserver runs after this frame's, so the frame between showed the
 * old picture squeezed or stretched to the new size: the on-screen
 * keyboard coming and going flashed the text squashed. xterm.js has no
 * public way, so this is its RenderDebouncer's own, and does nothing if
 * that changes.
 */
function drawNow(terminal: Terminal) {
  const debouncer = (terminal as any)._core?._renderService?._renderDebouncer;
  if (!debouncer?._animationFrame || typeof debouncer._innerRefresh !== "function") return;
  cancelAnimationFrame(debouncer._animationFrame);
  debouncer._innerRefresh();
}

export type Key = "escape" | "interrupt" | "tab" | "backtab" | "up" | "down" | "left" | "right" | "|" | "~" | "/" | "-";

/** A key from the key bar (KeyBar.tsx), into the terminal on screen: arrows as its program wants them. */
export function typeKey(key: Key) {
  const view = activeView;
  if (!view) return;
  const arrow = { up: "A", down: "B", right: "C", left: "D" }[key as string];
  const data = arrow
    ? `\x1b${view.terminal.modes.applicationCursorKeysMode ? "O" : "["}${arrow}`
    : key === "escape"
      ? "\x1b"
      : key === "interrupt"
        ? "\x03"
        : key === "tab"
          ? "\t"
          : key === "backtab"
            ? "\x1b[Z"
            : key;
  daemon.send({ type: "input", tabId: view.tabId, data });
}

/**
 * Types a message into the tab and presses Return, as the chat panel sends
 * one: pasted, so its newlines stay in the message, and Return a moment
 * later as a keystroke of its own, or Claude Code takes it as part of the
 * paste.
 */
export function sendToTerminal(tabId: string, text: string) {
  const view = views.get(tabId);
  if (!view) return;

  view.terminal.paste(text);
  setTimeout(() => daemon.send({ type: "input", tabId, data: "\r" }), 100);
}

/** What's waiting to see some text come out of each tab's program. */
const outputWatchers = new Map<string, Set<(data: string) => void>>();

/** The highest `[Image #N]` on the tab's screen: Claude Code's pasted images. */
function lastImageNumber(terminal: Terminal): number {
  const buffer = terminal.buffer.active;
  let highest = 0;
  for (let i = 0; i < buffer.length; i++) {
    for (const match of buffer.getLine(i)?.translateToString(true).matchAll(/\[Image #(\d+)\]/g) ?? []) {
      highest = Math.max(highest, Number(match[1]));
    }
  }
  return highest;
}

/** Resolves true once the tab's program prints a new `[Image #N]`, false if it doesn't in time. */
function waitForNewImage(tabId: string, after: number, timeout: number): Promise<boolean> {
  return new Promise((resolve) => {
    let seen = "";
    const watchers = outputWatchers.get(tabId) ?? new Set();
    outputWatchers.set(tabId, watchers);
    const finish = (found: boolean) => {
      clearTimeout(timer);
      watchers.delete(watch);
      resolve(found);
    };
    const watch = (data: string) => {
      // The text alone (Claude Code colors its tags), and a little of what
      // came before, for a tag split across writes.
      seen = (seen + data.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")).slice(-200);
      for (const match of seen.matchAll(/\[Image #(\d+)\]/g)) if (Number(match[1]) > after) return finish(true);
    };
    const timer = setTimeout(() => finish(false), timeout);
    watchers.add(watch);
  });
}

/** ⌃V: Claude Code's own paste, of an image on the clipboard. */
export const isPasteImageKey = (event: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean }) =>
  event.key === "v" && event.ctrlKey && !event.metaKey && !event.altKey;

/**
 * Pastes the clipboard's image into Claude Code's prompt in the tab. On this
 * Mac that's ⌃V, which Claude answers by reading the clipboard itself. On
 * another Mac's window it would read the wrong one, so the image goes over
 * and its path is typed, which Claude takes the way it takes a dropped image,
 * as with a device's. Resolves with whether there was an image.
 */
export async function pasteClipboardImage(tabId: string): Promise<boolean> {
  // A device's: never ⌃V, which would read the Mac's.
  if (DEVICE_SETTINGS) {
    const file = await clipboardImageFile();
    const sent = file && (await daemon.sendFile(file));
    if (sent?.path) views.get(tabId)?.terminal.paste(shellEscape(sent.path) + " ");
    return !!sent?.path;
  }

  const bridge = window.miks;
  const result = (await bridge?.sendClipboardImage(tabId)) ?? { image: false };
  const view = views.get(tabId);
  if (result.path && view) {
    view.terminal.paste(shellEscape(result.path) + " ");
    return true;
  }

  // Nothing went over (no image, or no tunnel): ⌃V as it is. And once
  // Claude has put the image's tag in, a space after it, for what comes next.
  const before = view ? lastImageNumber(view.terminal) : 0;
  daemon.send({ type: "input", tabId, data: "\x16" });
  if (result.image) {
    void waitForNewImage(tabId, before, 3000).then((found) => found && daemon.send({ type: "input", tabId, data: " " }));
  }
  return result.image;
}

/** Interrupts what the tab's program is doing, as Escape would. */
export function sendEscape(tabId: string) {
  daemon.send({ type: "input", tabId, data: "\x1b" });
}

/** Gives the keyboard back to the terminal on screen (after a dialog, say). */
export function focusActiveTerminal() {
  if (autoFocus()) activeView?.terminal.focus();
}

/** How long the shell has to answer with its line before the composer opens empty. */
const COMPOSE_WAIT_MS = 1000;

/**
 * ⌘E: opens the composer (Composer.tsx) on the tab's terminal, with the
 * line being typed if the shell's at a prompt that can hand it over, or
 * empty; or puts the keyboard back in one that's open.
 */
export function openComposer(tabId: string) {
  const view = views.get(tabId);
  if (!view) return;
  const open = view.terminal.element?.parentElement?.querySelector("textarea.composer");
  if (open instanceof HTMLTextAreaElement) return open.focus({ preventScroll: true });

  // A prompt with no mark (after a reload) counts if this tab's shell has
  // shown one before and the daemon sees it at its prompt.
  const composable = view.commands.composable();
  const tab = tabOf(tabId);
  const ask = composable === "yes" || (composable === "unknown" && tab?.running === null && !!tab.key && composableShells().includes(tab.key));
  if (!ask) return view.compose({ text: "", cursor: 0, captured: false });
  view.asked = Date.now();
  // A key no one types, bound to `__miks_compose` in Miks's .zshrc.
  daemon.send({ type: "input", tabId, data: "\x1b[24;9~" });
  setTimeout(() => {
    if (view.asked && Date.now() - view.asked >= COMPOSE_WAIT_MS) {
      view.asked = 0;
      view.compose({ text: "", cursor: 0, captured: false });
    }
  }, COMPOSE_WAIT_MS);
}

/**
 * The tabs (by `key`, which a restore keeps) whose shells have shown they
 * can hand over their line, in this Mac's storage so a reload remembers.
 * A shell that has stays able: a restored one starts from the bundle's
 * `.zshrc`, which is at least as new.
 */
const COMPOSABLE_KEY = "Composer:shells";
function composableShells(): string[] {
  try {
    return JSON.parse(localStorage.getItem(COMPOSABLE_KEY) ?? "[]");
  } catch {
    return [];
  }
}
function rememberComposable(tabId: string) {
  const key = tabOf(tabId)?.key;
  const known = composableShells();
  if (!key || known.includes(key)) return;
  try {
    // The latest few hundred: closed tabs' keys don't come back.
    localStorage.setItem(COMPOSABLE_KEY, JSON.stringify([...known, key].slice(-300)));
  } catch {}
}

const tabOf = (tabId: string) =>
  daemon.getSnapshot().state?.workspaces.flatMap((workspace) => workspace.tabs).find((tab) => tab.id === tabId);

function decodeBase64(encoded: string): string {
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)));
  } catch {
    return "";
  }
}

/** Edit → Select last command (⌘⇧A): its prompt through its output. */
export function selectLastCommand() {
  activeView?.commands.selectLast();
}

/**
 * Edit → Clear to start (⌘K), as in Terminal.app: the screen and scrollback,
 * all but the line you're typing on. Not in full-screen programs, which own
 * their screen.
 */
export function clearActiveTerminal() {
  const view = activeView;
  if (!view || view.terminal.buffer.active.type !== "normal") return;
  view.terminal.clear();
  view.commands.cleared();
  daemon.send({ type: "clear", tabId: view.tabId });
}

/** The terminals with a WebGL renderer, the one on screen longest ago first. */
const webglAddons = new Map<Terminal, WebglAddon>();

/**
 * How many keep theirs, once off screen too: making one again is much of what
 * switching tabs takes, but a page can have only so many contexts (about 16).
 */
const WEBGL_KEPT = 4;

function dropWebgl(terminal: Terminal) {
  const webgl = webglAddons.get(terminal);
  webglAddons.delete(terminal);
  webgl?.dispose();
}

function prepareActive(terminal: Terminal, fit: FitAddon) {
  if (!webglAddons.has(terminal)) {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => dropWebgl(terminal));
    terminal.loadAddon(webgl);
    webglAddons.set(terminal, webgl);
  } else {
    // The latest, last.
    const webgl = webglAddons.get(terminal)!;
    webglAddons.delete(terminal);
    webglAddons.set(terminal, webgl);
  }
  for (const other of [...webglAddons.keys()].slice(0, -WEBGL_KEPT)) dropWebgl(other);

  fit.fit();
}

export const StyledTerminalView = styled.div`
  position: absolute;
  inset: 8px ${safeArea.right()} ${safeArea.bottom()} ${safeArea.left("10px")};
  visibility: hidden;

  &[data-active="true"] {
    visibility: visible;
  }

  /* Still at its old size, which can be past its new edges (hold()). */
  &[data-holding] {
    overflow: clip;
  }

  /* Out of focus while a new size settles (settle()), then into it. */
  transition: filter 0.15s ease-out;

  &[data-settling] {
    filter: blur(6px);
    transition: none;
  }
`;

//
// Themes, after VS Code's default dark and light terminal colors.
//

export const TERMINAL_BACKGROUND = { dark: "#1a1b1e", light: "#ffffff" };

/**
 * The terminal's scroll bar (xterm.js's, from VS Code), for what scrolls
 * beside it: a square slider in its text's color. Always shown: Chromium
 * doesn't redraw one that shows on the scroller's :hover.
 */
export const terminalScrollbarCSS = () => `
  &::-webkit-scrollbar {
    width: 14px;
    height: 14px;
  }

  &::-webkit-scrollbar-track,
  &::-webkit-scrollbar-corner {
    background: transparent;
  }

  &::-webkit-scrollbar-thumb {
    background: rgba(51, 51, 51, 0.2);
  }
  &::-webkit-scrollbar-thumb:hover {
    background: rgba(51, 51, 51, 0.4);
  }
  &::-webkit-scrollbar-thumb:active {
    background: rgba(51, 51, 51, 0.5);
  }

  @media (prefers-color-scheme: dark) {
    &::-webkit-scrollbar-thumb {
      background: rgba(204, 204, 204, 0.2);
    }
    &::-webkit-scrollbar-thumb:hover {
      background: rgba(204, 204, 204, 0.4);
    }
    &::-webkit-scrollbar-thumb:active {
      background: rgba(204, 204, 204, 0.5);
    }
  }
`;

const FIND_MATCH = { matchOverviewRuler: "#ffd600", activeMatchColorOverviewRuler: "#ff9600" };
const findDecorationsDark = { ...FIND_MATCH, matchBackground: "#6b5a00", activeMatchBackground: "#b86a00" };
const findDecorationsLight = { ...FIND_MATCH, matchBackground: "#fff0a0", activeMatchBackground: "#ffb84d" };

const darkTheme: ITheme = {
  background: TERMINAL_BACKGROUND.dark,
  foreground: "#cccccc",
  cursor: "#cccccc",
  selectionBackground: "#264f78",
  black: "#000000",
  red: "#cd3131",
  green: "#0dbc79",
  yellow: "#e5e510",
  blue: "#2472c8",
  magenta: "#bc3fbc",
  cyan: "#11a8cd",
  white: "#e5e5e5",
  brightBlack: "#666666",
  brightRed: "#f14c4c",
  brightGreen: "#23d18b",
  brightYellow: "#f5f543",
  brightBlue: "#3b8eea",
  brightMagenta: "#d670d6",
  brightCyan: "#29b8db",
  brightWhite: "#e5e5e5",
};

const lightTheme: ITheme = {
  background: TERMINAL_BACKGROUND.light,
  foreground: "#333333",
  cursor: "#333333",
  selectionBackground: "#add6ff",
  black: "#000000",
  red: "#cd3131",
  green: "#107c10",
  yellow: "#949800",
  blue: "#0451a5",
  magenta: "#bc05bc",
  cyan: "#0598bc",
  white: "#555555",
  brightBlack: "#666666",
  brightRed: "#cd3131",
  brightGreen: "#14ce14",
  brightYellow: "#b5ba00",
  brightBlue: "#0451a5",
  brightMagenta: "#bc05bc",
  brightCyan: "#0598bc",
  brightWhite: "#a5a5a5",
};
