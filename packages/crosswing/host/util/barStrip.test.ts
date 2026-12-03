import { describe, expect, test } from "vitest";
import {
  duoClosedPortraitLayout,
  iPhoneLandscapeLayout,
  iPhonePortraitLayout,
} from "../mocks/layouts.js";
import { reserveSafeArea } from "./barStrip.js";

const none = { top: "0px", right: "0px", bottom: "0px", left: "0px" };

describe("reserveSafeArea", () => {
  test("keeps a portrait phone's side insets at zero", () => {
    expect(reserveSafeArea(none, iPhonePortraitLayout)).toEqual(none);
  });

  test("uses the landscape notch, which sits on the left and right", () => {
    expect(reserveSafeArea(none, iPhoneLandscapeLayout)).toEqual({
      ...none,
      left: "max(0px, 62px)",
      right: "max(0px, 62px)",
    });
  });

  test("uses the Duo outer display's side cameras along with the top and bottom", () => {
    expect(reserveSafeArea(none, duoClosedPortraitLayout).right).toBe("max(0px, 84px)");
    expect(reserveSafeArea(none, duoClosedPortraitLayout).left).toBe("0px");
  });
});
