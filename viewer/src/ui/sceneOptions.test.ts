import { describe, expect, it } from "vitest";
import view from "./BrainView.svelte?raw";
import { SCENE_OPTIONS } from "./sceneOptions";

describe("the crosshair", () => {
  // NiiVue reads the width in canvas pixels: below one, lines drop out of the slices.
  it("is at least a pixel wide, and no volume changes that", () => {
    expect(SCENE_OPTIONS.crosshairWidth).toBeGreaterThanOrEqual(1);
    expect(view).toContain("...SCENE_OPTIONS");
    expect(view).not.toContain("crosshairWidth");
  });
});
