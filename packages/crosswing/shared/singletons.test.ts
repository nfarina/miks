import { expect, test } from "vitest";

// Packages that break when the app bundles two copies of them, which a range
// upgrade does whenever it raises one dependent's requirement past what the
// others resolved to. CodeMirror's extensions register with the copy of
// @codemirror/view or /state they import, and an editor from the other copy
// ignores them without a word: no highlighting, no keymaps (search).
const SINGLETONS = [
  /^@codemirror\//,
  /^@lezer\//,
  /^prosemirror-/,
  /^@tiptap\//,
  /^@?lexical(\/|$)/,
  /^react$/,
  /^react-dom$/,
  /^styled-components$/,
  /^yjs$/,
  /^@xterm\//,
];

// The project's lockfile, through Vite (root-relative), so this needs no Node
// types. Projects without a yarn.lock skip the check.
const lockfile = Object.values(
  import.meta.glob<string>("/yarn.lock", {
    query: "?raw",
    import: "default",
    eager: true,
  }),
)[0];

test.skipIf(!lockfile)("singleton packages resolve to one version", () => {
  const versions = new Map<string, Set<string>>();

  // Entries look like `"name@npm:^1.0.0, name@npm:^1.2.0":\n  version: 1.2.3`.
  for (const [, key, version] of lockfile.matchAll(
    /^"?([^\n]+?)"?:\n {2}version: "?([^\s"]+)/gm,
  )) {
    if (key.includes("@workspace:")) continue;
    const name = key.match(/^(@?[^@]+)@/)?.[1];
    if (!name || !SINGLETONS.some((re) => re.test(name))) continue;
    if (!versions.has(name)) versions.set(name, new Set());
    versions.get(name)!.add(version);
  }

  const duplicated = [...versions]
    .filter(([, found]) => found.size > 1)
    .map(([name, found]) => `${name}: ${[...found].join(", ")}`);

  expect(
    duplicated,
    "Duplicated in yarn.lock; run `yarn dedupe <name>` (or raise the older requirement)",
  ).toEqual([]);
});
