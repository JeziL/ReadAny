import { describe, expect, it } from "vitest";
import { getInputMinHeight } from "./input-metrics";

describe("Android input metrics", () => {
  it("leaves room for scaled text, vertical padding and borders", () => {
    expect(
      getInputMinHeight({
        fontSize: 14,
        fontScale: 1.5,
        paddingTop: 8,
        paddingBottom: 8,
        borderWidth: 1,
      }),
    ).toBe(48);
  });
  it("accounts for a taller explicit line height", () => {
    expect(
      getInputMinHeight({
        fontSize: 14,
        fontScale: 1,
        lineHeight: 28,
        paddingTop: 0,
        paddingBottom: 0,
        borderWidth: 0,
      }),
    ).toBe(28);
  });
});
