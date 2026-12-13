import { forwardRef } from "react";
import {
  TextInput as NativeTextInput,
  Platform,
  StyleSheet,
  type TextInputProps,
  useWindowDimensions,
} from "react-native";
import { getInputMinHeight } from "./input-metrics";

// Keep native refs (focus, blur and selection APIs) usable by all callers.
export type TextInput = NativeTextInput;

export const TextInput = forwardRef<NativeTextInput, TextInputProps>(function TextInput(
  { style, allowFontScaling, maxFontSizeMultiplier, ...props },
  ref,
) {
  const { fontScale } = useWindowDimensions();
  if (Platform.OS !== "android") {
    return (
      <NativeTextInput
        ref={ref}
        style={style}
        allowFontScaling={allowFontScaling}
        maxFontSizeMultiplier={maxFontSizeMultiplier}
        {...props}
      />
    );
  }

  const flat = StyleSheet.flatten(style) || {};
  const effectiveScale =
    allowFontScaling === false
      ? 1
      : maxFontSizeMultiplier && maxFontSizeMultiplier > 0
        ? Math.min(fontScale, maxFontSizeMultiplier)
        : fontScale;
  const padding = typeof flat.padding === "number" ? flat.padding : 0;
  const verticalPadding = typeof flat.paddingVertical === "number" ? flat.paddingVertical : padding;
  const minHeight = getInputMinHeight({
    fontSize: flat.fontSize ?? 14,
    fontScale: effectiveScale,
    lineHeight: flat.lineHeight,
    paddingTop: typeof flat.paddingTop === "number" ? flat.paddingTop : verticalPadding,
    paddingBottom: typeof flat.paddingBottom === "number" ? flat.paddingBottom : verticalPadding,
    borderWidth: flat.borderWidth ?? 0,
  });
  const height = typeof flat.height === "number" ? Math.max(flat.height, minHeight) : undefined;
  const minStyleHeight = typeof flat.minHeight === "number" ? flat.minHeight : 0;

  return (
    <NativeTextInput
      ref={ref}
      {...props}
      allowFontScaling={allowFontScaling}
      maxFontSizeMultiplier={maxFontSizeMultiplier}
      style={[
        { paddingVertical: 0 },
        style,
        { minHeight: Math.max(minStyleHeight, minHeight), ...(height == null ? {} : { height }) },
      ]}
    />
  );
});
