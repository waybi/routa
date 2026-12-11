import { describe, expect, it } from "vitest";
import { hasSessionConfigPicker } from "../session-config-selects";

describe("hasSessionConfigPicker", () => {
  it("reserves the model slot when the agent advertises a model", () => {
    expect(hasSessionConfigPicker({ configOptions: [{ id: "model" }] })).toBe(true);
  });

  it("reserves it for the opencode `effort` alias too, not only `reasoning_effort`", () => {
    expect(hasSessionConfigPicker({ configOptions: [{ id: "effort" }] })).toBe(true);
    expect(hasSessionConfigPicker({ configOptions: [{ id: "reasoning_effort" }] })).toBe(true);
  });

  it("falls back to the stored model when the agent is unavailable", () => {
    expect(hasSessionConfigPicker({ unavailable: true, fallbackModel: "opencode-go/muse-ember-1.1-free" })).toBe(true);
  });

  it("stays hidden without options or a fallback model", () => {
    expect(hasSessionConfigPicker({})).toBe(false);
    expect(hasSessionConfigPicker({ configOptions: [{ id: "mode" }] })).toBe(false);
  });
});
