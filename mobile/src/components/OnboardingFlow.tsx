import React, { useCallback, useEffect, useState } from "react";
import {
  AppState,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { LinearGradient } from "expo-linear-gradient";
import * as Haptics from "expo-haptics";
import * as Notifications from "expo-notifications";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  getNativeSyncStatus,
  openAppNotificationSettings,
  requestBatteryOptimizationExemption,
} from "../nativeSync";
import {
  ATMOSPHERES,
  PALETTE,
  THEME_ORDER,
  type ThemeId,
  resolveAtmosphere,
} from "../theme";

interface OnboardingFlowProps {
  themeId: ThemeId;
  topic: string;
  onSelectTheme: (id: ThemeId) => void;
  onChangeTopic: (topic: string) => void;
  onFinish: () => void;
}

export function OnboardingFlow({
  themeId,
  topic,
  onSelectTheme,
  onChangeTopic,
  onFinish,
}: OnboardingFlowProps) {
  const insets = useSafeAreaInsets();
  const [step, setStep] = useState(0);
  const [notifGranted, setNotifGranted] = useState<boolean>(false);
  const [notifCanAsk, setNotifCanAsk] = useState<boolean>(true);
  const [batteryOk, setBatteryOk] = useState<boolean>(Platform.OS !== "android");
  const theme = resolveAtmosphere(themeId);

  const refreshPermissions = useCallback(async () => {
    try {
      const perm = await Notifications.getPermissionsAsync();
      setNotifGranted(perm.status === "granted");
      setNotifCanAsk(perm.canAskAgain ?? true);
    } catch {
      // Ignore permission check failure
    }
    if (Platform.OS === "android") {
      const nativeStatus = await getNativeSyncStatus();
      if (nativeStatus) {
        setBatteryOk(nativeStatus.batteryUnrestricted);
        if (nativeStatus.notificationsEnabled) {
          setNotifGranted(true);
        }
      }
    }
  }, []);

  useEffect(() => {
    void refreshPermissions();
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "active") {
        void refreshPermissions();
      }
    });
    return () => sub.remove();
  }, [refreshPermissions]);

  const handleRequestNotifications = async () => {
    void Haptics.selectionAsync();
    const current = await Notifications.getPermissionsAsync();
    if (current.status === "granted") {
      setNotifGranted(true);
      return;
    }
    if (current.canAskAgain) {
      const res = await Notifications.requestPermissionsAsync();
      setNotifGranted(res.status === "granted");
      setNotifCanAsk(res.canAskAgain ?? false);
      if (res.status !== "granted" && !res.canAskAgain) {
        await openAppNotificationSettings();
      }
    } else {
      await openAppNotificationSettings();
    }
  };

  const handleRequestBattery = async () => {
    void Haptics.selectionAsync();
    await requestBatteryOptimizationExemption();
  };

  const handleNext = () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    if (step < 3) {
      setStep((s) => s + 1);
    } else {
      onFinish();
    }
  };

  return (
    <View
      style={[
        styles.container,
        {
          paddingTop: insets.top + 12,
          paddingBottom: Math.max(insets.bottom, 20) + 12,
        },
      ]}
    >
      <LinearGradient
        colors={[theme.glowTint, "transparent"]}
        style={StyleSheet.absoluteFill}
        start={{ x: 0.5, y: 0 }}
        end={{ x: 0.5, y: 0.58 }}
        pointerEvents="none"
      />

      {/* Header */}
      <View style={styles.header}>
        <View style={styles.brandRow}>
          <View style={styles.ringMark} />
          <Text style={styles.brandName}>hoff</Text>
        </View>

        <View style={styles.dotsRow}>
          {[0, 1, 2, 3].map((i) => (
            <View
              key={i}
              style={[
                styles.stepDot,
                i === step
                  ? styles.stepDotActive
                  : i < step
                    ? styles.stepDotPast
                    : null,
              ]}
            />
          ))}
        </View>

        <Pressable
          onPress={onFinish}
          hitSlop={12}
          style={({ pressed }) => [pressed && { opacity: 0.6 }]}
        >
          <Text style={styles.skipText}>Skip</Text>
        </Pressable>
      </View>

      {/* Body */}
      <View style={styles.body}>
        {step === 0 && (
          <View style={styles.centerStage}>
            <View style={styles.haloBox}>
              <LinearGradient
                colors={theme.gradient}
                style={styles.haloGlow}
                start={{ x: 0, y: 0 }}
                end={{ x: 1, y: 1 }}
              />
              <View style={styles.heroCard}>
                <View style={styles.heroRing} />
              </View>
            </View>

            <Text style={styles.eyebrow}>CROSS-DEVICE SYNC · MOBILE</Text>
            <Text style={styles.heroTitle}>
              Copy there.{"\n"}Continue here.
            </Text>
            <Text style={styles.heroSub}>
              Links, text, and screenshots beamed from your desktop arrive
              here instantly—and anything you share goes right back.
            </Text>
          </View>
        )}

        {step === 1 && (
          <View style={styles.stage}>
            <Text style={styles.eyebrow}>PERSONALIZE</Text>
            <Text style={styles.stageTitle}>Choose your atmosphere</Text>
            <Text style={styles.stageSub}>
              Matches your desktop workspace and floating pill glow.
            </Text>

            <View style={styles.themeGrid}>
              {THEME_ORDER.map((id) => {
                const item = ATMOSPHERES[id];
                const active = id === themeId;
                return (
                  <Pressable
                    key={id}
                    onPress={() => {
                      void Haptics.selectionAsync();
                      onSelectTheme(id);
                    }}
                    style={[
                      styles.themeCard,
                      active && styles.themeCardActive,
                    ]}
                  >
                    <LinearGradient
                      colors={item.gradient}
                      style={styles.themeSwatch}
                      start={{ x: 0, y: 0 }}
                      end={{ x: 1, y: 1 }}
                    />
                    <Text style={styles.themeName}>{item.name}</Text>
                    <Text style={styles.themeSub}>{item.subtitle}</Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        )}

        {step === 2 && (
          <View style={styles.stage}>
            <Text style={styles.eyebrow}>RELAY CHANNEL</Text>
            <Text style={styles.stageTitle}>Pair with your desktop</Text>
            <Text style={styles.stageSub}>
              Connected via ntfy.sh. Keep the default sandbox topic or enter
              your private topic name.
            </Text>

            <View style={styles.topicCard}>
              <Text style={styles.topicLabel}>Active ntfy.sh Topic</Text>
              <TextInput
                value={topic}
                onChangeText={onChangeTopic}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="hoff_dev_sandbox_99"
                placeholderTextColor={PALETTE.inkMuted}
                style={styles.topicInput}
              />
              <Text style={styles.topicHint}>
                Supports YouTube links, URLs, text notes &amp; image handoffs.
              </Text>
            </View>
          </View>
        )}

        {step === 3 && (
          <View style={styles.stage}>
            <Text style={styles.eyebrow}>INSTANT ALERTS</Text>
            <Text style={styles.stageTitle}>Keep hoff listening</Text>
            <Text style={styles.stageSub}>
              Allow notifications so handoffs appear with one-tap Copy &amp; Open
              buttons even when hoff is closed.
            </Text>

            <View style={styles.permList}>
              <View style={styles.permCard}>
                <View style={styles.permHeader}>
                  <Text style={styles.permTitle}>Notifications</Text>
                  <View
                    style={[
                      styles.permBadge,
                      notifGranted
                        ? styles.permBadgeOk
                        : styles.permBadgeWarn,
                    ]}
                  >
                    <Text
                      style={[
                        styles.permBadgeText,
                        notifGranted
                          ? styles.permBadgeTextOk
                          : styles.permBadgeTextWarn,
                      ]}
                    >
                      {notifGranted ? "ENABLED" : "REQUIRED"}
                    </Text>
                  </View>
                </View>
                <Text style={styles.permDesc}>
                  Required to show instant handoff popups with Copy, Open, and
                  Download actions.
                </Text>
                {!notifGranted && (
                  <Pressable
                    onPress={() => void handleRequestNotifications()}
                    style={({ pressed }) => [
                      styles.permActionBtn,
                      pressed && { opacity: 0.85 },
                    ]}
                  >
                    <Text style={styles.permActionText}>
                      {notifCanAsk
                        ? "Turn On Notifications"
                        : "Open Notification Settings"}
                    </Text>
                  </Pressable>
                )}
              </View>

              {Platform.OS === "android" && (
                <View style={styles.permCard}>
                  <View style={styles.permHeader}>
                    <Text style={styles.permTitle}>Unrestricted Background</Text>
                    <View
                      style={[
                        styles.permBadge,
                        batteryOk
                          ? styles.permBadgeOk
                          : styles.permBadgeWarn,
                      ]}
                    >
                      <Text
                        style={[
                          styles.permBadgeText,
                          batteryOk
                            ? styles.permBadgeTextOk
                            : styles.permBadgeTextWarn,
                        ]}
                      >
                        {batteryOk ? "UNRESTRICTED" : "RECOMMENDED"}
                      </Text>
                    </View>
                  </View>
                  <Text style={styles.permDesc}>
                    Prevents Android battery saver from pausing live desktop-to-phone
                    sync while your screen is off.
                  </Text>
                  {!batteryOk && (
                    <Pressable
                      onPress={() => void handleRequestBattery()}
                      style={({ pressed }) => [
                        styles.permActionBtn,
                        styles.permActionBtnSecondary,
                        pressed && { opacity: 0.85 },
                      ]}
                    >
                      <Text style={styles.permActionTextSecondary}>
                        Allow Background Sync
                      </Text>
                    </Pressable>
                  )}
                </View>
              )}
            </View>
          </View>
        )}
      </View>

      {/* Footer */}
      <View style={styles.footer}>
        {step > 0 ? (
          <Pressable
            onPress={() => setStep((s) => s - 1)}
            style={styles.backBtn}
          >
            <Text style={styles.backText}>Back</Text>
          </Pressable>
        ) : (
          <View />
        )}

        <Pressable
          onPress={handleNext}
          style={({ pressed }) => [
            styles.ctaBtn,
            pressed && { transform: [{ scale: 0.98 }], opacity: 0.9 },
          ]}
        >
          <Text style={styles.ctaText}>
            {step === 3 ? "Enter hoff" : "Continue"}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: PALETTE.paper,
    paddingHorizontal: 22,
    justifyContent: "space-between",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  brandRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  ringMark: {
    width: 12,
    height: 12,
    borderRadius: 999,
    borderWidth: 2,
    borderColor: PALETTE.ink,
  },
  brandName: {
    fontSize: 15,
    fontWeight: "600",
    letterSpacing: -0.3,
    color: PALETTE.ink,
  },
  dotsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  stepDot: {
    width: 6,
    height: 6,
    borderRadius: 999,
    backgroundColor: "rgba(237, 235, 229, 0.16)",
  },
  stepDotPast: {
    backgroundColor: "rgba(237, 235, 229, 0.45)",
  },
  stepDotActive: {
    width: 20,
    backgroundColor: PALETTE.ink,
  },
  skipText: {
    fontSize: 13,
    color: PALETTE.inkSecondary,
  },
  body: {
    flex: 1,
    justifyContent: "center",
  },
  centerStage: {
    alignItems: "center",
    paddingHorizontal: 8,
  },
  haloBox: {
    width: 96,
    height: 96,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 24,
  },
  haloGlow: {
    position: "absolute",
    width: 96,
    height: 96,
    borderRadius: 999,
    opacity: 0.6,
  },
  heroCard: {
    width: 60,
    height: 60,
    borderRadius: 18,
    backgroundColor: PALETTE.surface,
    borderWidth: 1,
    borderColor: "rgba(237, 235, 229, 0.16)",
    alignItems: "center",
    justifyContent: "center",
  },
  heroRing: {
    width: 22,
    height: 22,
    borderRadius: 999,
    borderWidth: 3,
    borderColor: PALETTE.ink,
  },
  eyebrow: {
    fontFamily: Platform.select({ ios: "Menlo", android: "monospace" }),
    fontSize: 10.5,
    letterSpacing: 1.5,
    color: PALETTE.inkMuted,
    marginBottom: 10,
  },
  heroTitle: {
    fontSize: 32,
    lineHeight: 37,
    fontWeight: "600",
    letterSpacing: -1,
    color: PALETTE.ink,
    textAlign: "center",
  },
  heroSub: {
    marginTop: 14,
    fontSize: 14.5,
    lineHeight: 22,
    color: PALETTE.inkSecondary,
    textAlign: "center",
  },
  stage: {
    width: "100%",
  },
  stageTitle: {
    fontSize: 25,
    fontWeight: "600",
    letterSpacing: -0.7,
    color: PALETTE.ink,
  },
  stageSub: {
    marginTop: 6,
    fontSize: 13.5,
    lineHeight: 20,
    color: PALETTE.inkSecondary,
    marginBottom: 22,
  },
  themeGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 10,
  },
  themeCard: {
    width: "48.3%",
    borderRadius: 16,
    padding: 14,
    backgroundColor: PALETTE.surface,
    borderWidth: 1,
    borderColor: PALETTE.line,
  },
  themeCardActive: {
    backgroundColor: "rgba(237, 235, 229, 0.08)",
    borderColor: "rgba(237, 235, 229, 0.42)",
  },
  themeSwatch: {
    width: 34,
    height: 34,
    borderRadius: 10,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.16)",
  },
  themeName: {
    fontSize: 14,
    fontWeight: "600",
    color: PALETTE.ink,
  },
  themeSub: {
    marginTop: 2,
    fontSize: 11.5,
    color: PALETTE.inkMuted,
  },
  topicCard: {
    borderRadius: 18,
    padding: 16,
    backgroundColor: PALETTE.surface,
    borderWidth: 1,
    borderColor: PALETTE.lineStrong,
    gap: 10,
  },
  topicLabel: {
    fontSize: 12,
    fontWeight: "500",
    color: PALETTE.inkSecondary,
  },
  topicInput: {
    height: 44,
    borderRadius: 12,
    paddingHorizontal: 14,
    backgroundColor: PALETTE.paper,
    borderWidth: 1,
    borderColor: PALETTE.line,
    fontFamily: Platform.select({ ios: "Menlo", android: "monospace" }),
    fontSize: 13,
    color: PALETTE.ink,
  },
  topicHint: {
    fontSize: 12,
    lineHeight: 17,
    color: PALETTE.inkMuted,
  },
  permList: {
    gap: 12,
  },
  permCard: {
    borderRadius: 18,
    padding: 15,
    backgroundColor: PALETTE.surface,
    borderWidth: 1,
    borderColor: PALETTE.lineStrong,
    gap: 10,
  },
  permHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  permTitle: {
    fontSize: 14.5,
    fontWeight: "600",
    color: PALETTE.ink,
  },
  permBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
  },
  permBadgeOk: {
    backgroundColor: "rgba(124, 212, 179, 0.14)",
  },
  permBadgeWarn: {
    backgroundColor: "rgba(244, 193, 92, 0.14)",
  },
  permBadgeText: {
    fontFamily: Platform.select({ ios: "Menlo", android: "monospace" }),
    fontSize: 9.5,
    letterSpacing: 0.9,
  },
  permBadgeTextOk: {
    color: "#7cd4b3",
  },
  permBadgeTextWarn: {
    color: "#f4c15c",
  },
  permDesc: {
    fontSize: 12.5,
    lineHeight: 18,
    color: PALETTE.inkSecondary,
  },
  permActionBtn: {
    height: 38,
    borderRadius: 11,
    backgroundColor: PALETTE.ink,
    alignItems: "center",
    justifyContent: "center",
  },
  permActionBtnSecondary: {
    backgroundColor: "rgba(237, 235, 229, 0.08)",
    borderWidth: 1,
    borderColor: PALETTE.lineStrong,
  },
  permActionText: {
    fontSize: 13,
    fontWeight: "600",
    color: PALETTE.paper,
  },
  permActionTextSecondary: {
    fontSize: 13,
    fontWeight: "600",
    color: PALETTE.ink,
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  backBtn: {
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  backText: {
    fontSize: 14,
    color: PALETTE.inkSecondary,
  },
  ctaBtn: {
    height: 44,
    paddingHorizontal: 24,
    borderRadius: 999,
    backgroundColor: PALETTE.ink,
    alignItems: "center",
    justifyContent: "center",
  },
  ctaText: {
    fontSize: 14.5,
    fontWeight: "600",
    color: PALETTE.paper,
  },
});
