import { RefObject, useEffect, useRef } from "react";

export type SwipeDirection = "down" | "up" | "right" | "left";

export type SwipeEnd = {
  /** How far it was dragged, in pixels (only negative with overscroll). */
  offset: number;
  /** How fast it was moving when let go, in pixels per millisecond. */
  velocity: number;
};

export interface UseSwipeOptions {
  /** Whether to listen at all. */
  enabled: boolean;
  direction: SwipeDirection;
  /**
   * Whether a mouse press on this target may start a swipe. Mice don't swipe
   * unless you say so (Storybook, mostly).
   */
  allowMouse?: (e: MouseEvent) => boolean;
  /**
   * Lets it be pulled the other way too, past where it started (onMove's
   * offset goes negative), for a rubber band. It only starts that way where
   * there's nothing under the finger to scroll instead.
   */
  overscroll?: boolean;
  /**
   * Follows two fingers on a trackpad too (horizontal wheel events), as a
   * Mac swipes back and forward. See onWheel below for how it ends.
   */
  wheel?: boolean;
  /** The swipe has begun: the first move went our way. */
  onStart?: () => void;
  /** Where it's been dragged to, at most once a frame (see overscroll). */
  onMove: (offset: number) => void;
  onEnd: (end: SwipeEnd) => void;
}

/**
 * Follows a finger dragging an element down, up, right or left, like a sheet
 * being pulled away or a page being swiped back (or forward), and says where
 * it was let go.
 *
 * Which wins, the swipe or a scroll, is decided once the finger has moved a
 * few pixels (see decideSwipe): clearly our way, with whatever's under the
 * finger already scrolled to that edge (and not in a text field). After that
 * the content can't scroll under the swipe, or the swipe start under a
 * scroll. It takes touch events rather than pointer events, since only a
 * touchmove can stop a scroll.
 */
export function useSwipe(ref: RefObject<HTMLElement | null>, options: UseSwipeOptions) {
  // The latest callbacks, without listening anew on every render.
  const latest = useRef(options);

  useEffect(() => {
    latest.current = options;
  });

  const { enabled, direction, wheel: followsWheel = false } = options;

  useEffect(() => {
    const element = ref.current;
    if (!enabled || !element) return;

    const vertical = direction === "down" || direction === "up";

    type Gesture = {
      identifier: number;
      start: { x: number; y: number };
      scroller: HTMLElement | null;
      state: "pending" | "swiping" | "ignored";
      offset: number;
      frame: number | null;
      // Recent positions, for the speed you let go at.
      samples: { position: number; time: number }[];
    };

    let gesture: Gesture | null = null;

    function begin(target: EventTarget | null, identifier: number, x: number, y: number) {
      const inField = (target as HTMLElement).closest("input, textarea, [contenteditable]");
      gesture = {
        identifier,
        start: { x, y },
        scroller: getScroller(target as HTMLElement, element!, vertical),
        state: inField ? "ignored" : "pending",
        offset: 0,
        frame: null,
        samples: [],
      };
    }

    function move(e: TouchEvent | MouseEvent | WheelEvent, x: number, y: number) {
      if (!gesture || gesture.state === "ignored") return;

      const along =
        direction === "down"
          ? y - gesture.start.y
          : direction === "up"
            ? gesture.start.y - y
            : direction === "right"
              ? x - gesture.start.x
              : gesture.start.x - x;
      const across = vertical ? x - gesture.start.x : y - gesture.start.y;

      if (gesture.state === "pending") {
        // Something inside us is already swiping with this touch (a row in a
        // list, say), and stopped it from scrolling: it's theirs.
        if (e.defaultPrevented) {
          gesture.state = "ignored";
          return;
        }

        const decision = decideSwipe({
          along,
          across,
          atEdge: isScrolledToEdge(gesture.scroller, direction),
          canPullBack: !!latest.current.overscroll && !gesture.scroller,
        });
        // Not far enough to tell yet: leave the touch alone, so a tap stays a tap.
        if (decision === "undecided") return;
        if (decision === "ignore") {
          gesture.state = "ignored";
          return;
        }
        gesture.state = "swiping";
        latest.current.onStart?.();
      }

      // Keeps the content from scrolling (or rubber-banding) along with us.
      e.preventDefault();

      gesture.offset = latest.current.overscroll ? along : Math.max(along, 0);

      // Touches can come faster than frames; draw only the latest.
      if (gesture.frame == null) {
        const swiping = gesture;
        swiping.frame = requestAnimationFrame(() => {
          swiping.frame = null;
          if (gesture === swiping) latest.current.onMove(swiping.offset);
        });
      }

      const time = e.timeStamp;
      // Measured along the swipe, so speed comes out positive going its way.
      const position =
        direction === "down" ? y : direction === "up" ? -y : direction === "right" ? x : -x;
      gesture.samples = [
        ...gesture.samples.filter((sample) => time - sample.time < 100),
        { position, time },
      ];
    }

    // `at`: when it was let go, if that may be a while after the last move
    // (fingers held still, then lifted), which means it was let go at rest.
    function end(at?: number) {
      const ended = gesture;
      gesture = null;
      if (ended?.frame != null) cancelAnimationFrame(ended.frame);
      if (ended?.state !== "swiping") return;

      const [first, last] = [ended.samples[0], ended.samples.at(-1)];
      const still = at != null && !!last && at - last.time > STILL_AFTER;
      const velocity =
        !still && first && last && last.time > first.time
          ? (last.position - first.position) / (last.time - first.time)
          : 0;

      latest.current.onEnd({ offset: ended.offset, velocity });
    }

    function onTouchStart(e: TouchEvent) {
      if (e.touches.length > 1) {
        gesture = null;
        return;
      }
      const touch = e.changedTouches[0];
      begin(e.target, touch.identifier, touch.clientX, touch.clientY);
    }

    function onTouchMove(e: TouchEvent) {
      if (!gesture) return;
      const touch = [...e.changedTouches].find((t) => t.identifier === gesture!.identifier);
      if (touch) move(e, touch.clientX, touch.clientY);
    }

    function onTouchEnd(e: TouchEvent) {
      if (gesture && [...e.changedTouches].some((t) => t.identifier === gesture!.identifier)) {
        end();
      }
    }

    function onMouseDown(e: MouseEvent) {
      if (e.button !== 0 || !latest.current.allowMouse?.(e)) return;

      begin(e.target, 0, e.clientX, e.clientY);

      function onMouseMove(e: MouseEvent) {
        move(e, e.clientX, e.clientY);
      }

      function onMouseUp() {
        window.removeEventListener("mousemove", onMouseMove);
        window.removeEventListener("mouseup", onMouseUp);
        end();
      }

      window.addEventListener("mousemove", onMouseMove);
      window.addEventListener("mouseup", onMouseUp);
    }

    // Two fingers on a trackpad arrive as wheel events, with no touch down
    // or up: the swipe is where their deltas add up to, as if a finger had
    // moved that far. The momentum macOS adds after the fingers lift comes as
    // more of them, so the deltas alone can't say when it was let go. A host
    // that can tells us (the Mac app's TrackpadPlugin: see
    // listenForTrackpadPhases), and then the swipe follows the fingers for as
    // long as they're down, is decided the moment they lift, and the coasting
    // after is swallowed, as with a touch. Elsewhere (an iPad's trackpad) it
    // ends once the deltas stop for a moment, momentum and all.
    let wheel: { x: number; y: number; timer?: ReturnType<typeof setTimeout> } | null = null;
    // After a swipe the fingers let go of: what's still coming is its momentum.
    let coasting = false;
    // A swipe that's finishing (sliding off, or settling back) isn't
    // grabbed again by fingers that carry on after it ended.
    let wheelSwipeEnded = -Infinity;

    function endWheel(at?: number) {
      if (!wheel) return;
      clearTimeout(wheel.timer);
      wheel = null;
      if (gesture?.state === "swiping") {
        wheelSwipeEnded = performance.now();
        coasting = true;
      }
      end(at);
    }

    function onWheel(e: WheelEvent) {
      // A pinch (ctrlKey) is a zoom, not a swipe.
      if (e.ctrlKey) return;

      const phase = getTrackpadPhase();
      if (phase && phase !== "began") {
        // Fingers are off: momentum, or the tail of a swipe already let go.
        if (coasting) e.preventDefault();
        return;
      }

      if (!wheel) {
        begin(e.target, -1, 0, 0);
        if (gesture && e.timeStamp - wheelSwipeEnded < WHEEL_SETTLE) gesture.state = "ignored";
        wheel = { x: 0, y: 0 };
      }

      const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? element!.clientHeight : 1;
      // With natural scrolling (the Mac's default) content follows the
      // fingers, so a delta is the opposite of where they went. WebKit says
      // when it's off; elsewhere, assume it's on.
      const natural = (e as { webkitDirectionInvertedFromDevice?: boolean })
        .webkitDirectionInvertedFromDevice !== false;
      const sign = natural ? -1 : 1;
      wheel.x += sign * e.deltaX * scale;
      wheel.y += sign * e.deltaY * scale;
      move(e, wheel.x, wheel.y);

      // Told when they lift, it waits for that, however long they rest.
      if (phase) return;
      clearTimeout(wheel.timer);
      wheel.timer = setTimeout(endWheel, WHEEL_QUIET);
    }

    function onTrackpadPhase(phase: TrackpadPhase) {
      if (phase === "began") {
        coasting = false;
        // Lifted without our hearing, somehow: that one's over.
        endWheel(performance.now());
      } else if (phase === "ended") {
        endWheel(performance.now());
      }
    }

    const stopListening = followsWheel ? listenForTrackpadPhases(onTrackpadPhase) : null;

    // The touchmove listener is in place before any touch starts, and not
    // passive: WebKit decides whether a touch can be kept from scrolling by
    // the listeners there when it begins, so one added once the touch has
    // started comes too late, and the content scrolls under the swipe.
    element.addEventListener("touchstart", onTouchStart, { passive: true });
    element.addEventListener("touchmove", onTouchMove, { passive: false });
    element.addEventListener("touchend", onTouchEnd);
    element.addEventListener("touchcancel", onTouchEnd);
    element.addEventListener("mousedown", onMouseDown);
    // Not passive, so a swipe can keep the page from scrolling along with it.
    if (followsWheel) element.addEventListener("wheel", onWheel, { passive: false });

    return () => {
      element.removeEventListener("touchstart", onTouchStart);
      element.removeEventListener("touchmove", onTouchMove);
      element.removeEventListener("touchend", onTouchEnd);
      element.removeEventListener("touchcancel", onTouchEnd);
      element.removeEventListener("mousedown", onMouseDown);
      element.removeEventListener("wheel", onWheel);
      stopListening?.();
      if (wheel) clearTimeout(wheel.timer);
    };
  }, [enabled, direction, followsWheel]);
}

/**
 * How long wheel events stop for (ms) before a trackpad swipe is over. Long
 * enough to bridge a frame or two dropped mid-swipe, short enough that a
 * swipe let go without momentum doesn't hang there.
 */
const WHEEL_QUIET = 120;

/** How long (ms) after a trackpad swipe ends before another can start. */
const WHEEL_SETTLE = 400;

/** Held this long (ms) without moving before it's let go, it was let go at rest. */
const STILL_AFTER = 60;

export type TrackpadPhase = "began" | "ended" | "momentum";

// The latest phase a host has told us, or null where none does.
let trackpadPhase: TrackpadPhase | null = null;
const trackpadListeners = new Set<(phase: TrackpadPhase) => void>();

/** Where the fingers are on the trackpad, if the host says (see onWheel). */
function getTrackpadPhase(): TrackpadPhase | null {
  return trackpadPhase;
}

/**
 * Hears the host say when fingers touch the trackpad ("began") and leave it
 * ("ended"), and when its momentum starts ("momentum"). Only the Mac app
 * does, through its TrackpadPlugin, as `trackpad_onPhase`.
 */
function listenForTrackpadPhases(listener: (phase: TrackpadPhase) => void): () => void {
  const host = window as { trackpad_onPhase?: (phase: TrackpadPhase) => void };
  host.trackpad_onPhase ??= (phase) => {
    trackpadPhase = phase;
    for (const each of trackpadListeners) each(phase);
  };
  trackpadListeners.add(listener);
  return () => trackpadListeners.delete(listener);
}

/** How far a finger moves before a swipe or a scroll is told apart, in pixels. */
const SWIPE_SLOP = 6;

/**
 * Whether a touch that has moved `along` the swipe's way (negative: back
 * against it) and `across` it is a swipe. Decided only once it has moved
 * SWIPE_SLOP, since the first few pixels of a scroll or a tap often drift
 * sideways: deciding on the first one turned taps that wobbled a pixel into
 * swipes (and iOS drops a tap whose touchmove was stopped) and stole
 * scrolls that began with a sideways twitch. A swipe has to go clearly its
 * way, twice as far along as across. `atEdge`: whatever's under the finger
 * can't scroll that way any further. `canPullBack`: a backward pull is
 * allowed (overscroll, with nothing there to scroll instead).
 */
export function decideSwipe({
  along,
  across,
  atEdge,
  canPullBack,
}: {
  along: number;
  across: number;
  atEdge: boolean;
  canPullBack: boolean;
}): "undecided" | "swipe" | "ignore" {
  if (Math.hypot(along, across) < SWIPE_SLOP) return "undecided";
  if (Math.abs(along) < Math.abs(across) * 2) return "ignore";
  return along > 0 ? (atEdge ? "swipe" : "ignore") : canPullBack ? "swipe" : "ignore";
}

/**
 * Whether there's nothing left to scroll the way a swipe would pull: at the
 * top for one down, the bottom for one up, the left for one right, the right
 * for one left.
 */
function isScrolledToEdge(scroller: HTMLElement | null, direction: SwipeDirection): boolean {
  if (!scroller) return true;
  if (direction === "down" || direction === "up") {
    // How far down from the top it's scrolled. A list kept to the bottom
    // (column-reverse, like BottomScrollable) counts scrollTop up from its
    // bottom instead, as zero or less.
    const most = scroller.scrollHeight - scroller.clientHeight;
    const reversed = getComputedStyle(scroller).flexDirection === "column-reverse";
    const fromTop = reversed ? most + scroller.scrollTop : scroller.scrollTop;
    return direction === "down" ? fromTop <= 1 : fromTop >= most - 1;
  }
  if (direction === "right") return scroller.scrollLeft <= 0;
  return scroller.scrollLeft >= scroller.scrollWidth - scroller.clientWidth - 1;
}

/** The nearest element from `target` up to `root` that scrolls on the axis. */
function getScroller(
  target: HTMLElement,
  root: HTMLElement,
  vertical: boolean,
): HTMLElement | null {
  for (
    let element: HTMLElement | null = target;
    element && element !== root;
    element = element.parentElement
  ) {
    const style = getComputedStyle(element);
    const overflow = vertical ? style.overflowY : style.overflowX;
    const scrolls = vertical
      ? element.scrollHeight > element.clientHeight + 1
      : element.scrollWidth > element.clientWidth + 1;
    if ((overflow === "auto" || overflow === "scroll") && scrolls) return element;
  }
  return null;
}

/**
 * How far something pulled `distance` past its limit shows, as on iOS: about
 * half as far to begin with, resisting more the further it goes, and never
 * past `limit`.
 */
export function rubberBand(distance: number, limit: number): number {
  return limit * (1 - 1 / ((distance * 0.55) / limit + 1));
}

/**
 * How to finish a swipe let go at `velocity` (px/ms, its way) with `distance`
 * (px) still to go: about as long as that takes at that speed, easing out
 * from exactly it. So a harder flick carries on faster, as on iOS, rather
 * than every release becoming the same canned animation.
 */
export function getSwipeFinish(
  distance: number,
  velocity: number,
  { min = 150, max = 600 }: { min?: number; max?: number } = {},
): { duration: number; easing: string } {
  // An ease-out that starts this many times as steep as a straight line:
  // enough to slow to a stop, little enough to carry the flick most of the
  // way, so typical flicks (1–5 px/ms) come out noticeably different.
  const steepness = 1.8;
  const speed = Math.max(velocity, 0.01);
  const remaining = Math.max(distance, 1);
  const duration = Math.min(Math.max((steepness * remaining) / speed, min), max);

  // A curve's starting steepness is its first control point's y over x. Match
  // the finger: speed over the average speed of the whole move (capped at 1,
  // the most a curve can do without overshooting).
  const x1 = 0.25;
  const y1 = Math.min((x1 * speed * duration) / remaining, 1);

  return { duration, easing: `cubic-bezier(${x1}, ${y1.toFixed(3)}, 0.4, 1)` };
}
