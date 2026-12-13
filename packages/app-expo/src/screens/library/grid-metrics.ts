/** Compute the grid from its measured container, not cached window dimensions. */
export function getLibraryGridMetrics(width: number) {
  const columnCount = width >= 900 ? 5 : width >= 552 ? 4 : 3;
  const gap = columnCount > 3 ? 16 : 12;
  return {
    columnCount,
    gap,
    itemWidth: Math.max(0, Math.floor((width - gap * (columnCount - 1)) / columnCount)),
  };
}
