// A click on code in a message (`like/this`) offers what it could be:
// copying it, and if it's a path on the tab's Mac (where the shell is, or
// somewhere in its repo by how it ends, or a file to be made in a folder
// that's there), opening it (a file in the panel, a folder in Finder) and
// showing it in Files and Finder; if a web address, opening that. A link to
// a path (`[fit-ring.3mf](./lunch-lid/fit-ring.3mf)`, as Codex writes them)
// gets the same, where the page would make it an address on its own origin.
import { PopupMenu, PopupMenuText } from "crosswing/components/PopupMenu";
import { usePopup } from "crosswing/modals/popup/usePopup";
import { AppWindow, Copy, ExternalLink, FilePlus, FileText, FolderOpen, FolderSearch, FolderTree } from "lucide-react";
import { type MouseEvent } from "react";
import { revealInFiles } from "./ChatPanel";
import { daemon, type FoundPath, isRemote } from "./daemon";
import { openLink } from "./links";
import { DEVICE_SETTINGS } from "./settings";

/** How long the menu waits on the daemon to say whether it's a path, before showing without (a big repo's listing takes a while). */
const LOOKUP_MS = 1500;

export function useCodeMenu(tabId: string): { onClick: (event: MouseEvent) => boolean } {
  const menu = usePopup((code: string, found: FoundPath, link: boolean) => {
    // Finder only where Finder is: a Miks window on this Mac.
    const finder = !DEVICE_SETTINGS && !isRemote();
    const openPath = finder ? window.miks?.openPath : undefined;
    return (
      <PopupMenu>
        {isWebAddress(code) && <PopupMenuText icon={<ExternalLink />} onClick={() => openLink(code, tabId)} children="Open link" />}
        {found && !found.folder && !found.missing && openPath && (
          <PopupMenuText icon={<AppWindow />} onClick={() => openPath(found.path)} children="Open" />
        )}
        {found && !found.folder && (
          <PopupMenuText
            icon={found.missing ? <FilePlus /> : <FileText />}
            onClick={() => daemon.send({ type: "openFile", tabId, path: found.path })}
            children={found.missing ? "Create in Miks" : "Open in Miks"}
          />
        )}
        {found?.folder && finder && (
          <PopupMenuText
            icon={<FolderOpen />}
            onClick={() => daemon.send({ type: "showFolder", path: found.path })}
            children="Open in Finder"
          />
        )}
        {found && (
          <PopupMenuText
            icon={<FolderTree />}
            // One to be made: the folder it'll be in.
            onClick={() => revealInFiles(tabId, found.missing ? parentOf(found.path) : found.path)}
            children="Reveal in Files"
          />
        )}
        {found && finder && daemon.speaks(18) && (
          <PopupMenuText
            icon={<FolderSearch />}
            onClick={() => daemon.send({ type: "showFolder", path: found.missing ? parentOf(found.path) : found.path, reveal: true })}
            children="Reveal in Finder"
          />
        )}
        {link ? (
          <PopupMenuText icon={<Copy />} onClick={() => window.miks?.copy(found?.path ?? code)} children="Copy path" />
        ) : (
          <PopupMenuText icon={<Copy />} onClick={() => window.miks?.copy(code)} children="Copy" />
        )}
      </PopupMenu>
    );
  });

  /** For a click in a message: whether it was on code or a link to a path, which it then takes. */
  function onClick(event: MouseEvent): boolean {
    const target = event.target as HTMLElement;
    const anchor = target.closest("a");
    const href = anchor?.getAttribute("href");
    const linkPath = href ? pathOfLink(href) : null;
    // Code blocks have their Copy button; code in a link is the link's.
    const element = linkPath ? anchor! : target.closest("code");
    if (!element || (!linkPath && element.closest("pre, a"))) return false;
    if (linkPath) event.preventDefault();
    // A click that ended selecting some of it.
    if (!window.getSelection()?.isCollapsed) return true;
    if (menu.visible) {
      menu.hide();
      return true;
    }

    const code = linkPath ?? element.textContent ?? "";
    const ref = { current: element };
    void lookUp(tabId, code, !!linkPath).then((found) => {
      // Gone from the page (the conversation moved on) while it looked.
      if (element.isConnected) menu.show(ref, code, found, !!linkPath);
    });
    return true;
  }

  return { onClick };
}

/** The path code (or a link) is on the tab's Mac, if it could be one and is there. A link's may have spaces. */
function lookUp(tabId: string, code: string, link = false): Promise<FoundPath> {
  const text = code.trim();
  if (!text || text.length > 1024 || (!link && /\s/.test(text)) || isWebAddress(text)) return Promise.resolve(null);
  const timeout = new Promise<FoundPath>((resolve) => setTimeout(() => resolve(null), LOOKUP_MS));
  return Promise.race([daemon.findPaths(tabId, [text], { search: true }).then(([found]) => found ?? null), timeout]);
}

/**
 * The path a link's `href` is, as written, if it's one: no scheme (web
 * addresses, `mailto:`), no other host (`//…`), and not within the message
 * (`#…`). Escapes undone (`my%20scan.png`), as the file's name has none.
 */
function pathOfLink(href: string): string | null {
  if (!href || href.startsWith("#") || href.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(href)) return null;
  const path = href.split("#")[0];
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

const isWebAddress = (text: string) => /^https?:\/\/\S+$/.test(text.trim());
