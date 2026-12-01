import React, { useCallback, useEffect, useState } from "react";
import { Linking, Modal, Pressable, ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  type NativeSyncStatus,
  type RelayInfo,
  getRelayInfo,
  openAppNotificationSettings,
  requestBatteryOptimizationExemption,
  setLanEnabled,
  startNativeBackgroundSync,
  unpair,
} from "../nativeSync";
import { FONT, PALETTE } from "../theme";

/** Self-hosting guide (server/README.md in the repo). */
export const SELF_HOST_GUIDE_URL = "https://github.com/qqueeeeee/hoff/blob/main/server/README.md";

export function formatBytes(bytes: number): string {
  if (bytes >= 1 << 30) return `${+(bytes / (1 << 30)).toFixed(1)} GB`;
  if (bytes >= 1 << 20) return `${Math.round(bytes / (1 << 20))} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function formatDuration(secs: number): string {
  if (secs >= 2 * 86400) return `${Math.floor(secs / 86400)} days`;
  if (secs >= 3600) return `${Math.round(secs / 3600)} h`;
  return `${Math.max(1, Math.round(secs / 60))} min`;
}

interface SettingsSheetProps {
  visible: boolean;
  onClose: () => void;
  pairedDeviceName: string | null;
  syncStatus: NativeSyncStatus | null;
  accent: string;
  /** Re-pair: opens the setup flow at the pairing step. */
  onRepair: () => void;
  onUnpaired: () => void;
  onLanChanged: (on: boolean) => void;
  onStatusChanged: () => void;
}

/**
 * Settings: which relay this phone uses (public ntfy.sh or your own server) and what that server
 * allows, Wi-Fi direct, the paired PC, and the background checks that keep delivery instant.
 */
export function SettingsSheet({
  visible,
  onClose,
  pairedDeviceName,
  syncStatus,
  accent,
  onRepair,
  onUnpaired,
  onLanChanged,
  onStatusChanged,
}: SettingsSheetProps) {
  const insets = useSafeAreaInsets();
  const [relay, setRelay] = useState<RelayInfo | null>(null);
  const [unpairArmed, setUnpairArmed] = useState(false);

  const load = useCallback(async (refresh: boolean) => {
    const info = await getRelayInfo(refresh);
    if (info) setRelay(info);
  }, []);

  useEffect(() => {
    if (!visible) {
      setUnpairArmed(false);
      return;
    }
    // Show the cached numbers at once, then ask the server.
    void load(false).then(() => load(true));
  }, [visible, load]);

  const toggleLan = async (on: boolean) => {
    setRelay((r) => (r ? { ...r, lanEnabled: on } : r));
    try {
      await setLanEnabled(on);
      onLanChanged(on);
    } catch {
      setRelay((r) => (r ? { ...r, lanEnabled: !on } : r));
    }
  };

  const doUnpair = async () => {
    if (!unpairArmed) {
      setUnpairArmed(true);
      return;
    }
    await unpair();
    setUnpairArmed(false);
    onUnpaired();
    onClose();
  };

  const own = relay?.customServer ?? false;
  const limit = relay && relay.fileLimit > 0 ? formatBytes(relay.fileLimit) : null;
  const kept = relay && relay.retentionSecs > 0 ? formatDuration(relay.retentionSecs) : null;

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.backdrop}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel="Close settings" />
        <View style={[styles.sheet, { paddingBottom: insets.bottom + 18 }]}>
          <View style={styles.grabber} />
          <View style={styles.titleRow}>
            <Text style={styles.title}>Settings</Text>
            <Pressable onPress={onClose} hitSlop={10}>
              <Text style={styles.done}>Done</Text>
            </Pressable>
          </View>

          <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
            {/* Relay: the two modes */}
            <Text style={styles.section}>Relay</Text>
            <View style={styles.card}>
              <View style={styles.rowBetween}>
                <Text style={styles.mono} numberOfLines={1}>
                  {relay?.host ?? "…"}
                </Text>
                <View style={[styles.badge, own && { borderColor: accent }]}>
                  <Text style={[styles.badgeText, own && { color: accent }]}>
                    {own ? (relay?.hasToken ? "your server · private" : "your server") : "public"}
                  </Text>
                </View>
              </View>
              {pairedDeviceName && relay ? (
                own ? (
                  <Text style={styles.body}>
                    Files up to {limit ?? "the server's limit"}. They wait on your server, encrypted, and are deleted after{" "}
                    {kept ?? "a while"}. Change that in the server's settings.
                  </Text>
                ) : (
                  <Text style={styles.body}>
                    Text, links, screenshots and files up to {limit ?? "2 MB"}. Files are deleted after {kept ?? "3 h"}.
                    For big files,{" "}
                    <Text style={[styles.link, { color: accent }]} onPress={() => void Linking.openURL(SELF_HOST_GUIDE_URL)}>
                      run your own server
                    </Text>{" "}
                    and pair again from your PC.
                  </Text>
                )
              ) : (
                <Text style={styles.body}>Pair with your PC to see its relay.</Text>
              )}
              <Text style={styles.note}>The server is set on your PC (Actions → Relay server). Re-scan its code after changing it.</Text>
            </View>

            {/* Wi-Fi direct */}
            <View style={[styles.card, styles.rowBetween]}>
              <View style={styles.flex}>
                <Text style={styles.label}>Wi-Fi direct</Text>
                <Text style={styles.body}>On the same network as your PC, send straight to it with no size limit.</Text>
              </View>
              <Switch
                value={relay?.lanEnabled ?? false}
                onValueChange={(on) => void toggleLan(on)}
                disabled={!relay}
                trackColor={{ false: PALETTE.lineStrong, true: accent }}
                thumbColor={PALETTE.ink}
              />
            </View>

            {/* Paired PC */}
            <Text style={styles.section}>PC</Text>
            <View style={styles.card}>
              <Text style={styles.label}>{pairedDeviceName ?? "Not paired"}</Text>
              <View style={styles.buttons}>
                <Pressable
                  style={styles.button}
                  onPress={() => {
                    onClose();
                    onRepair();
                  }}
                >
                  <Text style={styles.buttonText}>{pairedDeviceName ? "Scan a new code" : "Pair"}</Text>
                </Pressable>
                {pairedDeviceName && (
                  <Pressable style={[styles.button, unpairArmed && styles.buttonDanger]} onPress={() => void doUnpair()}>
                    <Text style={[styles.buttonText, unpairArmed && { color: PALETTE.red }]}>
                      {unpairArmed ? "Tap again to unpair" : "Unpair"}
                    </Text>
                  </Pressable>
                )}
              </View>
            </View>

            {/* Background delivery */}
            {syncStatus && (
              <>
                <Text style={styles.section}>Background</Text>
                <View style={styles.card}>
                  <CheckRow
                    label="Notifications"
                    ok={syncStatus.notificationsEnabled}
                    fix="Allow"
                    onFix={() => void openAppNotificationSettings()}
                  />
                  <CheckRow
                    label="Battery unrestricted"
                    ok={syncStatus.batteryUnrestricted}
                    fix="Allow"
                    onFix={() => void requestBatteryOptimizationExemption().then(onStatusChanged)}
                  />
                  <CheckRow
                    label="Listening for your PC"
                    ok={syncStatus.serviceRunning && syncStatus.sseConnected}
                    fix={syncStatus.serviceRunning ? "Connecting…" : "Start"}
                    onFix={syncStatus.serviceRunning ? undefined : () => void startNativeBackgroundSync().then(onStatusChanged)}
                  />
                </View>
              </>
            )}

            <Text style={styles.footer}>Everything is end-to-end encrypted. The relay only ever sees ciphertext.</Text>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

function CheckRow({ label, ok, fix, onFix }: { label: string; ok: boolean; fix: string; onFix?: () => void }) {
  return (
    <View style={styles.checkRow}>
      <View style={[styles.checkDot, { backgroundColor: ok ? PALETTE.sage : PALETTE.amber }]} />
      <Text style={[styles.body, styles.flex, { marginTop: 0 }]}>{label}</Text>
      {ok ? (
        <Text style={styles.okText}>on</Text>
      ) : (
        <Pressable onPress={onFix} disabled={!onFix} hitSlop={8}>
          <Text style={[styles.fixText, !onFix && { color: PALETTE.inkMuted }]}>{fix}</Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.55)" },
  sheet: {
    maxHeight: "88%",
    backgroundColor: PALETTE.surface,
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    borderTopWidth: 1,
    borderColor: PALETTE.line,
    paddingHorizontal: 18,
  },
  grabber: { alignSelf: "center", width: 36, height: 4, borderRadius: 2, backgroundColor: PALETTE.lineStrong, marginTop: 8 },
  titleRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 14 },
  title: { fontFamily: FONT.semibold, fontSize: 17, color: PALETTE.ink },
  done: { fontFamily: FONT.medium, fontSize: 14, color: PALETTE.inkSecondary },
  content: { paddingBottom: 8, gap: 8 },
  section: {
    fontFamily: FONT.mono,
    fontSize: 10.5,
    letterSpacing: 0.6,
    textTransform: "lowercase",
    color: PALETTE.inkMuted,
    marginTop: 10,
    marginLeft: 2,
  },
  card: {
    backgroundColor: PALETTE.surfaceRaised,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: PALETTE.line,
    padding: 14,
    gap: 6,
  },
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 },
  flex: { flex: 1 },
  mono: { flexShrink: 1, fontFamily: FONT.mono, fontSize: 13, color: PALETTE.ink },
  badge: { borderWidth: 1, borderColor: PALETTE.lineStrong, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2 },
  badgeText: { fontFamily: FONT.mono, fontSize: 10.5, color: PALETTE.inkSecondary },
  label: { fontFamily: FONT.medium, fontSize: 14, color: PALETTE.ink },
  body: { fontFamily: FONT.regular, fontSize: 12.5, lineHeight: 18, color: PALETTE.inkSecondary, marginTop: 2 },
  note: { fontFamily: FONT.regular, fontSize: 11.5, lineHeight: 16, color: PALETTE.inkMuted, marginTop: 4 },
  link: { fontFamily: FONT.medium, textDecorationLine: "underline" },
  buttons: { flexDirection: "row", gap: 8, marginTop: 6 },
  button: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: PALETTE.lineStrong,
    backgroundColor: "rgba(237, 235, 229, 0.05)",
  },
  buttonDanger: { borderColor: "rgba(232, 168, 152, 0.5)" },
  buttonText: { fontFamily: FONT.medium, fontSize: 12.5, color: PALETTE.ink },
  checkRow: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 4 },
  checkDot: { width: 7, height: 7, borderRadius: 4 },
  okText: { fontFamily: FONT.mono, fontSize: 11, color: PALETTE.inkMuted },
  fixText: { fontFamily: FONT.medium, fontSize: 12.5, color: PALETTE.ink },
  footer: {
    fontFamily: FONT.regular,
    fontSize: 11.5,
    color: PALETTE.inkMuted,
    textAlign: "center",
    marginTop: 14,
  },
});
