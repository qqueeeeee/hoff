import React from "react";
import { Image, Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FONT, PALETTE } from "../theme";

interface ImageLightboxProps {
  uri: string | null;
  caption?: string;
  onClose: () => void;
}

export function ImageLightbox({ uri, caption, onClose }: ImageLightboxProps) {
  const insets = useSafeAreaInsets();

  return (
    <Modal visible={Boolean(uri)} transparent animationType="fade">
      <View
        style={[
          styles.backdrop,
          {
            paddingTop: insets.top + 14,
            paddingBottom: insets.bottom + 18,
          },
        ]}
      >
        <View style={styles.topBar}>
          <Text numberOfLines={1} style={styles.caption}>
            {caption ?? "Image handoff"}
          </Text>
          <Pressable onPress={onClose} style={styles.closeBtn}>
            <Text style={styles.closeText}>Done</Text>
          </Pressable>
        </View>

        {uri ? (
          <Image
            source={{ uri }}
            style={styles.image}
            resizeMode="contain"
          />
        ) : null}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(10, 10, 9, 0.96)",
    paddingHorizontal: 16,
  },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 12,
  },
  caption: {
    flex: 1,
    marginRight: 12,
    fontFamily: FONT.regular,
    fontSize: 13,
    color: PALETTE.inkSecondary,
  },
  closeBtn: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
    backgroundColor: "rgba(237, 235, 229, 0.12)",
  },
  closeText: {
    fontFamily: FONT.semibold,
    fontSize: 13,
    color: PALETTE.ink,
  },
  image: {
    flex: 1,
    width: "100%",
    borderRadius: 16,
  },
});
