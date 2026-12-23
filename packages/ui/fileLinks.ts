// Links to files in an agent's markdown. Codex writes a path
// (`./src/a.ts`), Antigravity a `file:` address, with lines
// (`file:///Users/me/a.ts#L12-L20`), all on the tab's Mac.

/**
 * A `file:` address as the path it's for, still escaped and with its `#…`,
 * which sanitizing keeps where it takes `file:` out. Anything else as it is,
 * another host's included.
 */
export function withoutFileScheme(href: string): string {
  // One slash however many it has: `//host` would be a web address.
  return href.replace(/^file:(?:\/\/localhost)?(?:\/{3,}|\/(?!\/))/i, "/");
}

/**
 * The path a link's `href` is, as written, if it's one: no scheme (web
 * addresses, `mailto:`), no other host (`//…`), and not within the message
 * (`#…`). Escapes undone (`my%20scan.png`), as the file's name has none.
 */
export function pathOfLink(href: string): string | null {
  if (!href || href.startsWith("#") || href.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(href)) return null;
  const path = href.split("#")[0];
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** The line a link's to, as GitHub writes it: `#L12`, or the first of `#L12-L20`. */
export function lineOfLink(href: string): number | null {
  const line = Number(/#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i.exec(href)?.[1]);
  return line > 0 ? line : null;
}
