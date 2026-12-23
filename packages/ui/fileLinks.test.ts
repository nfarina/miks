import { expect, test } from "vitest";
import { lineOfLink, pathOfLink, withoutFileScheme } from "./fileLinks";

test("a file: address is the path it's for", () => {
  expect(withoutFileScheme("file:///Users/me/floor-3.md")).toBe("/Users/me/floor-3.md");
  expect(withoutFileScheme("file://localhost/Users/me/a%20b.ts#L12")).toBe("/Users/me/a%20b.ts#L12");
  expect(withoutFileScheme("file:/Users/me/a.ts")).toBe("/Users/me/a.ts");
});

test("never another host, nor a web address", () => {
  expect(withoutFileScheme("file://server/share/a.ts")).toBe("file://server/share/a.ts");
  expect(withoutFileScheme("file:////evil.com/a")).toBe("/evil.com/a");
  expect(withoutFileScheme("https://example.com/file:///a")).toBe("https://example.com/file:///a");
  expect(withoutFileScheme("./src/a.ts")).toBe("./src/a.ts");
});

test("a link's path and line", () => {
  expect(pathOfLink("/Users/me/a%20b.ts#L12-L20")).toBe("/Users/me/a b.ts");
  expect(pathOfLink("https://example.com/a.ts")).toBeNull();
  expect(pathOfLink("#L12")).toBeNull();
  expect(lineOfLink("/a.ts#L12-L20")).toBe(12);
  expect(lineOfLink("/a.ts#L7")).toBe(7);
  expect(lineOfLink("/a.md#Links")).toBeNull();
  expect(lineOfLink("/a.ts")).toBeNull();
});
