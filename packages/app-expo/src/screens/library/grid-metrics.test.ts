import { describe, expect, it } from "vitest";
import { getLibraryGridMetrics } from "./grid-metrics";

describe("library grid sizing", () => {
  it("shrinks covers after folding and restores them when unfolded", () => {
    const folded = getLibraryGridMetrics(360);
    const unfolded = getLibraryGridMetrics(700);
    expect(folded).toEqual({ columnCount: 3, gap: 12, itemWidth: 112 });
    expect(unfolded).toEqual({ columnCount: 4, gap: 16, itemWidth: 163 });
    expect(getLibraryGridMetrics(360)).toEqual(folded);
  });
  it("never makes cards wider than their grid", () => {
    for (const width of [300, 551, 552, 899, 900, 1260]) {
      const { columnCount, gap, itemWidth } = getLibraryGridMetrics(width);
      expect(itemWidth * columnCount + gap * (columnCount - 1)).toBeLessThanOrEqual(width);
    }
  });
});
