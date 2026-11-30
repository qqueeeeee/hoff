import React from "react";
import { Platform, type StyleProp, View, type ViewStyle } from "react-native";
import { BlurView } from "expo-blur";

/**
 * Frosted surface on iOS; a solid near-black surface on Android, where expo-blur doesn't blur and
 * just renders see-through (content behind banners and the composer showed through).
 */
export function Glass({
  intensity = 50,
  solid = "#121211",
  style,
  children,
}: {
  intensity?: number;
  /** Android background colour. */
  solid?: string;
  style?: StyleProp<ViewStyle>;
  children?: React.ReactNode;
}) {
  if (Platform.OS === "android") {
    return <View style={[style, { backgroundColor: solid }]}>{children}</View>;
  }
  return (
    <BlurView intensity={intensity} tint="dark" style={style}>
      {children}
    </BlurView>
  );
}
