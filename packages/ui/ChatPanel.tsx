import { colors } from "crosswing/colors";
import { BottomScrollable } from "crosswing/components/BottomScrollable";
import { PanelLayout, PanelLayoutContext, StyledPanelLayout } from "crosswing/components/PanelLayout";
import { StyledTextArea, TextArea } from "crosswing/components/forms/TextArea";
import { PopupMenu, PopupMenuText } from "crosswing/components/PopupMenu";
import { fonts } from "crosswing/fonts";
import { ModalContext } from "crosswing/modals/context";
import { HotkeyView, StyledHotkeyView } from "crosswing/modals/popup/HotkeyView";
import { usePopup } from "crosswing/modals/popup/usePopup";
import { tooltip } from "crosswing/modals/popup";
import { useDraggable } from "crosswing/components/draggable/useDraggable";
import { ArrowUp, ChevronRight, ChevronUp, ClipboardPaste, Download, Files, LoaderCircle, Mic, Paperclip, RotateCw, Search, Square, TextQuote, X } from "lucide-react";
import { AGENT_NAMES, type ChatEntry, type OpenFile, type Tab, type TabPanel } from "miks/shared/protocol";
import { DEFAULT_SETTINGS } from "miks/shared/settings";
import {
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type CSSProperties,
  Fragment,
  type ReactNode,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { styled } from "styled-components";
import { coarsePointer } from "crosswing/host/pointer";
import { ignoreSafeArea, padSafeArea, paddedSafeArea, provideSafeArea } from "crosswing/safearea";
import { BrowseView } from "./BrowseView";
import { FilesView } from "./FilesView";
import { SearchView } from "./SearchView";
import { useCodeMenu } from "./codeMenu";
import { daemon, isRemote } from "./daemon";
import { useDictation } from "./dictation";
import type { KeptDictation } from "./dictationStore";
import { onFind, useFind } from "./find";
import { StyledWaveform, Waveform } from "./Waveform";
import { Questions } from "./Questions";
import { closeFile, FileView } from "./FileView";
import { accentColor, addCopyButtons, copyCode, markdownCSS, renderMarkdown } from "./markdown";
import { chatImagesCSS, showChatImages, useImageViewer } from "./chatImages";
import { type Notice, Pill } from "./Pill";
import { autoFocus, DEVICE_SETTINGS, useSettings } from "./settings";
import { windowInUse } from "./inUse";
import { openLink } from "./links";
import {
  attachedText,
  clipboardImageFile,
  clipboardImages,
  droppedText,
  focusActiveTerminal,
  isPasteImageKey,
  onDragOver,
  pasteClipboardImage,
  sendEscape,
  sendToTerminal,
} from "./TerminalView";

/** ⌃D: hides the panel (in the composer, instead of deleting forward). */
const isHideKey = (event: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean }) =>
  event.key === "d" && event.ctrlKey && !event.metaKey && !event.altKey;

/**
 * What the panel keeps about a tab goes by its key, which a daemon restart
 * gives back to the restored tab; its id is a new pane's. A daemon from
 * before protocol 6 sends no key.
 */
const keyOf = (tab: Pick<Tab, "id" | "key">) => tab.key ?? tab.id;

/**
 * What you've started writing in each tab, kept while you look at others and
 * across relaunches and daemon restarts, and the same in every window (a
 * Mac's, the iOS app's): the daemon keeps it with the tab and hands it on.
 * Also in this window's storage, for an older daemon, which doesn't.
 */
const drafts = {
  get(tab: Tab): string {
    const shared = daemon.draft(tab.id);
    if (shared !== undefined) return shared;
    try {
      return localStorage.getItem(`ChatPanel:draft:${keyOf(tab)}`) ?? "";
    } catch {
      return "";
    }
  },
  set(tab: Tab, text: string) {
    drafts.keep(tab, text);
    daemon.setDraft(tab.id, text);
  },
  /** Only here: for one another window wrote. */
  keep(tab: Tab, text: string) {
    try {
      if (text) localStorage.setItem(`ChatPanel:draft:${keyOf(tab)}`, text);
      else localStorage.removeItem(`ChatPanel:draft:${keyOf(tab)}`);
    } catch {}
  },
};

/** Whether a prompt in the transcript is one sent from here, however its whitespace came out. */
/**
 * Whether a prompt in the transcript is one sent from here, however its
 * whitespace came out. Contains, not equals: what was already in Claude's
 * prompt goes in front of it, like an image pasted with ⌃V ("[Image #1]").
 */
const sentAs = (prompt: string, sent: string) => {
  const squash = (text: string) => text.replace(/\s+/g, " ").trim();
  return squash(prompt).includes(squash(sent));
};

/**
 * Something set for some tabs, by key: kept in this window's storage, so a
 * relaunch leaves them as they were.
 */
function tabFlags(storageKey: string) {
  const keys = new Set<string>(read());
  const listeners = new Set<() => void>();

  function read(): string[] {
    try {
      return JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    } catch {
      return [];
    }
  }

  return {
    has: (tab: Tab) => keys.has(keyOf(tab)),
    /** False if it already was. */
    set(tab: Tab, on: boolean): boolean {
      const key = keyOf(tab);
      if (on === keys.has(key)) return false;
      if (on) keys.add(key);
      else keys.delete(key);
      try {
        localStorage.setItem(storageKey, JSON.stringify([...keys]));
      } catch {}
      for (const listener of listeners) listener();
      return true;
    },
    useFlag(tab: Tab | null): boolean {
      const key = tab ? keyOf(tab) : null;
      return useSyncExternalStore(
        (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        () => !!key && keys.has(key),
      );
    },
  };
}

/**
 * Which tabs have their panel open: each tab's own, like its terminal, and
 * only ever shown with something in it (Claude Code's conversation, a file,
 * a page).
 */
const openTabs = tabFlags("ChatPanel:open");

/**
 * Which tabs' panels fill the tab, over the terminal, rather than sitting
 * beside it (⌘⇧D). One that does fades in and out instead of sliding.
 */
const expandedTabs = tabFlags("ChatPanel:expanded");

/**
 * Which tabs' conversations were closed (the ✕ on Chat), leaving their
 * files and page in the panel. Opening the panel yourself (⌥⌘B or ⌘⇧C) or a new
 * session brings it back.
 */
const chatClosedTabs = tabFlags("ChatPanel:chatClosed");

/**
 * The order you've dragged each tab's panel tabs into, in this window's
 * storage like the rest; what isn't in it goes after, as it came.
 */
const viewOrders = {
  get(tab: Tab): string[] {
    try {
      return JSON.parse(localStorage.getItem(`ChatPanel:order:${keyOf(tab)}`) ?? "[]");
    } catch {
      return [];
    }
  },
  set(tab: Tab, order: string[]) {
    try {
      localStorage.setItem(`ChatPanel:order:${keyOf(tab)}`, JSON.stringify(order));
    } catch {}
  },
};

/** What the menu's tab commands do in each tab's panel, while the keyboard's in it. */
const panelCommands = new Map<string, { step: (offset: number) => boolean; close: () => boolean }>();

/**
 * ⌘⇧[ and ⌘⇧]: with the tab's panel open, wherever the keyboard is, its tab
 * before or after; false past its ends, for the tab bar's to take over.
 */
export const stepPanel = (tab: Tab, offset: number) => panelCommands.get(tab.id)?.step(offset) ?? false;

/**
 * ⌘W: with the keyboard in the tab's panel, closes what it shows (asking
 * first if it's a file with changes), never the terminal's tab.
 */
export const closeInPanel = (tab: Tab) => panelCommands.get(tab.id)?.close() ?? false;

/**
 * Tells the daemon how a tab's panel is now in this window, so every other
 * window (a Mac's, the iOS app's) shows it alike: the tab's `panel` in
 * `state`. An older daemon keeps nothing, and each window has its own.
 */
function sendPanel(tab: Tab, changes: Partial<TabPanel>) {
  if (daemon.speaks(23)) daemon.send({ type: "panel", tabId: tab.id, ...changes });
}

export const isChatOpen = openTabs.has;
/** Opens or closes a tab's panel for you (a long reply, a file arriving), not as your choice. */
export function setChatOpen(tab: Tab, open: boolean) {
  if (openTabs.set(tab, open)) sendPanel(tab, { open });
}

/**
 * Tabs whose panel this window opened for their session (it starting, a
 * long reply), which close again when it ends, unless you've done anything
 * with the panel since.
 */
const openedForSession = new Set<string>();

/** Opens a tab's panel for its session, from the window in use only (inUse.ts). */
export function openForSession(tab: Tab): boolean {
  if (isChatOpen(tab) || !windowInUse()) return false;
  openedForSession.add(keyOf(tab));
  setChatOpen(tab, true);
  return true;
}
export const useChatOpen = openTabs.useFlag;
export const useExpanded = expandedTabs.useFlag;

/** Whether a tab has a panel: all do, with Files and Search if nothing else. */
export const hasPanel = (tab: Tab | null | undefined) => !!tab;

/** What's always in a panel, kept at the start of its row and never closed. */
const TOOLS = ["files", "search"] as const;
type Tool = (typeof TOOLS)[number];
const isTool = (view: PanelView): view is Tool => (TOOLS as readonly string[]).includes(view);

/** What each file or page came on top of, for closing it to go back to. */
const cameFrom = new Map<PanelView, PanelView>();

/** Each tab's way of going to its chat, Files or Search, with the keyboard. */
const viewShowers = new Map<string, (view: Tool | "chat") => void>();

/** ⌘⇧C, ⌘⇧E and ⌘⇧F: to that view, or from it, closing the panel, if the keyboard's already there. */
export const showView = (tab: Tab, view: Tool | "chat") => viewShowers.get(tab.id)?.(view);

const fileRevealers = new Map<string, (path?: string) => void>();

/** ⌘⇧\: finds the file on show in the panel in Files. */
export const revealFile = (tab: Tab) => fileRevealers.get(tab.id)?.();

/** Finds a file or folder (absolute, on the tab's Mac) in the tab's Files, opening the panel to it. */
export const revealInFiles = (tabId: string, path: string) => fileRevealers.get(tabId)?.(path);

/** The files in a tab's panel; an older daemon has one at most. */
const openFiles = (tab: Tab): OpenFile[] => tab.files ?? (tab.file ? [tab.file] : []);

/** Set when you open the panel yourself: the composer takes the keyboard. */
let focusOnShow = false;

/** Opens or closes a tab's panel (⌥⌘B, or the tab bar's button), moving the keyboard with it. */
export function togglePanel(tab: Tab) {
  const open = !isChatOpen(tab);
  if (open) {
    focusOnShow = true;
    chatClosedTabs.set(tab, false);
  }
  else focusActiveTerminal();
  choosePanel(tab, open);
}

/**
 * Whether a Claude session you start opens its tab's panel: until you close
 * one it opened right away, and again once you open one yourself.
 */
const AUTO_OPEN_KEY = "ChatPanel:autoOpen";
const AUTO_OPEN_CHANGED_MIND = 20_000;
/** How long a session's been gone before the panel it opened closes. */
const SESSION_GONE = 3000;
let autoOpened: { key: string; time: number } | null = null;

function autoOpens(): boolean {
  try {
    return localStorage.getItem(AUTO_OPEN_KEY) !== "false";
  } catch {
    return true;
  }
}

/** Opens or closes a tab's panel as you chose, which says whether you want it when sessions start. */
function choosePanel(tab: Tab, open: boolean) {
  const closedRightAway = !open && autoOpened?.key === keyOf(tab) && Date.now() - autoOpened.time < AUTO_OPEN_CHANGED_MIND;
  if (closedRightAway || (open && tab.agent)) {
    try {
      localStorage.setItem(AUTO_OPEN_KEY, String(open));
    } catch {}
  }
  autoOpened = null;
  openedForSession.delete(keyOf(tab));
  setChatOpen(tab, open);
}

/** Each tab's area (`ChatLayout`), for putting the keyboard in its panel. */
const layoutRoots = new Map<string, HTMLElement>();

/** ⌥⌘→: the keyboard into the tab's panel, to what it shows, opening it if it's hidden. */
export function focusPanelOf(tab: Tab) {
  if (!hasPanel(tab)) return;
  if (!isChatOpen(tab)) return togglePanel(tab);
  const root = layoutRoots.get(tab.id);
  if (root) focusPanel(root, "composer");
}

/** ⌥⌘←: the keyboard back to the terminal, which a panel filling the tab (⌘⇧D) makes room for. */
export function focusTerminalOf(tab: Tab) {
  if (!expandedTabs.has(tab)) return focusActiveTerminal();
  expandedTabs.set(tab, false);
  // Once it's rendered: until then the terminal's under it, inert.
  setTimeout(focusActiveTerminal);
}

/** Makes a tab's panel fill the tab, or go back beside the terminal (⌘⇧D); a hidden one comes back filling it. */
export function toggleExpanded(tab: Tab) {
  if (!isChatOpen(tab)) {
    expandedTabs.set(tab, true);
    togglePanel(tab);
  } else {
    expandedTabs.set(tab, !expandedTabs.has(tab));
  }
}

/**
 * A tab's area: its terminal, and beside it (or, where that would leave the
 * terminal under 600px, over it) its chat panel, while Claude Code runs in it.
 */
export function ChatLayout({
  tab,
  active,
  supported,
  children,
}: {
  tab: Tab;
  active: boolean;
  supported: boolean;
  children: ReactNode;
}) {
  // Open or not is the panel's, apart from what's in it: hiding it (⌥⌘B,
  // Escape) leaves an open file as it was, unsaved changes and all.
  const panelOpen = useChatOpen(tab);
  const expanded = useExpanded(tab);
  const chatClosed = chatClosedTabs.useFlag(tab);
  const { page } = tab;
  const files = openFiles(tab);
  // Which of what it has the panel shows: what you picked, or else the
  // latest to open (a page, then a file, then the conversation).
  const [view, setView] = useState<PanelView>(() => (tab.panel?.view as PanelView | undefined) ?? "page");
  // What you pick goes to every window, as the panel opening does.
  const pickView = (next: PanelView) => {
    setView(next);
    sendPanel(tab, { view: next });
  };
  const [order, setOrder] = useState(() => viewOrders.get(tab));
  const views = ordered(panelViews(tab, chatClosed), order);
  const visible = panelOpen;
  // Picked (a click, ⌘⇧[ and ⌘⇧]), it takes the keyboard once it's on show.
  const focusShown = useRef(false);
  const showing: PanelView = views.includes(view) || isTool(view) ? view : (views.at(-1) ?? "files");
  // Bumped by ⌘⇧E, which starts Files again from where the shell is.
  const [filesCenter, setFilesCenter] = useState(0);
  // What ⌘⇧\ last asked Files for.
  const [reveal, setReveal] = useState<{ path: string; count: number } | null>(null);
  const [focusView, setFocusView] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ref.current) layoutRoots.set(tab.id, ref.current);
    return () => {
      layoutRoots.delete(tab.id);
    };
  }, [tab.id]);

  useEffect(() => {
    viewShowers.set(tab.id, (target) => {
      // Without a conversation there's no chat to go to: it's the panel's key then.
      if (target === "chat" && !tab.agent) return togglePanel(tab);

      const open = isChatOpen(tab);
      const onShow = open && showing === target;
      const active = document.activeElement;
      if (onShow && active?.closest("[data-showing]") && ref.current?.contains(active)) {
        choosePanel(tab, false);
        return focusActiveTerminal();
      }
      if (target === "chat") chatClosedTabs.set(tab, false);
      if (target === "files" && !onShow) setFilesCenter((count) => count + 1);
      pickView(target);
      if (!open) choosePanel(tab, true);
      setFocusView((count) => count + 1);
    });
    fileRevealers.set(tab.id, (path) => {
      const shown = path ?? files.find((entry) => showing === `file:${entry.id}`)?.path;
      if (!shown) return;
      setReveal({ path: shown, count: (reveal?.count ?? 0) + 1 });
      pickView("files");
      if (!isChatOpen(tab)) choosePanel(tab, true);
      setFocusView((count) => count + 1);
    });
    return () => {
      viewShowers.delete(tab.id);
      fileRevealers.delete(tab.id);
    };
  });

  // The panel as another window left it (opened, closed, switched), or as
  // the daemon kept it, coming to this one. Only a change counts: a `state`
  // already on its way as you click here would otherwise undo the click.
  const remote = tab.panel;
  const lastRemote = useRef<TabPanel | undefined>(undefined);
  useEffect(() => {
    const before = lastRemote.current;
    lastRemote.current = remote;
    // One the daemon has nothing for yet starts as this window has it.
    if (!remote) {
      if (!before && isChatOpen(tab)) sendPanel(tab, { open: true });
      return;
    }
    if (remote.open !== before?.open) openTabs.set(tab, remote.open);
    if (remote.view && remote.view !== before?.view) setView(remote.view as PanelView);
  }, [remote?.open, remote?.view]);

  useEffect(() => {
    if (focusView && ref.current) focusPanel(ref.current, showing === "chat" ? "composer" : placeOf(showing));
  }, [focusView]);

  // A file or page opening (or opened again) comes to the front, opening
  // the panel if it was closed; and a panel opened for them closes once
  // they're gone.
  const opened = useRef({ files: new Map(files.map((file) => [file.id, file.opened ?? 0])), page: page?.id });
  const openedForContent = useRef(false);
  useEffect(() => {
    const before = opened.current;
    opened.current = { files: new Map(files.map((file) => [file.id, file.opened ?? 0])), page: page?.id };
    const file = files.find((file) => (before.files.get(file.id) ?? -1) < (file.opened ?? 0));
    const arrived: PanelView | null = page && page.id !== before.page ? "page" : file ? `file:${file.id}` : null;
    if (arrived) {
      // One that took a passing file's place goes back to where that would have.
      const from = cameFrom.has(view) ? view : showing;
      if (from !== arrived) cameFrom.set(arrived, from);
      // For the daemon too: a window connecting later shows it as well.
      pickView(arrived);
      if (arrived === "page" && page?.fill) expandedTabs.set(tab, true);
      openedForSession.delete(keyOf(tab));
      if (!isChatOpen(tab)) {
        openedForContent.current = true;
        setChatOpen(tab, true);
      }
    } else if (files.length === 0 && !page && !isTool(view) && (openedForContent.current || chatClosed) && (before.files.size > 0 || before.page)) {
      // With its conversation closed too, there's nothing left: it comes
      // back the next time the panel opens. By what was picked, not what's
      // now on show, which with the file gone (Done) has fallen to Files.
      openedForContent.current = false;
      chatClosedTabs.set(tab, false);
      setChatOpen(tab, false);
    }
  }, [files.map((file) => `${file.id}.${file.opened ?? 0}`).join(), page?.id]);

  // A Claude session you start here opens the panel (one a restore brought
  // back was left as it was), its composer taking the keyboard if it's on
  // screen, unless that would bring up an on-screen one (autoFocus()).
  // Only the window in use does: another, with nobody at it, went by its
  // own settings. And a panel opened so closes when the session ends (after
  // a moment: `/clear` ends one and starts the next).
  const hadAgent = useRef(!!tab.agent);
  useEffect(() => {
    const had = hadAgent.current;
    hadAgent.current = !!tab.agent;
    if (had && !tab.agent && openedForSession.has(keyOf(tab))) {
      const timer = setTimeout(() => {
        if (!openedForSession.delete(keyOf(tab)) || files.length > 0 || page) return;
        setChatOpen(tab, false);
      }, SESSION_GONE);
      return () => clearTimeout(timer);
    }
    if (!had && tab.agent) chatClosedTabs.set(tab, false);
    if (had || !tab.agent || tab.agent.restored || isChatOpen(tab) || !autoOpens()) return;
    if (!openForSession(tab)) return;
    autoOpened = { key: keyOf(tab), time: Date.now() };
    if (active) focusOnShow = true;
  }, [!!tab.agent]);

  // Coming back to the tab, the keyboard goes back where it was: into the
  // panel, if it was there. And always into the panel when it covers the
  // terminal. Where it was is read first (layout effects run before the
  // rest), because the terminal takes the keyboard as it comes on screen,
  // which would record that instead; this puts it back after.
  const returnTo = useRef<PanelPlace | undefined>(undefined);
  useLayoutEffect(() => {
    returnTo.current = active ? panelFocus.get(tab.id) : undefined;
  }, [active]);

  useEffect(() => {
    if (!focusShown.current || !ref.current) return;
    focusShown.current = false;
    focusPanel(ref.current, showing === "chat" ? "composer" : placeOf(showing));
  }, [showing]);

  // Opened yourself (⌥⌘B) with a file or page showing: the keyboard goes to it.
  useEffect(() => {
    if (!visible || !focusOnShow || showing === "chat" || !ref.current) return;
    focusOnShow = false;
    focusPanel(ref.current, placeOf(showing));
  }, [visible]);

  useEffect(() => {
    const root = ref.current;
    if (!active || !visible || !root) return;
    const overlay = expanded || root.querySelector(":scope > [data-mode]")?.getAttribute("data-mode") === "overlay";
    const where = returnTo.current;
    if (where || overlay) focusPanel(root, where ?? "composer");
  }, [active]);

  return (
    <StyledChatLayout
      data-active={active}
      data-skipped={DEVICE_SETTINGS && !active}
      data-expanded={expanded}
      ref={ref}
      onFocus={(event) => {
        const target = event.target as HTMLElement;
        const where = target.closest(".file-view")
          ? "file"
          : target.closest(".tool-view")
            ? "tool"
          : target.closest(".page-view")
            ? "page"
            : target.closest(".composer")
            ? "composer"
            : target.closest(".scroller")
              ? "conversation"
              : null;
        if (where) panelFocus.set(tab.id, where);
        else panelFocus.delete(tab.id);
      }}
    >
      <PanelLayout
        edge="right"
        mode="auto"
        panelVisible={visible}
        // A click on the shaded terminal (overlay mode) hides it.
        onPanelVisibleChange={(open) => {
          choosePanel(tab, open);
          if (!open) focusActiveTerminal();
        }}
        panelDefaultSize={420}
        panelMinSize={300}
        panelMaxSize={900}
        contentMinSize={600}
        hotkey={null}
        hideToolbarButton
        hideDragHandle
        restorationKey={ChatPanel}
      >
        <TerminalArea active={active} expanded={expanded}>
          {children}
        </TerminalArea>
        <ChatPanel
          tab={tab}
          views={views}
          onReorder={(next) => {
            setOrder(next);
            viewOrders.set(tab, next);
          }}
          visible={visible}
          supported={supported}
          showing={showing}
          filesCenter={filesCenter}
          reveal={reveal}
          onShow={(next) => {
            focusShown.current = true;
            pickView(next);
          }}
          onHide={() => {
            choosePanel(tab, false);
            focusActiveTerminal();
          }}
          focusFile={active}
        />
      </PanelLayout>
    </StyledChatLayout>
  );
}

/** What a tab's panel can show: its conversation, one of its files, or its page. */
type PanelView = "chat" | `file:${string}` | "page" | Tool;

/** What a tab's panel has to show, in the order they're offered. */
const panelViews = (tab: Tab, chatClosed: boolean): PanelView[] => [
  ...(tab.agent && !chatClosed ? (["chat"] as const) : []),
  ...openFiles(tab).map((file) => `file:${file.id}` as const),
  ...(tab.page ? (["page"] as const) : []),
];

/** Views in the order you've put them in, the rest after as they were. */
function ordered(views: PanelView[], order: string[]): PanelView[] {
  const rank = (view: PanelView) => {
    const index = order.indexOf(view);
    return index === -1 ? order.length + views.indexOf(view) : index;
  };
  return [...views].sort((a, b) => rank(a) - rank(b));
}

/** Where in a tab's panel the keyboard can be. */
type PanelPlace = "composer" | "conversation" | "file" | "page" | "tool";

const placeOf = (view: PanelView): PanelPlace => (view === "page" ? "page" : isTool(view) ? "tool" : "file");

/** Where in its panel each tab had the keyboard last, if it was there. */
const panelFocus = new Map<string, PanelPlace>();

/**
 * Puts the keyboard there, if that's on show, or else whatever the panel is
 * showing: the file's editor, or the composer (unless it's disabled, with
 * no session yet: then the conversation).
 */
function focusPanel(root: HTMLElement, where: PanelPlace) {
  // The one on show, of those there are (each file has its own, hidden or not).
  const shown = <T extends HTMLElement>(selector: string) =>
    [...root.querySelectorAll<T>(selector)].find((element) => element.offsetParent) ?? null;
  const editor = shown(".file-view .cm-content") ?? shown(".file-view .markdown-view") ?? shown(".file-view .image-view");
  const page = shown(".page-view webview");
  const composer = shown<HTMLTextAreaElement>(".composer textarea");
  const conversation = shown(".scroller");
  const tool = shown(".tool-view [data-panel-focus]");
  const usable = composer && !composer.disabled ? composer : null;
  const target =
    where === "tool"
      ? tool
      : where === "page"
        ? (page ?? editor ?? usable ?? conversation)
        : where === "file"
          ? (editor ?? page ?? usable ?? conversation)
          : where === "conversation"
            ? (conversation ?? editor ?? page)
            : (usable ?? editor ?? page ?? conversation ?? tool);
  if (autoFocus()) target?.focus({ preventScroll: true });
}

/**
 * The terminal's side. While the panel covers it (overlay mode), it can't
 * have the keyboard, or you'd type behind the shade: the keyboard goes into
 * the panel instead, and back once the panel's gone.
 */
function TerminalArea({ active, expanded, children }: { active: boolean; expanded: boolean; children: ReactNode }) {
  const { panelVisible, panelMode } = use(PanelLayoutContext);
  const covered = panelVisible && (panelMode === "overlay" || expanded);
  const ref = useRef<HTMLDivElement>(null);
  const wasCovered = useRef(covered);

  useEffect(() => {
    const before = wasCovered.current;
    wasCovered.current = covered;
    if (!active || covered === before) return;

    const root = ref.current?.closest<HTMLElement>("[data-active]");
    if (covered && root) focusPanel(root, "composer");
    // Only if the keyboard's nowhere, or in the panel that just closed
    // (inert now, though the browser takes a while to notice), not when a
    // wider window lets the panel move aside.
    else if (!covered) {
      const focused = document.activeElement;
      if (!focused || focused === document.body || focused.closest("[inert]")) focusActiveTerminal();
    }
  }, [covered]);

  return (
    <div className="terminal-area" ref={ref} inert={covered}>
      {children}
    </div>
  );
}

const StyledChatLayout = styled.div`
  position: absolute;
  inset: 0;
  display: flex;
  visibility: hidden;

  &[data-active="true"] {
    visibility: visible;
  }

  /* On a device, one not on screen isn't laid out either: they were all laid
     out again, conversations and all, on each frame of the sidebar sliding.
     Unlike display: none, it keeps its scroll positions. */
  &[data-skipped="true"] {
    content-visibility: hidden;
  }

  > * {
    flex-grow: 1;
    min-width: 0;
  }

  .terminal-area {
    position: relative;
  }

  /* Filling the tab (⌘⇧F): over the terminal, which keeps its size, and
     fading in and out rather than sliding the whole width. */
  &[data-expanded="true"] > ${StyledPanelLayout} {
    > .content[data-panel-edge] {
      margin: 0;
    }

    > .overlay[data-panel-edge] {
      display: none;
    }

    > .panel[data-panel-edge] {
      width: 100%;
      border-left: none;
      box-shadow: none;
      transform: none;
      transition:
        opacity 0.15s ease-in-out,
        width 0.2s ease-in-out;

      > .dragger {
        display: none;
      }
    }

    &[data-panel-visible="false"] > .panel[data-panel-edge] {
      opacity: 0;
    }
  }
`;

// Styled on its own, not from inside the row: the copy that follows the
// pointer while dragging is put outside it, and must still look the part.
// Its spacing is padding inside its border box, with the visuals on .box, so
// that copy (sized from the border box) matches and nothing shifts.
const StyledViewTab = styled.div`
  flex-shrink: 0;
  display: flex;
  box-sizing: border-box;
  /* Past that, the row scrolls: a file's controls can leave it little room. */
  max-width: max(60%, 160px);
  padding: 0 1px;
  cursor: default;
  user-select: none;

  /* Passing through: the next file takes its place. */
  &&[data-preview="true"] .label {
    font-style: italic;
  }

  > .box {
    flex-grow: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    box-sizing: border-box;
    height: 28px;
    padding: 0 4px 0 10px;
    border-radius: 7px;
    color: ${colors.textSecondary()};

    &:hover {
      background: ${colors.buttonBackgroundGlow()};
    }

    > .unsaved {
      flex-shrink: 0;
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: currentColor;
    }

    > .label {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;

      white-space: nowrap;
      font: ${fonts.displayMedium({ size: 12, line: "16px" })};
    }

    > .close {
      flex-shrink: 0;
      display: flex;
      padding: 2px;
      border: none;
      border-radius: 4px;
      background: transparent;
      color: inherit;
      opacity: 0;
      /* Hidden, it isn't there: tapping where it would be picks the tab. */
      pointer-events: none;

      > svg {
        width: 12px;
        height: 12px;
      }

      &:hover {
        background: ${colors.buttonBackgroundGlow()};
      }
    }

    @media (hover: hover) {
      &:hover > .close {
        opacity: 0.7;
        pointer-events: auto;
      }
    }
  }

  &[data-on="true"] > .box {
    background: ${colors.linkActiveBackground()};
    color: ${colors.text()};

    > .close {
      opacity: 0.7;
      pointer-events: auto;
    }
  }

  &[data-dragging="true"] > .box {
    background: ${colors.textBackgroundPanel()};
    color: ${colors.text()};
    box-shadow: 0 4px 14px rgb(0 0 0 / 0.25);
  }

  ${coarsePointer(`
    > .box {
      height: 36px;
      padding: 0 4px 0 12px;
      border-radius: 10px;

      > .label {
        font-size: 14px;
      }

      > .close {
        padding: 6px;
        border-radius: 8px;

        > svg {
          width: 15px;
          height: 15px;
        }
      }
    }
  `)}
`;

const ViewDropTarget = styled.div`
  flex-shrink: 0;
  align-self: center;
  width: var(--target-width, 0px);
  height: 28px;
  border-radius: 7px;

  &[data-draggable-hover="true"] {
    background: ${colors.buttonBackgroundGlow()};
  }
`;

/**
 * The tab's Claude Code conversation, for reading in proportional type with
 * real markdown, and a place to write the next message. Everything here is
 * read from the session's transcript (the daemon follows it), and a message
 * sent from here is typed into the terminal, so the terminal stays the
 * truth: this is another view of it.
 */
export function ChatPanel({
  tab,
  views,
  onReorder,
  visible,
  supported,
  showing,
  filesCenter,
  reveal,
  onShow,
  onHide,
  focusFile,
}: {
  tab: Tab;
  /** What it has to show (panelViews), in your order. */
  views: PanelView[];
  onReorder: (views: PanelView[]) => void;
  visible: boolean;
  supported: boolean;
  /** The conversation, the tab's file or its page; each stays put while another shows. */
  showing: PanelView;
  /** Changes when Files should start again from where the shell is. */
  filesCenter: number;
  reveal: { path: string; count: number } | null;
  onShow: (showing: PanelView) => void;
  /** Hides the panel (Escape in the file), leaving what's in it as it is. */
  onHide: () => void;
  /** Whether the file's editor takes the keyboard as it opens (`miks edit`). */
  focusFile: boolean;
}) {
  const { fontSize } = useSettings();
  const [pageTitle, setPageTitle] = useState("");
  // Files with changes not yet saved, marked in their tabs.
  const [unsaved, setUnsaved] = useState<Record<string, boolean>>({});
  // Each thing in it has a tab, and the one showing has its controls beside
  // them, here, rather than a header of its own.
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  // Mounted once they've been shown, and kept: a search stays as you left it.
  const [toolsUsed, setToolsUsed] = useState<Tool[]>([]);
  if (isTool(showing) && !toolsUsed.includes(showing)) setToolsUsed([...toolsUsed, showing]);
  const files = openFiles(tab);
  const fileOf = (view: PanelView) => files.find((file) => view === `file:${file.id}`);
  const label = (view: PanelView) =>
    view === "chat" ? "Chat" : view === "page" ? pageTitle || hostOf(tab.page?.url) : fileOf(view)?.path.split("/").pop();
  const hint = (view: PanelView) => (view === "page" ? (tab.page?.url ?? null) : (fileOf(view)?.path ?? null));

  // Press and hold a tab to drag it along the row, as in the tab bar. Each
  // panel's its own group: they're all on the page, hidden or not.
  const group = `panel-views:${tab.id}`;
  useDraggable({
    group,
    lockAxis: "x",
    onDrop: (moving, target) => {
      const rest = views.filter((view) => view !== moving);
      const index = target.startsWith("after:") ? rest.indexOf(target.slice("after:".length) as PanelView) + 1 : 0;
      rest.splice(index, 0, moving as PanelView);
      onReorder(rest);
    },
  });

  /**
   * Closes one of its tabs, showing the one beside it if it was on show; the
   * last one closing hides the panel. The conversation only goes from the
   * panel: it comes back with ⌘⇧C.
   */
  async function close(view: PanelView) {
    const file = fileOf(view);
    if (file && !(await closeFile(tab, file, !!unsaved[file.id]))) return;
    if (view === "chat" && views.length > 1) chatClosedTabs.set(tab, true);
    if (view === "page") daemon.send({ type: "closePage", tabId: tab.id });

    // Where it was opened from, if that's still there.
    let back = cameFrom.get(view);
    for (let hops = 0; back && !isTool(back) && !views.includes(back) && hops < 10; hops++) back = cameFrom.get(back);
    if (back && back !== view && !isTool(back) && !views.includes(back)) back = undefined;
    cameFrom.delete(view);

    const index = views.indexOf(view);
    const next = back && back !== view ? back : (views[index + 1] ?? views[index - 1]);
    if (!next) onHide();
    else if (view === showing) onShow(next);
  }

  const rootRef = useRef<HTMLDivElement>(null);
  const hasKeyboard = () => visible && !!rootRef.current?.contains(document.activeElement);
  useEffect(() => {
    panelCommands.set(tab.id, {
      step(offset) {
        // Not stopping at Files and Search, which every panel has: they have
        // keys of their own, and stopping at them would keep you from the tab
        // bar's tabs. But from one, ⌘⇧] goes on to the first of the rest, as
        // the row reads (giving up there took you to the next terminal tab).
        // Wherever the keyboard is: the panel being open is what counts, so the
        // keys do the same from the terminal as from inside it.
        const next = isTool(showing) ? (offset > 0 ? views[0] : undefined) : views[views.indexOf(showing) + offset];
        if (!visible || !next) return false;
        onShow(next);
        return true;
      },
      close() {
        if (!hasKeyboard()) return false;
        if (isTool(showing)) onHide();
        else void close(showing);
        return true;
      },
    });
    return () => {
      panelCommands.delete(tab.id);
    };
  });

  return (
    // Its text grows and shrinks with the terminal's (⌘= and ⌘-), through
    // the font scale crosswing's fonts all follow.
    <StyledChatPanel
      ref={rootRef}
      data-showing={showing.startsWith("file:") ? "file" : showing}
      style={{ "--font-scale": fontSize / DEFAULT_SETTINGS.fontSize } as CSSProperties}
    >
      <div className="switcher">
        <div className="tool-tabs">
          <button data-on={showing === "files"} onClick={() => onShow("files")} {...tooltip("Files", { hotkey: "cmd+shift+e", delay: true, placement: "below" })}>
            <Files />
          </button>
          <button data-on={showing === "search"} onClick={() => onShow("search")} {...tooltip("Find in files", { hotkey: "cmd+shift+f", delay: true, placement: "below" })}>
            <Search />
          </button>
        </div>
        <div className="views" data-draggable-root>
          <ViewDropTarget data-draggable-target="top" data-draggable-group={group} />
          {views.map((view) => (
            <Fragment key={view}>
              <StyledViewTab
                data-draggable-id={view}
                data-draggable-group={group}
                data-on={showing === view}
                data-preview={fileOf(view)?.preview}
                onClick={() => onShow(view)}
                onDoubleClick={() => {
                  const file = fileOf(view);
                  if (file?.preview) daemon.send({ type: "keepFile", tabId: tab.id, fileId: file.id });
                }}
                onAuxClick={(event) => event.button === 1 && close(view)}
                {...tooltip(hint(view), { delay: true, placement: "below" })}
              >
                <div className="box">
                  {fileOf(view) && unsaved[fileOf(view)!.id] && <span className="unsaved" />}
                  <span className="label">{label(view)}</span>
                  <button
                    className="close"
                    // Not a drag: closing should work on a quick click.
                    onMouseDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      close(view);
                    }}
                    {...tooltip("Close", { delay: true })}
                  >
                    <X />
                  </button>
                </div>
              </StyledViewTab>
              <ViewDropTarget
                data-draggable-target={`after:${view}`}
                data-draggable-group={group}
                data-draggable-related-id={view}
              />
            </Fragment>
          ))}
        </div>
        <div className="tools" ref={setToolbar} />
      </div>
      {tab.agent && supported && <Conversation tab={tab} visible={visible} showing={showing === "chat"} />}
      {tab.agent && !supported && (
        <div className="note">This tab's Mac has an older Miks. Update it there to see conversations here.</div>
      )}
      {files.map((file) => (
        <div key={file.id} className="file-view" hidden={showing !== `file:${file.id}`}>
          <FileView
            tab={tab}
            file={file}
            toolbar={showing === `file:${file.id}` ? toolbar : null}
            focusOnOpen={focusFile && file.edit}
            onHide={onHide}
            onUnsaved={(value) => setUnsaved((current) => ({ ...current, [file.id]: value }))}
          />
        </div>
      ))}
      {tab.page && (
        <div className="page-view">
          <BrowseView tab={tab} page={tab.page} closable={false} onTitle={setPageTitle} />
        </div>
      )}
      {toolsUsed.includes("files") && (
        <div className="tool-view" hidden={showing !== "files"}>
          <FilesView tab={tab} showing={visible && showing === "files"} center={filesCenter} reveal={reveal} onHide={onHide} />
        </div>
      )}
      {toolsUsed.includes("search") && (
        <div className="tool-view" hidden={showing !== "search"}>
          <SearchView tab={tab} onHide={onHide} />
        </div>
      )}
    </StyledChatPanel>
  );
}

const hostOf = (url = "") => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

type Item =
  | { kind: "prompt"; entry: ChatEntry & { text: string } }
  | { kind: "reply"; entry: ChatEntry & { text: string }; final?: boolean }
  | { kind: "tools"; entries: Extract<ChatEntry, { kind: "tool" }>[] }
  | { kind: "ask"; entry: ToolEntry & { ask: NonNullable<ToolEntry["ask"]> }; answered?: ToolEntry["answered"] };

type ToolEntry = Extract<ChatEntry, { kind: "tool" }>;

/**
 * Tool calls in a row become one line. And the start of each turn's final
 * reply (what comes after its last tool call) is marked: that's the one to
 * read, after whatever Claude said to itself on the way. Not in a turn
 * still going (`working`), where the latest words may not be the last.
 */
function group(entries: ChatEntry[], working: boolean): Item[] {
  const items: Item[] = [];
  // Questions' answers come later, in lines of their own, and go with them.
  const answers = new Map<string, ToolEntry["answered"]>();
  for (const entry of entries) if (entry.kind === "tool" && entry.answered) answers.set(entry.answered.toolUseId, entry.answered);
  for (const entry of entries) {
    const last = items.at(-1);
    if (entry.kind === "tool" && entry.answered) continue;
    if (entry.kind === "tool" && entry.ask) {
      items.push({ kind: "ask", entry: { ...entry, ask: entry.ask }, answered: answers.get(entry.ask.toolUseId) });
    } else if (entry.kind === "tool") {
      if (last?.kind === "tools") last.entries.push(entry);
      else items.push({ kind: "tools", entries: [entry] });
    } else {
      items.push({ kind: entry.kind, entry });
    }
  }

  let turnStart = 0;
  const markTurn = (end: number) => {
    // The replies at the end of the turn, back to its last tool call.
    let first = end;
    while (first > turnStart && items[first - 1].kind === "reply") first--;
    const answer = items[first];
    // Only worth marking with something before it to tell it from.
    if (first < end && first > turnStart && answer.kind === "reply") answer.final = true;
  };
  for (let i = 0; i <= items.length; i++) {
    if (i < items.length && items[i].kind !== "prompt") continue;
    if (i < items.length || !working) markTurn(i);
    turnStart = i + 1;
  }
  return items;
}

/** The latest reply each tab's conversation has had on screen in this window, for catching up on what came since. */
const seenReplies = {
  get(tab: Tab): string | null {
    try {
      return localStorage.getItem(`ChatPanel:seenReply:${keyOf(tab)}`);
    } catch {
      return null;
    }
  },
  set(tab: Tab, id: string) {
    try {
      localStorage.setItem(`ChatPanel:seenReply:${keyOf(tab)}`, id);
    } catch {}
  },
};

/** The most kept in the panel at once, as in the daemon. */
const MAX_ENTRIES = 2000;

function Conversation({ tab, visible, showing }: { tab: Tab; visible: boolean; showing: boolean }) {
  const [chat, setChat] = useState<{ session: string | null; entries: ChatEntry[] } | null>(null);
  const [text, setText] = useState(drafts.get(tab));
  // Sent from here and not yet in the transcript: shown right away, faded.
  const [pending, setPending] = useState<{ id: string; text: string; time: number }[]>([]);
  const [quote, setQuote] = useState<{ text: string; top: number; left: number } | null>(null);
  // What ⌃V did, above the composer.
  const [notice, setNotice] = useState<Notice | null>(null);
  // The conversation, in its BottomScrollable (its parent), which keeps it at
  // the bottom by itself (column-reverse), as you send or it grows: scrollTop
  // is 0 there, and negative above.
  const conversationRef = useRef<HTMLDivElement>(null);
  const codeMenu = useCodeMenu(tab.id);
  const scroller = () => conversationRef.current?.parentElement ?? null;
  const composerRef = useRef<HTMLFormElement>(null);
  const atBottom = useRef(true);
  // Whether following stopped at a reply's start, to keep it on screen (see
  // below), until you scroll; and where it last scrolled to itself, which
  // isn't you scrolling.
  const pinned = useRef(false);
  const scrolledTo = useRef(0);
  // Where you'd scrolled to, for when it shows again after a file: hidden
  // (display: none), it forgets, and comes back at its top, not the bottom.
  const scrollTop = useRef(0);
  // The conversation came all at once (opening it, or a rewind), not as it went.
  const loaded = useRef(false);
  const { showToast } = use(ModalContext);
  const status = tab.agent?.status;
  const agentKind = tab.agent?.kind ?? "claude";

  // Only while it's showing; a hidden panel needn't follow anything.
  useEffect(() => {
    if (!visible) return;
    return daemon.watchChat(tab.id, (event) => {
      if (event.reset) loaded.current = true;
      setChat((current) => ({
        session: event.session,
        entries: event.reset ? event.entries : [...(current?.entries ?? []), ...event.entries].slice(-MAX_ENTRIES),
      }));
      // Once Claude Code has it, it's the transcript's to show. (Only since
      // it was sent: you may well have said "yes" before.)
      const prompts = event.entries.filter((entry) => entry.kind === "prompt");
      if (prompts.length === 0) return;
      setPending((current) =>
        current.filter(
          (sent) => !prompts.some((prompt) => prompt.time >= sent.time - 5000 && sentAs(prompt.text, sent.text)),
        ),
      );
    });
  }, [tab.id, visible]);

  // Once there's a session: until then the field is disabled, and won't take it.
  useEffect(() => {
    // Not with the file showing instead (ChatLayout gives it the editor).
    if (!visible || !chat?.session || !focusOnShow || !composerRef.current?.offsetParent) return;
    focusOnShow = false;
    if (autoFocus()) focusComposer();
  }, [visible, chat?.session]);

  // New messages keep it at the bottom (the BottomScrollable does), unless
  // you've scrolled up to read. But not past the start of the words it ends
  // with: you watch tool calls go by, then read the reply from its top.
  // Whether words are the turn's last isn't known until it ends, so any are;
  // a tool call after them carries on to the bottom. Not for one loaded all
  // at once (opening Miks again), which was read as it went, if at all, and
  // goes to the bottom.
  useLayoutEffect(() => {
    const element = scroller();
    const wasLoaded = loaded.current;
    loaded.current = false;
    if (!element || !conversationRef.current || !(atBottom.current || pinned.current)) return;
    const start = wasLoaded ? null : replyStart(conversationRef.current);
    // Where the start is at the top, if the bottom would leave it above.
    const target = start ? Math.min(0, scrollTopFor(element, start, 12)) : 0;
    pinned.current = target < -1;
    scrolledTo.current = target;
    element.scrollTop = target;
  }, [chat, pending, status]);

  // Coming to a reply you haven't seen (it came while you were away, on
  // another device, say), with its start above the screen: a button up to
  // it, as Messages has, until you're there.
  const [catchUp, setCatchUp] = useState(false);
  const latestReply = chat?.entries.findLast((entry) => entry.kind === "reply")?.id ?? null;

  function checkCatchUp() {
    const element = scroller();
    const conversation = conversationRef.current;
    if (!latestReply || !visible || !showing || document.visibilityState !== "visible" || !element || !conversation) return;
    const start = replyStart(conversation);
    const bounds = element.getBoundingClientRect();
    const top = start?.getBoundingClientRect().top;
    // Below the screen (you'd scrolled up to read): not seen yet.
    if (top !== undefined && top > bounds.bottom) return;
    const seen = seenReplies.get(tab);
    seenReplies.set(tab, latestReply);
    if (seen !== latestReply && top !== undefined && top < bounds.top - 2) setCatchUp(true);
  }

  useLayoutEffect(checkCatchUp, [latestReply, visible, showing]);

  useEffect(() => {
    const onVisible = () => document.visibilityState === "visible" && checkCatchUp();
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  });

  /** Whether the reply's start has come down onto the screen. */
  function caughtUp(): boolean {
    const element = scroller();
    const start = conversationRef.current && replyStart(conversationRef.current);
    return !element || !start || start.getBoundingClientRect().top >= element.getBoundingClientRect().top - 2;
  }

  function goToReply() {
    const element = scroller();
    const start = conversationRef.current && replyStart(conversationRef.current);
    setCatchUp(false);
    if (!element || !start) return;
    const target = Math.min(0, scrollTopFor(element, start, 12));
    pinned.current = target < -1;
    scrolledTo.current = target;
    element.scrollTo({ top: target, behavior: "smooth" });
  }

  // Back from a file or page, where it was.
  useLayoutEffect(() => {
    const element = scroller();
    if (showing && element) element.scrollTop = atBottom.current ? 0 : scrollTop.current;
  }, [showing]);

  // ⌃D hides the panel for the terminal, where two more quit Claude Code.
  function hide() {
    choosePanel(tab, false);
    focusActiveTerminal();
  }

  // Escape goes back to the terminal; over it, there's no getting to it but
  // by closing the panel.
  const { panelMode } = use(PanelLayoutContext);
  function leave() {
    if (panelMode === "overlay" || expandedTabs.has(tab)) choosePanel(tab, false);
    else focusActiveTerminal();
  }

  // Without scrolling: the panel may still be sliding in, and the browser
  // would scroll the whole tab sideways to bring the field into view.
  function focusComposer() {
    const textarea = composerRef.current?.querySelector("textarea");
    textarea?.focus({ preventScroll: true });
    textarea?.setSelectionRange(textarea.value.length, textarea.value.length);
  }

  function changeText(next: string) {
    setText(next);
    drafts.set(tab, next);
  }

  // What's there now, not as of this render: words and files arrive later.
  function insert(addition: string) {
    const text = drafts.get(tab);
    const joined = text && !text.endsWith("\n") && !text.endsWith(" ") ? `${text} ${addition}` : text + addition;
    changeText(joined);
    focusComposer();
  }

  const session = chat?.session ?? null;
  // A permission prompt or a question takes keys, not messages.
  const asking = status === "waiting" || !!tab.asking;
  // The questions the panel can answer: the latest, while its hook waits.
  const items = group(chat?.entries ?? [], status === "working");
  const openAsk = tab.asking ? items.findLast((item) => item.kind === "ask" && !item.answered) : undefined;
  // Sending while the panel could answer turns the questions down, saying
  // this instead (an older daemon can't).
  const skipping = !!openAsk && daemon.speaks(25);
  const canSend = !!session && (!asking || skipping) && !!text.trim();

  function send() {
    if (!canSend) return;
    const sent = text.trim();
    if (skipping) daemon.send({ type: "skipAsk", tabId: tab.id, text: sent });
    else sendToTerminal(tab.id, sent);
    // Not crypto.randomUUID(), which a page that isn't a secure context
    // (plain http, as an iPad on Tailscale had) doesn't have: sending threw.
    setPending([...pending, { id: String(++pendingCount.current), text: sent, time: Date.now() }]);
    changeText("");
    // To the bottom, to see it go, from wherever you'd scrolled to.
    atBottom.current = true;
    pinned.current = false;
    scrolledTo.current = 0;
    const element = scroller();
    if (element) element.scrollTop = 0;
  }

  const pendingCount = useRef(0);

  // One taken back before the agent took it in (↑ in the terminal, while
  // it was queued, then erased) never reaches the transcript. Anything it
  // takes starts a turn, so once it's sat still a while, what's still
  // pending isn't coming.
  useEffect(() => {
    if (pending.length === 0 || status === "working" || asking) return;
    const since = Date.now();
    const timer = setTimeout(() => setPending((current) => current.filter((sent) => sent.time > since)), 5000);
    return () => clearTimeout(timer);
  }, [pending.length, status, asking]);

  // ⌃V (or ⌘V with only an image) puts the clipboard's image in Claude's
  // prompt, in the terminal, ahead of what you send from here.
  async function pasteImage() {
    // A device's goes in with what you're writing, as an attachment does.
    const file = DEVICE_SETTINGS ? await clipboardImageFile() : null;
    if (file) return attach([file]);
    const image = !DEVICE_SETTINGS && (await pasteClipboardImage(tab.id));
    setNotice({
      id: (notice?.id ?? 0) + 1,
      text: image ? "Image pasted into Claude's prompt" : "No image on the clipboard",
    });
  }

  // Return is always a newline; ⌘Return sends.
  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Enter" && event.metaKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      send();
    } else if (isPasteImageKey(event)) {
      event.preventDefault();
      void pasteImage();
    } else if (isHideKey(event)) {
      event.preventDefault();
      hide();
    } else if (event.key === "Escape") {
      event.preventDefault();
      leave();
    }
  }

  // Another window's draft, unless you're writing here, where yours goes out next.
  useEffect(
    () =>
      daemon.onDraft((tabId, next) => {
        if (tabId !== tab.id) return;
        const field = composerRef.current?.querySelector("textarea");
        if (field && document.activeElement === field) return;
        setText(next);
        drafts.keep(tab, next);
      }),
    [tab.id],
  );

  const find = useFind(scroller, { onClose: focusComposer, style: { top: (scroller()?.offsetTop ?? 0) + 8 } });
  useEffect(() => onFind([scroller(), composerRef.current], find.show));

  const fileInput = useRef<HTMLInputElement>(null);
  // On a device, a text field may not offer Paste for an image alone.
  const attachMenu = usePopup(() => (
    <PopupMenu>
      <PopupMenuText icon={<ClipboardPaste />} onClick={() => void pasteImage()} children="Paste image" />
      <PopupMenuText icon={<Paperclip />} onClick={() => fileInput.current?.click()} children="Photo or file" />
    </PopupMenu>
  ));
  const dictation = useDictation({
    tabKey: keyOf(tab),
    onText: insert,
    onError: (error) => showToast({ title: "Couldn't dictate", message: error, destructive: true }),
  });

  // A kept dictation, on the daemon's Mac, for transcribing some other way.
  async function saveDictation(kept: KeptDictation) {
    const { saved, error } = await dictation.save(kept);
    if (!saved) return showToast({ title: "Couldn't save the audio", message: error, destructive: true });
    const finder = !DEVICE_SETTINGS && !isRemote();
    showToast({
      title: "Audio saved",
      message: saved,
      action: finder ? "Show in Finder" : "Copy path",
      onActionClick: () => (finder ? daemon.send({ type: "showFolder", path: saved, reveal: true }) : window.miks?.copy(saved)),
      dismissAfter: 8000,
    });
  }

  // Photos and files, typed as their paths on the tab's Mac, as a drop's.
  async function attach(files: File[]) {
    if (files.length === 0) return;
    const attached = await attachedText(files, tab.id, showToast);
    if (attached) insert(attached);
  }

  async function onDrop(event: DragEvent) {
    const dropped = await droppedText(event, tab.id, showToast);
    if (dropped) insert(dropped);
  }

  // Selecting text in a message offers to quote it in your reply.
  function onMouseUp() {
    const selection = window.getSelection();
    const conversation = conversationRef.current;
    const selected = selection?.toString().trim();
    if (!selection || !conversation || !selected || selection.rangeCount === 0) return setQuote(null);
    if (!conversation.contains(selection.anchorNode) || !conversation.contains(selection.focusNode)) return setQuote(null);

    // In the conversation, which it scrolls with.
    const rect = selection.getRangeAt(0).getBoundingClientRect();
    const bounds = conversation.getBoundingClientRect();
    setQuote({
      text: selected,
      top: rect.top - bounds.top - 38,
      left: Math.min(Math.max(rect.left - bounds.left + rect.width / 2 - 52, 8), bounds.width - 124),
    });
  }

  // ⌃Q quotes too, wherever the keyboard is: before the terminal or the
  // composer can take it.
  useEffect(() => {
    if (!quote) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "q" || !event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      event.preventDefault();
      event.stopPropagation();
      addQuote();
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [quote, text]);

  function addQuote() {
    if (!quote) return;
    const quoted = quote.text
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
    setQuote(null);
    window.getSelection()?.removeAllRanges();
    changeText((text ? text.replace(/\n*$/, "\n\n") : "") + quoted + "\n\n");
    focusComposer();
  }

  // Where a jump (⌥↑ or ⌥↓) is scrolling to, until it gets there: pressing
  // again on the way goes on from there, not from wherever the scroll is.
  const jumpingTo = useRef<number | null>(null);

  /** Scrolls to the previous or next of your messages and final replies. */
  function jump(direction: -1 | 1) {
    const element = scroller();
    const conversation = conversationRef.current;
    if (!element || !conversation) return;

    // In scrollTops: 0 at the bottom, negative above.
    const from = jumpingTo.current ?? element.scrollTop;
    const top = element.clientHeight - element.scrollHeight;
    const stops = [...conversation.querySelectorAll<HTMLElement>(":scope > .prompt:not([data-pending]), :scope > .final-reply")]
      // A little above each, so it isn't flush with the top.
      .map((stop) => Math.min(Math.max(scrollTopFor(element, stop, 16), top), 0));
    const next =
      direction > 0 ? (stops.find((stop) => stop > from + 2) ?? 0) : (stops.findLast((stop) => stop < from - 2) ?? top);

    jumpingTo.current = next;
    element.scrollTo({ top: next, behavior: "smooth" });
  }

  // Code's copy buttons, code's menu, and links (which open in the browser).
  function onClick(event: MouseEvent) {
    const target = event.target as HTMLElement;
    if (copyCode(target) || codeMenu.onClick(event)) return;
    const link = target.closest("a");
    if (link?.href) {
      event.preventDefault();
      openLink(link.href, tab.id);
    }
  }

  function placeholder(): string {
    if (!session) return "No agent session";
    if (skipping) return "Answer above, or say something else";
    if (tab.asking) return `${AGENT_NAMES[agentKind]} is asking you above`;
    if (asking) return `${AGENT_NAMES[agentKind]} is asking something in the terminal`;
    if (status === "working") return "Queue a message";
    return "Reply";
  }

  return (
    <>
      <BottomScrollable
        className="scroller"
        data-find="chat"
        onScroll={(event) => {
          // Not hidden (a file showing instead), where it isn't you scrolling.
          if (!event.currentTarget.offsetParent) return;
          const top = event.currentTarget.scrollTop;
          scrollTop.current = top;
          if (Math.abs(top - scrolledTo.current) > 2) pinned.current = false;
          atBottom.current = top > -40;
          if (catchUp && caughtUp()) setCatchUp(false);
        }}
        onScrollEnd={() => (jumpingTo.current = null)}
        // Focusable, so a click in the conversation puts the keyboard here,
        // where / goes to the composer, ⌥↑ and ⌥↓ jump between your messages
        // and replies (↑ and ↓ scroll, as a page's do; ⌥ as in moving by
        // paragraph), and Escape goes back to the terminal.
        tabIndex={-1}
        onKeyDown={(event) => {
          const plain = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
          if (event.key === "/" && plain) {
            event.preventDefault();
            focusComposer();
          } else if (isPasteImageKey(event)) {
            event.preventDefault();
            void pasteImage();
          } else if (isHideKey(event)) {
            event.preventDefault();
            hide();
          } else if ((event.key === "ArrowUp" || event.key === "ArrowDown") && event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
            event.preventDefault();
            jump(event.key === "ArrowUp" ? -1 : 1);
          } else if (event.key === "Escape") {
            event.preventDefault();
            leave();
          }
        }}
        onMouseUp={onMouseUp}
        onMouseDown={() => setQuote(null)}
        onClick={onClick}
        onDragOver={onDragOver}
        onDrop={onDrop}
      >
        <div className="conversation" ref={conversationRef}>
          {chat && !session && (
            <div className="note">Start Claude Code, Codex, Antigravity or Grok in this tab, and its conversation shows up here.</div>
          )}
          {chat && session && chat.entries.length === 0 && <div className="note">Nothing said yet.</div>}
          {items.map((item) =>
            item.kind === "ask" ? (
              <Questions
                key={item.entry.id}
                questions={item.entry.ask.questions}
                answered={item.answered}
                onAnswer={
                  item === openAsk ? (answers) => daemon.send({ type: "answer", tabId: tab.id, ...answers }) : undefined
                }
              />
            ) : item.kind === "tools" ? (
              <ToolCalls key={item.entries[0].id} entries={item.entries} />
            ) : item.kind === "prompt" ? (
              <div key={item.entry.id} className="prompt">
                <Bubble text={item.entry.text} tabId={tab.id} />
              </div>
            ) : item.final ? (
              <Fragment key={item.entry.id}>
                <div className="final-reply">
                  Reply
                  {/* Only where there's a keyboard to press them on. */}
                  {autoFocus() && (
                    <span className="keys" {...tooltip("Jump between messages and replies", { delay: true })}>
                      ⌥↑ ⌥↓
                    </span>
                  )}
                </div>
                <Reply text={item.entry.text} tabId={tab.id} />
              </Fragment>
            ) : (
              <Reply key={item.entry.id} text={item.entry.text} tabId={tab.id} />
            ),
          )}
          {pending.map((sent) => (
            <div key={sent.id} className="prompt" data-pending>
              <Bubble text={sent.text} tabId={tab.id} />
            </div>
          ))}
          {session && status === "working" && <div className="working">Working…</div>}
          {quote && (
            <button
              className="quote"
              style={{ top: quote.top, left: quote.left }}
              // Before the selection goes; and not to the conversation, whose
              // mousedown takes the button away (a click elsewhere) before
              // this click could land, and whose mouseup brings it back.
              onMouseDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onMouseUp={(event) => event.stopPropagation()}
              onClick={addQuote}
            >
              <TextQuote size={14} /> Quote <HotkeyView hotkeys={{ key: "ctrl+q" }} />
            </button>
          )}
        </div>
      </BottomScrollable>
      <button
        className="catch-up"
        data-shown={catchUp}
        // Over the conversation's top, below the panel's tabs if it has them.
        style={{ top: (scroller()?.offsetTop ?? 0) + 10 }}
        tabIndex={catchUp ? 0 : -1}
        aria-hidden={!catchUp}
        onClick={goToReply}
        {...tooltip("Up to the reply", { delay: true })}
      >
        <ChevronUp size={18} />
      </button>
      {find.bar}
      {dictation.kept.length > 0 && (
        <div className="kept-dictations">
          {dictation.kept.map((kept) => (
            <div key={kept.id} className="kept-dictation">
              <Mic size={14} />
              <span className="label">
                Unsent dictation
                {kept.seconds !== undefined && ` · ${formatSeconds(kept.seconds)}`}
                {kept.tabKey !== keyOf(tab) && " (from a closed tab)"}
              </span>
              <button type="button" disabled={dictation.state !== "idle"} onClick={() => void dictation.retry(kept)} {...tooltip("Transcribe it again", { delay: true })}>
                <RotateCw size={14} />
              </button>
              <button type="button" onClick={() => void saveDictation(kept)} {...tooltip("Save the audio on the Mac", { delay: true })}>
                <Download size={14} />
              </button>
              <button type="button" onClick={() => dictation.discard(kept)} {...tooltip("Throw it away", { delay: true })}>
                <X size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
      <form
        className="composer"
        ref={composerRef}
        data-find="chat"
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
        onDragOver={onDragOver}
        onDrop={onDrop}
      >
        <Pill notice={notice} />
        <button
          type="button"
          className="tool attach"
          disabled={!session}
          {...tooltip("Attach files", { delay: true })}
          onClick={(event) => {
            if (DEVICE_SETTINGS && window.isSecureContext) attachMenu.onClick(event);
            else fileInput.current?.click();
          }}
        >
          <Paperclip size={19} />
        </button>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            void attach([...(event.target.files ?? [])]);
            event.target.value = "";
          }}
        />
        {/* While dictating, the waveform shows over the text, which keeps the
            focus (and so the on-screen keyboard). */}
        <div className="field" data-dictating={!!dictation.stream}>
          <TextArea
            value={text}
            onValueChange={changeText}
            onKeyDown={onKeyDown}
            onPaste={(event) => {
              // An image and no text: what Claude takes is the image.
              const { clipboardData } = event;
              const images = clipboardImages(clipboardData);
              if (DEVICE_SETTINGS && images.length > 0) {
                event.preventDefault();
                return void attach(images);
              }
              if (clipboardData.getData("text/plain") || ![...clipboardData.items].some((item) => item.type.startsWith("image/"))) return;
              event.preventDefault();
              void pasteImage();
            }}
            placeholder={placeholder()}
            disabled={!session}
            autoSizing
            minHeight={20}
            maxHeight={240}
            rows={1}
          />
          {dictation.stream && <Waveform stream={dictation.stream} />}
        </div>
        <button
          type="button"
          className="tool dictate"
          data-state={dictation.state}
          disabled={!session || dictation.state === "transcribing"}
          data-unavailable={!!dictation.unavailable}
          {...tooltip(dictation.state === "recording" ? "Stop dictating" : (dictation.unavailable ?? "Dictate"), { delay: true })}
          onClick={dictation.toggle}
        >
          {dictation.state === "transcribing" ? <LoaderCircle size={18} /> : dictation.state === "recording" ? <Square size={11} fill="currentColor" /> : <Mic size={19} />}
        </button>
        {/* Not while dictating: beside the red Stop, Send (or a second Stop,
            Claude's) is one button too many. */}
        {dictation.state !== "idle" ? null : status === "working" && !text ? (
          <button
            type="button"
            className="send"
            {...tooltip("Stop", { delay: true })}
            onClick={() => sendEscape(tab.id)}
            // As Send below: the field keeps focus, so the keyboard stays up.
            onMouseDown={(event) => event.preventDefault()}
            onTouchEnd={(event) => {
              event.preventDefault();
              sendEscape(tab.id);
            }}
          >
            <Square size={12} fill="currentColor" />
          </button>
        ) : (
          <button
            type="submit"
            className="send"
            {...tooltip(skipping ? "Skip the questions and send this" : "Send", { hotkey: "cmd+Enter", delay: true })}
            disabled={!canSend}
            // The field keeps focus, so on a touch screen the keyboard stays
            // up for the next message: a tap would take focus from it first.
            onMouseDown={(event) => event.preventDefault()}
            onTouchEnd={(event) => {
              event.preventDefault();
              composerRef.current?.requestSubmit();
            }}
          >
            <ArrowUp size={16} />
          </button>
        )}
      </form>
    </>
  );
}

/** A dictation's length, as 0:42. */
function formatSeconds(seconds: number): string {
  const whole = Math.max(1, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/** The scrollTop that puts `element` `margin` below the scroller's top. */
function scrollTopFor(scroller: HTMLElement, element: HTMLElement, margin: number): number {
  return scroller.scrollTop + element.getBoundingClientRect().top - scroller.getBoundingClientRect().top - margin;
}

/** The start of the words the conversation ends with (its "Reply" line, if marked), if it does. */
function replyStart(conversation: HTMLElement): HTMLElement | null {
  let start: HTMLElement | null = null;
  for (let child = conversation.lastElementChild; child; child = child.previousElementSibling) {
    if (child.matches(".working, .quote")) continue;
    if (!child.matches(".reply, .final-reply")) break;
    start = child as HTMLElement;
  }
  return start;
}

/** One of your messages, in markdown too, its line breaks as you typed them. A long one (a paste) shows its start, until you ask for more. */
function Bubble({ text, tabId }: { text: string; tabId: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const html = renderMarkdown(text, { breaks: true });
  const viewImage = useImageViewer();

  useLayoutEffect(() => {
    if (ref.current) showChatImages(ref.current, tabId);
  }, [html]);

  // Measured as laid out, and again as the panel's width changes.
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => element.offsetParent && setLong(element.scrollHeight > BUBBLE_LONG);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text]);

  return (
    <div className="bubble" data-clamped={long && !expanded}>
      <div ref={ref} className="text" onClick={viewImage} dangerouslySetInnerHTML={{ __html: html }} />
      {long && (
        <button type="button" className="more" onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}

/** How tall a message of yours shows (about 10 lines), and how tall it can be before it's cut to that. */
const BUBBLE_CLAMPED = 210;
const BUBBLE_LONG = 320;

function Reply({ text, tabId }: { text: string; tabId: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const html = renderMarkdown(text);
  const viewImage = useImageViewer();

  // A copy button on each block of code, and its images.
  useLayoutEffect(() => {
    if (!ref.current) return;
    addCopyButtons(ref.current.querySelectorAll<HTMLPreElement>(":scope > pre"));
    showChatImages(ref.current, tabId);
  }, [html]);

  return <div className="reply" ref={ref} onClick={viewImage} dangerouslySetInnerHTML={{ __html: html }} />;
}

/** A run of tool calls: one line, which opens to a line each, which open to their details. */
function ToolCalls({ entries }: { entries: Extract<ChatEntry, { kind: "tool" }>[] }) {
  const [open, setOpen] = useState(false);
  const [openDetail, setOpenDetail] = useState<string | null>(null);

  const counts = new Map<string, number>();
  for (const entry of entries) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
  const names = [...counts].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join(", ");
  const only = entries.length === 1 ? entries[0] : null;

  return (
    <div className="tools" data-open={open}>
      <button className="tools-line" onClick={() => setOpen(!open)}>
        <ChevronRight size={13} className="chevron" />
        <span className="names">{names}</span>
        {only && !open && <span className="summary">{only.summary}</span>}
      </button>
      {open &&
        entries.map((entry) => (
          <div key={entry.id} className="tool">
            <button
              className="tool-line"
              disabled={!entry.detail}
              onClick={() => setOpenDetail(openDetail === entry.id ? null : entry.id)}
            >
              <span className="name">{entry.name}</span>
              <span className="summary">{entry.summary}</span>
            </button>
            {openDetail === entry.id && entry.detail && <pre className="detail">{entry.detail}</pre>}
          </div>
        ))}
    </div>
  );
}

const StyledChatPanel = styled.div`
  position: relative;
  display: flex;
  flex-flow: column;
  min-height: 0;
  background: ${colors.textBackgroundPanel()};
  color: ${colors.text()};
  font: ${fonts.display({ size: 14, line: "23px" })};
  ${padSafeArea("right", "bottom")}

  /* Whichever isn't showing stays, hidden, so it's as you left it. */
  &:not([data-showing="chat"]) > .scroller,
  &:not([data-showing="chat"]) > .composer,
  &:not([data-showing="chat"]) > .note,
  > .file-view[hidden],
  > .tool-view[hidden] {
    display: none;
  }

  /* A page hidden keeps its size: a webview shrunk to nothing (display:
     none) lays its page out again, at nothing, and back. */
  &:not([data-showing="page"]) > .page-view {
    position: absolute;
    inset: 0;
    visibility: hidden;
    pointer-events: none;
  }

  > .file-view,
  > .tool-view,
  > .page-view {
    flex-grow: 1;
    min-height: 0;
    display: flex;
    flex-flow: column;
  }

  /* Like the conversation, these run to the screen's edge, under the iPhone
     Duo's strip, and keep only what's in them clear of it, by the safe area
     they're given back. */
  > .file-view,
  > .tool-view {
    ${ignoreSafeArea("right")}
    ${provideSafeArea({ right: paddedSafeArea.right() })}
  }

  /* Like the tab bar's tabs, with the showing one's controls at the end. */
  > .switcher {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 7px 10px 7px 12px;
    /* Its line runs to the screen's edge, over the conversation. */
    ${ignoreSafeArea("right")}
    padding-right: ${paddedSafeArea.right("10px")};
    border-bottom: 1px solid ${colors.separator()};

    > .tool-tabs {
      flex-shrink: 0;
      display: flex;
      gap: 2px;

      > button {
        width: 28px;
        height: 26px;
        display: flex;
        align-items: center;
        justify-content: center;
        border: none;
        border-radius: 6px;
        background: none;
        color: ${colors.textSecondary()};
        cursor: pointer;

        &[data-on="true"] {
          background: ${colors.buttonBackgroundGlow()};
          color: ${colors.text()};
        }

        > svg {
          width: 16px;
          height: 16px;
        }
      }
    }

    > .views {
      flex-grow: 1;
      min-width: 0;
      display: flex;
      /* Files enough to run past its end: it scrolls, sideways. */
      overflow-x: auto;
      scrollbar-width: none;
    }

    > .tools {
      flex-shrink: 0;
      display: flex;

      &:empty {
        display: none;
      }
    }
  }

  > .note,
  > .scroller > .conversation > .note {
    padding: 24px;
    color: ${colors.textSecondary()};
    text-align: center;
  }

  /* The conversation scrolls to the screen's edge, under the iPhone Duo's
     strip, with only its messages kept clear of it. */
  > .scroller {
    flex-grow: 1;
    outline: none;
    min-height: 0;
    ${ignoreSafeArea("right")}
  }

  /* Messages' catch-up button: round, floating at the top right. */
  > .catch-up {
    position: absolute;
    right: ${paddedSafeArea.right("12px")};
    z-index: 2;
    width: 34px;
    height: 34px;
    display: flex;
    align-items: center;
    justify-content: center;
    border: 1px solid ${colors.separator()};
    border-radius: 50%;
    background: ${colors.textBackground()};
    color: ${colors.text()};
    box-shadow: 0 2px 8px rgb(0 0 0 / 0.18);
    cursor: pointer;
    opacity: 0;
    transform: scale(0.85);
    pointer-events: none;
    transition:
      opacity 0.2s ease-out,
      transform 0.2s ease-out;

    &[data-shown="true"] {
      opacity: 1;
      transform: none;
      pointer-events: auto;
    }
  }

  > .find-bar {
    right: ${paddedSafeArea.right("12px")};
  }

  &:not([data-showing="chat"]) > .catch-up,
  &:not([data-showing="chat"]) > .find-bar {
    display: none;
  }

  > .scroller > .conversation {
    position: relative;
    padding: 16px 18px 8px;
    padding-right: ${paddedSafeArea.right("18px")};
    display: flex;
    flex-flow: column;
    gap: 14px;

    > * {
      flex-shrink: 0;
    }

    > .prompt {
      display: flex;
      justify-content: flex-end;
      padding-left: 36px;

      &[data-pending] {
        opacity: 0.55;
      }

      > .bubble {
        min-width: 0;
        overflow-wrap: anywhere;
        padding: 8px 12px;
        /* Half a line's bubble (21px and its padding), so one line is a pill, as in Messages. */
        border-radius: 18.5px;
        /* Your own words: no need for the replies' roomier lines. */
        font: ${fonts.display({ size: 14, line: "21px" })};
        background: ${colors.darkBlue()};
        color: ${colors.white()};

        ::selection {
          background: ${colors.white({ alpha: 0.35 })};
        }

        > .text {
          ${chatImagesCSS()}

          .image-standin {
            color: ${colors.white({ alpha: 0.85 })};
            border-color: ${colors.white({ alpha: 0.5 })};
          }
        }
        > .text > *:first-child {
          margin-top: 0;
        }
        > .text > *:last-child {
          margin-bottom: 0;
        }

        &[data-clamped="true"] > .text {
          max-height: ${BUBBLE_CLAMPED}px;
          overflow: hidden;
          mask-image: linear-gradient(to bottom, black 60%, transparent);
        }

        > .more {
          display: block;
          margin: 4px 0 0 auto;
          padding: 0;
          border: none;
          background: none;
          font: ${fonts.displayBold({ size: 13, line: "20px" })};
          color: ${colors.white({ alpha: 0.85 })};
          cursor: pointer;

          &:hover {
            color: ${colors.white()};
          }
        }

        p,
        ul,
        ol,
        blockquote,
        pre,
        table {
          margin: 0 0 8px;
        }

        ul,
        ol {
          padding-left: 20px;
        }

        h1,
        h2,
        h3,
        h4 {
          margin: 10px 0 6px;
          font: ${fonts.displayBold({ size: 15, line: "21px" })};
        }

        a {
          color: inherit;
          text-underline-offset: 2px;
        }

        blockquote {
          padding-left: 10px;
          border-left: 3px solid ${colors.white({ alpha: 0.45 })};
          color: ${colors.white({ alpha: 0.85 })};
        }

        hr {
          border: none;
          border-top: 1px solid ${colors.white({ alpha: 0.35 })};
          margin: 10px 0;
        }

        /* On the blue, white throughout: the replies' code colors are for a light page. */
        code {
          font: ${fonts.displayMono({ size: 12.5, line: "18px" })};
          color: inherit;

          * {
            color: inherit;
          }
        }

        code:not(pre > code) {
          padding: 1px 4px;
          border-radius: 4px;
          background: ${colors.white({ alpha: 0.18 })};
        }

        pre {
          padding: 8px 10px;
          border-radius: 8px;
          background: ${colors.black({ alpha: 0.2 })};
          overflow-x: auto;
          overflow-wrap: normal;
        }

        table {
          border-collapse: collapse;
          display: block;
          overflow-x: auto;
          max-width: 100%;

          th,
          td {
            padding: 3px 8px;
            text-align: left;
            border: 1px solid ${colors.white({ alpha: 0.35 })};
          }
        }
      }
    }

    > .reply {
      overflow-wrap: break-word;
      user-select: text;

      ${markdownCSS()}
      ${chatImagesCSS()}

      /* Code in a message opens a menu (codeMenu.tsx); a link's is the link. */
      code:not(pre > code, a code) {
        cursor: pointer;

        &:hover {
          background: ${colors.textSecondary({ alpha: 0.15 })};
        }
      }
    }

    > .tools {
      margin: -4px 0;
      color: ${colors.textSecondary()};
      font: ${fonts.display({ size: 12, line: "18px" })};

      button {
        display: flex;
        /* The name and its summary are in different fonts: line them up by
           their text, not their boxes. */
        align-items: baseline;
        gap: 6px;
        width: 100%;
        min-width: 0;
        padding: 2px 0;
        border: none;
        background: none;
        color: inherit;
        font: inherit;
        text-align: left;
        cursor: pointer;

        &:disabled {
          cursor: default;
        }
      }

      /* On the first line, should the names wrap. */
      .chevron {
        flex-shrink: 0;
        align-self: flex-start;
        margin-top: 2.5px;
        transition: transform 0.15s;
      }

      &[data-open="true"] .chevron {
        transform: rotate(90deg);
      }

      /* Names wrap, inside one if need be (an MCP tool's has nowhere to
         break): never wider than the panel, or it scrolls sideways. A
         summary gets what's left. */
      .names,
      .name {
        min-width: 0;
        overflow-wrap: anywhere;
        font: ${fonts.displayMedium({ size: 12, line: "18px" })};
      }

      .summary {
        flex: 1 1 0;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font: ${fonts.displayMono({ size: 11.5, line: "18px" })};
      }

      > .tool {
        padding-left: 19px;

        > .detail {
          margin: 2px 0 6px;
          padding: 8px 10px;
          max-height: 300px;
          overflow: auto;
          border-radius: 6px;
          background: ${colors.textBackground()};
          border: 1px solid ${colors.separator()};
          white-space: pre-wrap;
          overflow-wrap: anywhere;
          font: ${fonts.displayMono({ size: 11.5, line: "16px" })};
        }
      }
    }

    /* Where the turn's final reply starts, so you know where to stop
       scrolling up. */
    > .final-reply {
      display: flex;
      align-items: center;
      gap: 8px;
      /* Room above, so it stands out while you scroll. */
      margin: 18px 0 -4px;
      font: ${fonts.displayMedium({ size: 11, line: "14px" })};
      ${accentColor()}

      &::after {
        content: "";
        flex-grow: 1;
        border-top: 1px solid currentColor;
        opacity: 0.4;
      }

      /* After the line, quietly. */
      > .keys {
        order: 1;
        color: ${colors.textSecondary()};
        font: ${fonts.display({ size: 11, line: "14px" })};
        opacity: 0.7;
        cursor: default;
      }
    }

    > .working {
      color: ${colors.textSecondary()};
      font: ${fonts.display({ size: 12, line: "18px" })};
    }

    > .quote {
      position: absolute;
      z-index: 1;
      display: flex;
      align-items: center;
      gap: 5px;
      height: 28px;
      padding: 0 10px;
      border-radius: 14px;
      border: 1px solid ${colors.separator()};
      background: ${colors.textBackground()};
      color: ${colors.text()};
      font: ${fonts.displayMedium({ size: 12, line: "16px" })};
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15);
      cursor: pointer;

      > ${StyledHotkeyView} {
        margin-left: 2px;
        font: ${fonts.displayBold({ size: 11, line: "16px" })};
      }
    }
  }

  > .kept-dictations {
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 6px 12px 0;

    > .kept-dictation {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 2px 4px 2px 12px;
      border-radius: 14px;
      border: 1px solid ${colors.separator()};
      background: ${colors.textBackground()};
      color: ${colors.textSecondary()};
      font: ${fonts.display({ size: 12, line: "16px" })};

      > .label {
        flex-grow: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: ${colors.text()};
      }

      > button {
        flex-shrink: 0;
        width: 26px;
        height: 26px;
        display: flex;
        align-items: center;
        justify-content: center;
        border-radius: 13px;
        border: none;
        background: transparent;
        color: ${colors.textSecondary()};
        cursor: pointer;

        &:hover:not(:disabled) {
          color: ${colors.text()};
        }

        &:disabled {
          opacity: 0.35;
          cursor: default;
        }
      }
    }
  }

  > .composer {
    position: relative;
    flex-shrink: 0;
    display: flex;
    align-items: flex-end;
    gap: 6px;
    margin: 6px 12px 12px;
    padding: 6px 6px 6px 12px;
    border-radius: 16px;
    border: 1px solid ${colors.separator()};
    background: ${colors.textBackground()};

    &:focus-within {
      border-color: ${colors.textSecondary({ alpha: 0.5 })};
    }

    > .field {
      position: relative;
      flex-grow: 1;
      min-width: 0;
      align-self: center;

      &[data-dictating="true"] > ${StyledTextArea} {
        opacity: 0;
      }

      > ${StyledWaveform} {
        position: absolute;
        inset: 0;
        height: auto;
      }
    }

    > .field > ${StyledTextArea} {
      > textarea {
        display: block;
        width: 100%;
        padding: 0;
        border: none;
        outline: none;
        resize: none;
        background: transparent;
        color: ${colors.text()};
        font: ${fonts.display({ size: 14, line: "20px" })};
      }
    }

    > .tool {
      flex-shrink: 0;
      width: 28px;
      height: 28px;
      display: flex;
      align-items: center;
      justify-content: center;
      border-radius: 14px;
      border: none;
      background: transparent;
      color: ${colors.textSecondary()};
      cursor: pointer;

      &:disabled {
        opacity: 0.35;
        cursor: default;
      }

      &.attach {
        /* Sits against the field's own left padding. */
        margin-left: -6px;
      }

      &[data-unavailable="true"] {
        opacity: 0.35;
      }

      &[data-state="recording"] {
        background: #e5484d;
        color: #fff;
        animation: dictating 1.2s ease-in-out infinite;
      }

      &[data-state="transcribing"] > svg {
        animation: spin 0.9s linear infinite;
      }
    }

    @keyframes dictating {
      50% {
        opacity: 0.7;
      }
    }

    @keyframes spin {
      to {
        transform: rotate(360deg);
      }
    }

    > .send {
      flex-shrink: 0;
      width: 28px;
      height: 28px;
      display: flex;
      align-items: center;
      justify-content: center;
      border-radius: 14px;
      border: none;
      background: ${colors.text()};
      color: ${colors.textBackground()};
      cursor: pointer;

      &:disabled {
        opacity: 0.25;
        cursor: default;
      }
    }

    /* Finger-sized, with their icons a size up. */
    ${coarsePointer(`
      align-items: center;

      > .tool,
      > .send {
        width: 40px;
        height: 40px;
        border-radius: 20px;

        > svg {
          width: 22px;
          height: 22px;
        }
      }

      > .tool[data-state="recording"] > svg {
        width: 14px;
        height: 14px;
      }

      /* Filled, it reads bigger than the bare icons beside it at the same size. */
      > .send {
        width: 34px;
        height: 34px;
        border-radius: 17px;
        margin: 3px;

        > svg {
          width: 18px;
          height: 18px;
        }
      }
    `)}
  }
`;
