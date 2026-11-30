import React, { useEffect, useRef, useState } from "react";
import {
  Animated,
  Image,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { BlurView } from "expo-blur";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { MobileHandoffItem } from "../protocol";
import { FONT, PALETTE } from "../theme";

interface BigHandoffBannerProps {
  item: MobileHandoffItem | null;
  dotColor: string;
  onCopy: (item: MobileHandoffItem) => Promise<void> | void;
  onPrimaryAction: (item: MobileHandoffItem) => Promise<void> | void;
  onDismiss: () => void;
}

const LABEL_BY_KIND: Record<MobileHandoffItem["kind"], string> = {
  youtube_handoff: "YOUTUBE",
  url_handoff: "LINK",
  text_handoff: "TEXT",
  image_handoff: "IMAGE",
  file_handoff: "FILE",
};

function primaryLabel(kind: MobileHandoffItem["kind"]): string | null {
  switch (kind) {
    case "youtube_handoff":
      return "Open YouTube ↗";
    case "url_handoff":
      return "Open Link ↗";
    case "file_handoff":
      return "Download ↓";
    case "image_handoff":
      return "Inspect";
    default:
      return null;
  }
}

export function BigHandoffBanner({
  item,
  dotColor,
  onCopy,
  onPrimaryAction,
  onDismiss,
}: BigHandoffBannerProps) {
  const insets = useSafeAreaInsets();
  const translateY = useRef(new Animated.Value(-240)).current;
  const opacity = useRef(new Animated.Value(0)).current;
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
    if (item) {
      Animated.parallel([
        Animated.spring(translateY, {
          toValue: 0,
          damping: 20,
          stiffness: 220,
          mass: 0.9,
          useNativeDriver: true,
        }),
        Animated.timing(opacity, {
          toValue: 1,
          duration: 190,
          useNativeDriver: true,
        }),
      ]).start();
    } else {
      Animated.parallel([
        Animated.timing(translateY, {
          toValue: -240,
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
  }, [item, translateY, opacity]);

  if (!item) return null;

  const actionText = primaryLabel(item.kind);
  const canCopy = item.kind !== "image_handoff";

  const handleCopyPress = async () => {
    await onCopy(item);
    setCopied(true);
  };

  return (
    <Animated.View
      style={[
        styles.wrapper,
        {
          top: Math.max(insets.top, 12) + 4,
          opacity,
          transform: [{ translateY }],
        },
      ]}
    >
      <BlurView intensity={60} tint="dark" style={styles.card}>
        <View style={styles.headerRow}>
          <View style={styles.headerLeft}>
            <View
              style={[
                styles.dot,
                { backgroundColor: dotColor, shadowColor: dotColor },
              ]}
            />
            <Text style={styles.kindTag}>[ {LABEL_BY_KIND[item.kind]} ]</Text>
            <Text style={styles.sourceLabel}>Incoming handoff</Text>
          </View>

          <Pressable
            onPress={onDismiss}
            hitSlop={10}
            style={styles.dismissBtn}
          >
            <Text style={styles.dismissText}>✕</Text>
          </Pressable>
        </View>

        {item.kind === "image_handoff" && item.previewUri ? (
          <View style={styles.imageRow}>
            <Image
              source={{ uri: item.previewUri }}
              style={styles.thumb}
              resizeMode="cover"
            />
            <Text numberOfLines={2} style={styles.bodyText}>
              {item.payload}
            </Text>
          </View>
        ) : (
          <Text numberOfLines={4} selectable style={styles.bodyText}>
            {item.payload}
          </Text>
        )}

        <View style={styles.actionsRow}>
          {canCopy ? (
            <Pressable
              onPress={() => void handleCopyPress()}
              style={({ pressed }) => [
                actionText ? styles.secondaryBtn : styles.primaryBtn,
                pressed && { opacity: 0.8 },
              ]}
            >
              <Text
                style={
                  actionText ? styles.secondaryBtnText : styles.primaryBtnText
                }
              >
                {copied ? "Copied ✓" : "Copy"}
              </Text>
            </Pressable>
          ) : null}

          {actionText ? (
            <Pressable
              onPress={() => void onPrimaryAction(item)}
              style={({ pressed }) => [
                styles.primaryBtn,
                pressed && { opacity: 0.85 },
              ]}
            >
              <Text style={styles.primaryBtnText}>{actionText}</Text>
            </Pressable>
          ) : null}
        </View>
      </BlurView>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    position: "absolute",
    left: 14,
    right: 14,
    zIndex: 110,
  },
  card: {
    borderRadius: 24,
    overflow: "hidden",
    backgroundColor: "rgba(12, 12, 11, 0.9)",
    borderWidth: 1,
    borderColor: "rgba(237, 235, 229, 0.16)",
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 11,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  headerLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 999,
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.9,
    shadowRadius: 6,
  },
  kindTag: {
    fontFamily: FONT.monoMedium,
    fontSize: 10.5,
    letterSpacing: 1,
    color: PALETTE.ink,
  },
  sourceLabel: {
    fontFamily: FONT.regular,
    fontSize: 11.5,
    color: PALETTE.inkMuted,
  },
  dismissBtn: {
    width: 24,
    height: 24,
    borderRadius: 999,
    backgroundColor: "rgba(237, 235, 229, 0.08)",
    alignItems: "center",
    justifyContent: "center",
  },
  dismissText: {
    fontFamily: FONT.regular,
    fontSize: 11,
    color: PALETTE.inkSecondary,
  },
  bodyText: {
    fontFamily: FONT.regular,
    fontSize: 14.5,
    lineHeight: 20,
    color: PALETTE.ink,
  },
  imageRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  thumb: {
    width: 58,
    height: 58,
    borderRadius: 12,
    backgroundColor: PALETTE.paper,
  },
  actionsRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
    paddingTop: 2,
  },
  secondaryBtn: {
    height: 36,
    paddingHorizontal: 16,
    borderRadius: 999,
    backgroundColor: "rgba(237, 235, 229, 0.09)",
    borderWidth: 1,
    borderColor: "rgba(237, 235, 229, 0.14)",
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryBtnText: {
    fontFamily: FONT.medium,
    fontSize: 13,
    color: PALETTE.ink,
  },
  primaryBtn: {
    height: 36,
    paddingHorizontal: 18,
    borderRadius: 999,
    backgroundColor: PALETTE.ink,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryBtnText: {
    fontFamily: FONT.semibold,
    fontSize: 13,
    color: PALETTE.paper,
  },
});
