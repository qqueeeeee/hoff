import React, { useEffect, useRef } from "react";
import { Animated, Platform, StyleSheet, Text, View } from "react-native";
import { BlurView } from "expo-blur";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { PALETTE } from "../theme";

interface DynamicPillToastProps {
  visible: boolean;
  tag: string;
  message: string;
  dotColor: string;
}

export function DynamicPillToast({
  visible,
  tag,
  message,
  dotColor,
}: DynamicPillToastProps) {
  const insets = useSafeAreaInsets();
  const translateY = useRef(new Animated.Value(-90)).current;
  const opacity = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (visible) {
      Animated.parallel([
        Animated.spring(translateY, {
          toValue: 0,
          damping: 20,
          stiffness: 240,
          mass: 0.85,
          useNativeDriver: true,
        }),
        Animated.timing(opacity, {
          toValue: 1,
          duration: 180,
          useNativeDriver: true,
        }),
      ]).start();
    } else {
      Animated.parallel([
        Animated.timing(translateY, {
          toValue: -90,
          duration: 240,
          useNativeDriver: true,
        }),
        Animated.timing(opacity, {
          toValue: 0,
          duration: 180,
          useNativeDriver: true,
        }),
      ]).start();
    }
  }, [visible, translateY, opacity]);

  return (
    <Animated.View
      pointerEvents="none"
      style={[
        styles.wrapper,
        {
          // Below the header row and status line, so it never covers the wordmark.
          top: Math.max(insets.top, 12) + 78,
          opacity,
          transform: [{ translateY }],
        },
      ]}
    >
      <BlurView intensity={45} tint="dark" style={styles.pill}>
        <View
          style={[
            styles.dot,
            {
              backgroundColor: dotColor,
              shadowColor: dotColor,
            },
          ]}
        />
        <Text style={styles.tag}>[ {tag} ]</Text>
        <View style={styles.divider} />
        <Text numberOfLines={1} style={styles.message}>
          {message}
        </Text>
      </BlurView>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    position: "absolute",
    left: 18,
    right: 18,
    zIndex: 100,
    alignItems: "center",
  },
  pill: {
    maxWidth: 368,
    height: 40,
    paddingHorizontal: 14,
    borderRadius: 999,
    overflow: "hidden",
    backgroundColor: "rgba(10, 10, 9, 0.82)",
    borderWidth: 1,
    borderColor: "rgba(237, 235, 229, 0.14)",
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 999,
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.85,
    shadowRadius: 6,
  },
  tag: {
    fontFamily: Platform.select({ ios: "Menlo", android: "monospace" }),
    fontSize: 10,
    letterSpacing: 1,
    color: PALETTE.inkSecondary,
    textTransform: "uppercase",
  },
  divider: {
    width: 1,
    height: 12,
    backgroundColor: "rgba(237, 235, 229, 0.14)",
  },
  message: {
    flexShrink: 1,
    fontFamily: Platform.select({ ios: "Menlo", android: "monospace" }),
    fontSize: 11.5,
    color: PALETTE.ink,
  },
});
