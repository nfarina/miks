import { expect, test } from "vitest";
import { share } from "./share";

const state = () => ({
  active: "a",
  tabs: [
    { id: "1", title: "One", agent: { status: "idle" } as { status: string } | null },
    { id: "2", title: "Two", agent: null },
  ],
  names: ["x", "y"],
});

test("the same again is the one before", () => {
  const prev = state();
  expect(share(prev, state())).toBe(prev);
});

test("only what changed is new", () => {
  const prev = state();
  const next = state();
  next.tabs[0].agent = { status: "working" };
  const shared = share(prev, next);
  expect(shared).toEqual(next);
  expect(shared.tabs).not.toBe(prev.tabs);
  expect(shared.tabs[0]).not.toBe(prev.tabs[0]);
  expect(shared.tabs[1]).toBe(prev.tabs[1]);
  expect(shared.names).toBe(prev.names);
});

test("items moved, added and removed keep their own", () => {
  const prev = state();
  const next = { ...state(), tabs: [{ id: "3", title: "Three", agent: null }, ...state().tabs.reverse()] };
  const shared = share(prev, next);
  expect(shared).toEqual(next);
  expect(shared.tabs[1]).toBe(prev.tabs[1]);
  expect(shared.tabs[2]).toBe(prev.tabs[0]);
  expect(share(prev, { ...state(), tabs: state().tabs.slice(0, 1) }).tabs).toHaveLength(1);
});

test("keys that went or came, and nothing before", () => {
  expect(share({ a: 1, b: 2 }, { a: 1 })).toEqual({ a: 1 });
  expect(share({ a: 1 }, { b: undefined })).toEqual({ b: undefined });
  expect(share(null, { a: [1] })).toEqual({ a: [1] });
  expect(share({ a: [1] }, { a: null })).toEqual({ a: null });
});
