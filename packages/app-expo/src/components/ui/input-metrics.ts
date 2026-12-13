/** Minimum Android input height in layout points, including scaled glyphs and padding. */
export function getInputMinHeight({
  fontSize,
  fontScale,
  lineHeight,
  paddingTop,
  paddingBottom,
  borderWidth,
}: {
  fontSize: number;
  fontScale: number;
  lineHeight?: number;
  paddingTop: number;
  paddingBottom: number;
  borderWidth: number;
}): number {
  const textHeight = Math.max(fontSize * 1.4, lineHeight ?? 0) * fontScale;
  return Math.ceil(textHeight + paddingTop + paddingBottom + borderWidth * 2);
}
