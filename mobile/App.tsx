import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AppState,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import { useFonts } from "expo-font";
import { Geist_400Regular, Geist_500Medium, Geist_600SemiBold } from "@expo-google-fonts/geist";
import { GeistMono_400Regular, GeistMono_500Medium } from "@expo-google-fonts/geist-mono";
import { InstrumentSerif_400Regular_Italic } from "@expo-google-fonts/instrument-serif";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Clipboard from "expo-clipboard";
import * as DocumentPicker from "expo-document-picker";
import * as Haptics from "expo-haptics";
import * as ImagePicker from "expo-image-picker";
import * as Notifications from "expo-notifications";
import { LinearGradient } from "expo-linear-gradient";
import {
  SafeAreaProvider,
  useSafeAreaInsets,
} from "react-native-safe-area-context";
import { BigHandoffBanner } from "./src/components/BigHandoffBanner";
import { SettingsSheet } from "./src/components/SettingsSheet";
import { Glass } from "./src/components/Glass";
import { DynamicPillToast } from "./src/components/DynamicPillToast";
import { OnboardingFlow } from "./src/components/OnboardingFlow";
import { ImageLightbox } from "./src/components/ImageLightbox";
import {
  NOTIF_ACTION_COPY,
  NOTIF_ACTION_OPEN,
  initializeNotifications,
  presentHandoffNotification,
  registerBackgroundSync,
} from "./src/notifications";
import {
  type NativeSyncStatus,
  checkLink,
  getNativeSyncStatus,
  getPairingState,
  isRelaySupported,
  notifyNativeAppForeground,
  openAppNotificationSettings,
  pairWithUri,
  requestBatteryOptimizationExemption,
  startNativeBackgroundSync,
} from "./src/nativeSync";
import {
  type HandoffKind,
  type MobileHandoffItem,
  decryptPreview,
  downloadAndOpen,
  isDownloadable,
  isSafeHttpUrl,
  mergeHandoffItems,
  parsePairingUri,
  pollFeed,
  sendLocalFile,
  sendTextOrLink,
} from "./src/relay";
import {
  ATMOSPHERES,
  FONT, PALETTE,
  type ThemeId,
  resolveAtmosphere,
} from "./src/theme";

const STORAGE_KEYS = {
  welcomed: "hoff.welcomed.v1",
  theme: "hoff.theme.v1",
} as const;

const MAX_AUTO_PREVIEW_BYTES = 6 * 1024 * 1024;

const KIND_LABEL: Record<HandoffKind, string> = {
  youtube_handoff: "YOUTUBE",
  url_handoff: "LINK",
  text_handoff: "TEXT",
  image_handoff: "IMAGE",
  file_handoff: "FILE",
};

function formatRelativeTime(tsSec: number): string {
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - tsSec);
  if (diff < 10) return "now";
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

function formatDisplayUrl(raw: string): string {
  return raw.replace(/^https?:\/\/(www\.)?/i, "");
}

function HoffMobileScreen() {
  const insets = useSafeAreaInsets();

  const [ready, setReady] = useState(false);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [themeId, setThemeId] = useState<ThemeId>("aurora");
  const [pairedDeviceName, setPairedDeviceName] = useState<string | null>(null);
  const [relayHost, setRelayHost] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  /** Files being downloaded right now (by item id). */
  const [downloading, setDownloading] = useState<ReadonlySet<string>>(new Set());

  const [items, setItems] = useState<MobileHandoffItem[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [lightboxItem, setLightboxItem] = useState<MobileHandoffItem | null>(
    null,
  );

  const [toast, setToast] = useState<{
    visible: boolean;
    tag: string;
    message: string;
  }>({ visible: false, tag: "HOFF", message: "" });
  const [bannerItem, setBannerItem] = useState<MobileHandoffItem | null>(null);
  const [syncStatus, setSyncStatus] = useState<NativeSyncStatus | null>(null);

  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bannerTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const knownIds = useRef<Set<string>>(new Set());
  const firstPollDone = useRef(false);
  const lastPollSecRef = useRef<number | null>(null);
  const previewsRequested = useRef<Set<string>>(new Set());

  const theme = resolveAtmosphere(themeId);

  const refreshSyncStatus = useCallback(async () => {
    if (Platform.OS !== "android") return;
    const next = await getNativeSyncStatus();
    if (next) setSyncStatus(next);
  }, []);

  const showPill = useCallback((tag: string, message: string) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ visible: true, tag, message });
    toastTimer.current = setTimeout(() => {
      setToast((prev) => ({ ...prev, visible: false }));
    }, 2800);
  }, []);

  const showBigNotification = useCallback((item: MobileHandoffItem) => {
    if (bannerTimer.current) clearTimeout(bannerTimer.current);
    setBannerItem(item);
    bannerTimer.current = setTimeout(() => {
      setBannerItem(null);
    }, 8500);
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const [welcomed, savedTheme, pairing] = await Promise.all([
          AsyncStorage.getItem(STORAGE_KEYS.welcomed),
          AsyncStorage.getItem(STORAGE_KEYS.theme),
          getPairingState(),
        ]);
        if (savedTheme && savedTheme in ATMOSPHERES) {
          setThemeId(savedTheme as ThemeId);
        }
        setPairedDeviceName(pairing.paired ? (pairing.deviceName ?? "PC") : null);
        setRelayHost(pairing.customServer ? (pairing.server ?? null) : null);
        setShowOnboarding(!welcomed);
      } finally {
        setReady(true);
      }
    })();
  }, []);

  /** Decrypts image attachments in the background so the feed can show previews. */
  const loadPreviews = useCallback((fetched: MobileHandoffItem[]) => {
    for (const item of fetched) {
      if (
        item.kind !== "image_handoff" ||
        !item.attachmentUrl || // LAN images are large; decrypt them only on tap
        !item.envelope ||
        (item.fileSize ?? 0) > MAX_AUTO_PREVIEW_BYTES ||
        previewsRequested.current.has(item.id)
      ) {
        continue;
      }
      previewsRequested.current.add(item.id);
      void decryptPreview(item)
        .then((uri) => {
          setItems((prev) =>
            prev.map((it) => (it.id === item.id ? { ...it, previewUri: uri } : it)),
          );
        })
        .catch(() => previewsRequested.current.delete(item.id));
    }
  }, []);

  const syncFeed = useCallback(
    async (manual = false) => {
      if (!pairedDeviceName || !isRelaySupported) {
        if (manual) setRefreshing(false);
        return;
      }
      if (manual) setRefreshing(true);
      try {
        // Routine polls read the local inbox the background listener keeps ("local", no network);
        // only the first load and pull-to-refresh backfill from the relay, which rate-limits per IP.
        const sinceParam = manual || lastPollSecRef.current === null ? "12h" : "local";
        const fetched = await pollFeed(sinceParam);
        let newestInbound: MobileHandoffItem | undefined;

        for (const item of fetched) {
          if (!knownIds.current.has(item.id)) {
            if (firstPollDone.current && !newestInbound && !item.fromSelf) {
              newestInbound = item;
            }
            knownIds.current.add(item.id);
          }
        }
        firstPollDone.current = true;
        lastPollSecRef.current = Math.floor(Date.now() / 1000);
        if (fetched.length > 0 || manual) {
          // mergeHandoffItems keeps already-decrypted previews across refreshes.
          setItems((prev) =>
            mergeHandoffItems(
              manual ? prev.filter((p) => fetched.some((f) => f.id === p.id)) : prev,
              fetched,
            ),
          );
          loadPreviews(fetched);
        }

        if (newestInbound) {
          void Haptics.notificationAsync(
            Haptics.NotificationFeedbackType.Success,
          );
          if (AppState.currentState === "active") {
            showBigNotification(newestInbound);
          }
          if (Platform.OS !== "android") {
            void presentHandoffNotification(newestInbound);
          }
        }
      } catch {
        if (manual) {
          showPill("OFFLINE", "Could not reach the relay");
        }
      } finally {
        if (manual) setRefreshing(false);
      }
    },
    [pairedDeviceName, showPill, showBigNotification, loadPreviews],
  );

  useEffect(() => {
    if (!ready || showOnboarding) return;

    let statusTimeout: ReturnType<typeof setTimeout> | null = null;
    void initializeNotifications().then((granted) => {
      if (granted) {
        void registerBackgroundSync();
      }
      if (Platform.OS === "android") {
        void startNativeBackgroundSync().then(() => {
          void refreshSyncStatus();
          statusTimeout = setTimeout(() => void refreshSyncStatus(), 1500);
        });
        notifyNativeAppForeground(AppState.currentState === "active");
      }
    });

    knownIds.current.clear();
    firstPollDone.current = false;
    lastPollSecRef.current = null;
    void syncFeed(false);

    let timer: ReturnType<typeof setInterval> | null = setInterval(() => {
      void syncFeed(false);
    }, 2600);
    // Link status (listener up, PC last heard from) is a local file read; keep the header fresh.
    const statusTimer = setInterval(() => {
      if (AppState.currentState === "active") void refreshSyncStatus();
    }, 5000);

    const sub = AppState.addEventListener("change", (next) => {
      notifyNativeAppForeground(next === "active");
      if (next === "active") {
        void syncFeed(false);
        void refreshSyncStatus();
        if (!timer) {
          timer = setInterval(() => void syncFeed(false), 2600);
        }
      } else if (timer) {
        clearInterval(timer);
        timer = null;
      }
    });

    return () => {
      if (statusTimeout) clearTimeout(statusTimeout);
      if (timer) clearInterval(timer);
      clearInterval(statusTimer);
      sub.remove();
    };
  }, [ready, showOnboarding, syncFeed, pairedDeviceName, refreshSyncStatus]);

  /** One line in the header: paired? listener up? has the PC answered on this pairing? */
  const link = useMemo(() => {
    if (!pairedDeviceName) return { color: PALETTE.inkMuted, label: "Not paired · tap to scan your PC's code" };
    if (Platform.OS !== "android" || !syncStatus) return { color: PALETTE.inkMuted, label: pairedDeviceName };
    const pc = syncStatus.linkedName || pairedDeviceName;
    if (!syncStatus.serviceRunning) return { color: "#e8a898", label: `${pc} · listener stopped` };
    if (!syncStatus.sseConnected) return { color: "#e2c98f", label: `${pc} · connecting…` };
    const seenMs = syncStatus.linkSeenMs ?? 0;
    if (!seenMs) return { color: "#e2c98f", label: `${pc} · waiting for PC to answer` };
    const seen = formatRelativeTime(Math.floor(seenMs / 1000));
    const via = relayHost ? ` · via ${relayHost}` : "";
    return { color: theme.dot, label: `Linked · ${pc} · seen ${seen === "now" ? "just now" : `${seen} ago`}${via}` };
  }, [pairedDeviceName, syncStatus, theme.dot, relayHost]);

  const handleUnpaired = useCallback(() => {
    knownIds.current.clear();
    previewsRequested.current.clear();
    setItems([]);
    setPairedDeviceName(null);
    setRelayHost(null);
    showPill("HOFF", "Unpaired · scan your PC's code to pair again");
  }, [showPill]);

  const handleSelectTheme = async (id: ThemeId) => {
    setThemeId(id);
    await AsyncStorage.setItem(STORAGE_KEYS.theme, id);
  };

  const handlePaired = useCallback(
    (deviceName: string) => {
      // New pairing = new channel: forget the old feed.
      knownIds.current.clear();
      previewsRequested.current.clear();
      firstPollDone.current = false;
      lastPollSecRef.current = null;
      setItems([]);
      setPairedDeviceName(deviceName);
      void getPairingState().then((p) => setRelayHost(p.customServer ? (p.server ?? null) : null));
      showPill("PAIRED", `Paired with ${deviceName} · encrypted`);
    },
    [showPill],
  );

  // System camera / link taps on a `hoff://pair?...` code land here.
  useEffect(() => {
    const handleUrl = async (url: string | null | undefined) => {
      if (!url || !parsePairingUri(url) || !isRelaySupported) return;
      try {
        handlePaired(await pairWithUri(url));
      } catch {
        showPill("PAIRING", "That pairing code did not work");
      }
    };
    void Linking.getInitialURL().then(handleUrl);
    const sub = Linking.addEventListener("url", ({ url }) => void handleUrl(url));
    return () => sub.remove();
  }, [handlePaired, showPill]);

  const handleFinishOnboarding = async () => {
    await AsyncStorage.setItem(STORAGE_KEYS.welcomed, "1");
    setShowOnboarding(false);
    showPill(
      "HOFF",
      pairedDeviceName ? `Paired with ${pairedDeviceName}` : "Not paired yet - tap Setup to pair",
    );
  };

  const handleSendText = async (rawInput?: string) => {
    const value = (rawInput ?? draft).trim();
    if (!value || sending) return;

    setSending(true);
    try {
      const sent = await sendTextOrLink(value);
      if (!rawInput) setDraft("");
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      showPill(
        KIND_LABEL[sent.kind],
        sent.kind === "text_handoff"
          ? sent.payload
          : formatDisplayUrl(sent.payload),
      );
      await syncFeed(false);
    } catch (e) {
      showPill("ERROR", e instanceof Error ? e.message : "Failed to send handoff");
    } finally {
      setSending(false);
    }
  };

  const handlePasteAndSend = async () => {
    const clip = await Clipboard.getStringAsync();
    if (!clip.trim()) {
      showPill("CLIPBOARD", "Phone clipboard is empty");
      return;
    }
    await handleSendText(clip);
  };

  const handlePickImage = async () => {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      showPill("PERMISSION", "Photo access required to send images");
      return;
    }

    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      quality: 0.85,
    });
    if (res.canceled || res.assets.length === 0) return;

    const asset = res.assets[0];
    setSending(true);
    try {
      const summary = await sendLocalFile(
        asset.uri,
        asset.fileName,
        asset.mimeType ?? "image/jpeg",
      );
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      showPill("IMAGE", summary);
      await syncFeed(false);
    } catch (e) {
      showPill("ERROR", e instanceof Error ? e.message : "Image upload failed");
    } finally {
      setSending(false);
    }
  };

  const handlePickFile = async () => {
    const res = await DocumentPicker.getDocumentAsync({
      copyToCacheDirectory: true,
      multiple: false,
    });
    if (res.canceled || res.assets.length === 0) return;

    const doc = res.assets[0];
    setSending(true);
    try {
      const summary = await sendLocalFile(doc.uri, doc.name, doc.mimeType);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      showPill("FILE", summary);
      await syncFeed(false);
    } catch (e) {
      showPill("ERROR", e instanceof Error ? e.message : "File upload failed");
    } finally {
      setSending(false);
    }
  };

  const handleCopyItem = useCallback(
    async (item: MobileHandoffItem) => {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await Clipboard.setStringAsync(item.payload);
      showPill("COPIED", item.payload);
    },
    [showPill],
  );

  const handleItemPress = useCallback(
    async (item: MobileHandoffItem) => {
      void Haptics.selectionAsync();
      if (item.kind === "youtube_handoff" || item.kind === "url_handoff") {
        if (!isSafeHttpUrl(item.payload)) {
          showPill("BLOCKED", "Unsafe URL scheme");
          return;
        }
        await Linking.openURL(item.payload);
        return;
      }
      if (item.kind === "image_handoff" && isDownloadable(item) && !item.lanUrl) {
        if (item.previewUri) {
          setLightboxItem(item);
          return;
        }
        showPill("DECRYPTING", item.fileName ?? "Image");
        try {
          const previewUri = await decryptPreview(item);
          setLightboxItem({ ...item, previewUri });
        } catch {
          showPill("ERROR", "Could not decrypt image");
        }
        return;
      }
      if (item.kind === "file_handoff" || item.kind === "image_handoff") {
        if (!isDownloadable(item)) {
          showPill("FILE", item.payload);
          return;
        }
        if (downloading.has(item.id)) return;
        const setState = (patch: Partial<MobileHandoffItem>) =>
          setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, ...patch } : i)));
        const already = item.downloadState === "saved";
        setDownloading((prev) => new Set(prev).add(item.id));
        if (!already) showPill("DOWNLOADING", item.fileName ?? "Fetching file...");
        try {
          // Saved before and still there: native just opens it again.
          await downloadAndOpen(item);
          setState({ downloadState: "saved", downloadError: undefined });
          if (!already) showPill("SAVED", `Downloads/hoff/${item.fileName ?? ""}`);
        } catch (e) {
          const message = e instanceof Error ? e.message : "Download failed";
          setState({ downloadState: "failed", downloadError: message });
          showPill("ERROR", message);
        } finally {
          setDownloading((prev) => {
            const next = new Set(prev);
            next.delete(item.id);
            return next;
          });
        }
        return;
      }
      await handleCopyItem(item);
    },
    [handleCopyItem, showPill, downloading],
  );

  useEffect(() => {
    const processResponse = (response: Notifications.NotificationResponse) => {
      const data = response.notification.request.content.data as {
        item?: MobileHandoffItem;
      };
      const item = data?.item;
      if (!item) return;

      if (response.actionIdentifier === NOTIF_ACTION_COPY) {
        void handleCopyItem(item);
      } else if (response.actionIdentifier === NOTIF_ACTION_OPEN) {
        void handleItemPress(item);
      } else {
        showBigNotification(item);
      }
    };

    const sub = Notifications.addNotificationResponseReceivedListener(
      processResponse,
    );
    void Notifications.getLastNotificationResponseAsync().then((resp) => {
      if (resp) processResponse(resp);
    });

    return () => sub.remove();
  }, [handleCopyItem, handleItemPress, showBigNotification]);

  if (!ready) {
    return <View style={styles.root} />;
  }

  return (
    <View style={styles.root}>
      <StatusBar style="light" />
      <BigHandoffBanner
        item={bannerItem}
        dotColor={theme.dot}
        onCopy={(item) => handleCopyItem(item)}
        onPrimaryAction={async (item) => {
          setBannerItem(null);
          await handleItemPress(item);
        }}
        onDismiss={() => setBannerItem(null)}
      />
      <SettingsSheet
        visible={showSettings}
        onClose={() => setShowSettings(false)}
        pairedDeviceName={pairedDeviceName}
        syncStatus={syncStatus}
        accent={theme.dot}
        onRepair={() => setShowOnboarding(true)}
        onUnpaired={handleUnpaired}
        onLanChanged={(on) =>
          showPill(
            "WI-FI",
            on ? "Wi-Fi direct on · straight to your PC at home" : "Wi-Fi direct off · everything goes through your relay",
          )
        }
        onStatusChanged={() => void refreshSyncStatus()}
      />
      <DynamicPillToast
        visible={toast.visible}
        tag={toast.tag}
        message={toast.message}
        dotColor={theme.dot}
      />

      {showOnboarding ? (
        <OnboardingFlow
          themeId={themeId}
          pairedDeviceName={pairedDeviceName}
          onSelectTheme={(id) => void handleSelectTheme(id)}
          onPaired={handlePaired}
          onFinish={() => void handleFinishOnboarding()}
        />
      ) : (
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : "height"}
          style={styles.root}
        >
          <LinearGradient
            colors={[theme.glowTint, "transparent"]}
            style={StyleSheet.absoluteFill}
            start={{ x: 0.5, y: 0 }}
            end={{ x: 0.5, y: 0.45 }}
            pointerEvents="none"
          />

          {/* Header: wordmark, then one status line that says whether the PC is really linked. */}
          <View style={[styles.topHeader, { paddingTop: insets.top + 10 }]}>
            <View style={styles.brandGroup}>
              <View style={styles.brandRing} />
              <Text style={styles.brandTitle}>hoff</Text>
            </View>
            <Pressable
              onPress={() => (isRelaySupported ? setShowSettings(true) : setShowOnboarding(true))}
              style={styles.tourBtn}
              hitSlop={8}
            >
              <Text style={styles.tourBtnText}>{isRelaySupported ? "Settings" : "Setup"}</Text>
            </Pressable>
          </View>
          <Pressable
            onPress={() => {
              if (!pairedDeviceName) {
                setShowOnboarding(true);
                return;
              }
              void checkLink()
                .then(() => showPill("LINK", "Checking the link to your PC…"))
                .catch((e: unknown) =>
                  showPill("ERROR", e instanceof Error ? e.message : "Could not reach the relay"),
                );
              setTimeout(() => void refreshSyncStatus(), 2500);
            }}
            style={styles.statusLine}
            hitSlop={6}
          >
            <View style={[styles.statusDot, { backgroundColor: link.color }]} />
            <Text style={styles.statusText} numberOfLines={1}>
              {link.label}
            </Text>
          </Pressable>

          {!pairedDeviceName && (
            <Pressable
              onPress={() => setShowOnboarding(true)}
              style={styles.syncAlertBar}
            >
              <Text style={styles.syncAlertText} numberOfLines={1}>
                {isRelaySupported
                  ? "Not paired · tap to scan the code on your PC  ›"
                  : "hoff sync is Android-only for now - iOS support is coming"}
              </Text>
            </Pressable>
          )}

          {Platform.OS === "android" &&
            pairedDeviceName &&
            syncStatus &&
            (!syncStatus.notificationsEnabled ||
              !syncStatus.serviceRunning ||
              !syncStatus.batteryUnrestricted) && (
              <Pressable
                onPress={() => {
                  if (!syncStatus.notificationsEnabled) {
                    void openAppNotificationSettings();
                  } else if (!syncStatus.serviceRunning) {
                    void startNativeBackgroundSync().then(() => {
                      void refreshSyncStatus();
                    });
                  } else if (!syncStatus.batteryUnrestricted) {
                    void requestBatteryOptimizationExemption();
                  }
                }}
                style={styles.syncAlertBar}
              >
                <Text style={styles.syncAlertText} numberOfLines={1}>
                  {!syncStatus.notificationsEnabled
                    ? "Notifications are off · tap to turn on  ›"
                    : !syncStatus.serviceRunning
                      ? "Background listener stopped · tap to start  ›"
                      : "Allow background activity for instant alerts  ›"}
                </Text>
              </Pressable>
            )}

          {/* Feed */}
          <FlatList
            data={items}
            keyExtractor={(it) => it.id}
            initialNumToRender={10}
            maxToRenderPerBatch={8}
            windowSize={7}
            removeClippedSubviews
            contentContainerStyle={[
              styles.listContent,
              { paddingBottom: 150 + insets.bottom },
            ]}
            refreshControl={
              <RefreshControl
                refreshing={refreshing}
                onRefresh={() => void syncFeed(true)}
                tintColor={PALETTE.inkSecondary}
              />
            }
            ListEmptyComponent={
              <View style={styles.emptyCard}>
                <Text style={styles.emptyTitle}>Standing by</Text>
                <Text style={styles.emptySub}>
                  Share links, photos, or files to hoff from any app, press
                  Ctrl+Alt+B on your PC, or paste anything below.
                </Text>
              </View>
            }
            renderItem={({ item }) => (
              <Pressable
                onPress={() => void handleItemPress(item)}
                style={({ pressed }) => [
                  styles.itemCard,
                  pressed && styles.itemCardPressed,
                ]}
              >
                <View style={styles.itemMeta}>
                  <View style={styles.badge}>
                    <Text style={styles.badgeText}>
                      {`${item.fromSelf ? "↑" : "↓"} ${KIND_LABEL[item.kind]}`}
                    </Text>
                  </View>
                  <Text style={styles.itemTime}>
                    {formatRelativeTime(item.timestampSec)}
                  </Text>
                </View>

                {item.kind === "image_handoff" && item.previewUri ? (
                  <View style={styles.imagePreviewWrap}>
                    <Image
                      source={{ uri: item.previewUri }}
                      style={styles.imagePreview}
                      resizeMode="cover"
                    />
                    <Text style={styles.imageMetaText}>{item.payload}</Text>
                  </View>
                ) : (
                  <Text numberOfLines={3} style={styles.itemPayload}>
                    {item.kind === "youtube_handoff" ||
                    item.kind === "url_handoff"
                      ? formatDisplayUrl(item.payload)
                      : item.payload}
                  </Text>
                )}

                {!item.fromSelf && (item.kind === "file_handoff" || item.kind === "image_handoff") && (
                  <FileHint item={item} busy={downloading.has(item.id)} accent={theme.dot} />
                )}
              </Pressable>
            )}
          />

          {/* Floating Glass Composer Dock */}
          <Glass
            intensity={45}
            solid="#0c0c0b"
            style={[styles.composerDock, { paddingBottom: Math.max(insets.bottom, 12) + 6 }]}
          >
            <View style={styles.inputRow}>
              <TextInput
                value={draft}
                onChangeText={setDraft}
                placeholder="Type text or paste any link..."
                placeholderTextColor={PALETTE.inkMuted}
                returnKeyType="send"
                onSubmitEditing={() => void handleSendText()}
                style={styles.composerInput}
              />
              <Pressable
                disabled={!draft.trim() || sending}
                onPress={() => void handleSendText()}
                style={({ pressed }) => [
                  styles.sendBtn,
                  (!draft.trim() || sending) && styles.sendBtnDisabled,
                  pressed && { opacity: 0.85 },
                ]}
              >
                <Text style={styles.sendBtnText}>Send</Text>
              </Pressable>
            </View>

            <View style={styles.quickActionRow}>
              <Pressable
                disabled={sending}
                onPress={() => void handlePasteAndSend()}
                style={styles.quickPill}
              >
                <Text style={styles.quickPillText}>Paste</Text>
              </Pressable>
              <Pressable
                disabled={sending}
                onPress={() => void handlePickImage()}
                style={styles.quickPill}
              >
                <Text style={styles.quickPillText}>Photo</Text>
              </Pressable>
              <Pressable
                disabled={sending}
                onPress={() => void handlePickFile()}
                style={styles.quickPill}
              >
                <Text style={styles.quickPillText}>File</Text>
              </Pressable>
            </View>
          </Glass>
        </KeyboardAvoidingView>
      )}

      <ImageLightbox
        uri={lightboxItem?.previewUri ?? null}
        caption={lightboxItem?.payload}
        onClose={() => setLightboxItem(null)}
      />
    </View>
  );
}

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { errorMessage: string | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { errorMessage: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { errorMessage: error?.message || "Unexpected startup error" };
  }

  render() {
    if (this.state.errorMessage) {
      return (
        <View
          style={[
            styles.root,
            { alignItems: "center", justifyContent: "center", padding: 24 },
          ]}
        >
          <Text style={styles.emptyTitle}>hoff hit an error</Text>
          <Text style={[styles.emptySub, { textAlign: "center" }]}>
            {this.state.errorMessage}
          </Text>
        </View>
      );
    }
    return this.props.children;
  }
}

export default function App() {
  // Geist / Geist Mono / Instrument Serif. Render as soon as they load; if loading fails, the app
  // falls back to system fonts rather than staying blank.
  const [fontsLoaded, fontError] = useFonts({
    Geist_400Regular,
    Geist_500Medium,
    Geist_600SemiBold,
    GeistMono_400Regular,
    GeistMono_500Medium,
    InstrumentSerif_400Regular_Italic,
  });
  if (!fontsLoaded && !fontError) {
    return <View style={{ flex: 1, backgroundColor: PALETTE.paper }} />;
  }
  return (
    <SafeAreaProvider>
      <AppErrorBoundary>
        <HoffMobileScreen />
      </AppErrorBoundary>
    </SafeAreaProvider>
  );
}

/** Download state of a received file: not yet, in progress, saved (tap opens it), or failed (why + retry). */
function FileHint({ item, busy, accent }: { item: MobileHandoffItem; busy: boolean; accent: string }) {
  if (busy) {
    return <Text style={styles.itemHint}>{item.downloadState === "saved" ? "Opening…" : "Downloading…"}</Text>;
  }
  if (item.downloadState === "saved") {
    return (
      <Text style={[styles.itemHint, { color: accent }]}>
        ✓ Saved to Downloads/hoff · tap to open
      </Text>
    );
  }
  if (item.downloadState === "failed") {
    return (
      <Text style={[styles.itemHint, { color: PALETTE.red }]} numberOfLines={3}>
        Couldn't download: {item.downloadError ?? "unknown error"} · tap to retry
      </Text>
    );
  }
  return (
    <Text style={styles.itemHint}>{item.kind === "image_handoff" ? "Tap to view" : "Tap to save to Downloads"}</Text>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: PALETTE.paper,
  },
  topHeader: {
    paddingHorizontal: 18,
    paddingBottom: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  brandGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  brandRing: {
    width: 13,
    height: 13,
    borderRadius: 999,
    borderWidth: 2.2,
    borderColor: PALETTE.ink,
  },
  brandTitle: {
    fontFamily: FONT.semibold,
    fontSize: 18,
    letterSpacing: -0.5,
    color: PALETTE.ink,
  },
  liveLabel: {
    fontFamily: FONT.mono,
    fontSize: 9.5,
    letterSpacing: 0.9,
    color: PALETTE.inkSecondary,
  },
  tourBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: "rgba(237, 235, 229, 0.06)",
    borderWidth: 1,
    borderColor: "rgba(237, 235, 229, 0.09)",
  },
  tourBtnText: {
    fontFamily: FONT.regular,
    fontSize: 11.5,
    color: PALETTE.inkSecondary,
  },
  statusLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    paddingHorizontal: 18,
    paddingBottom: 12,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 999,
  },
  statusText: {
    flexShrink: 1,
    fontFamily: FONT.mono,
    fontSize: 11,
    color: PALETTE.inkSecondary,
  },
  topicStripText: {
    fontFamily: FONT.mono,
    fontSize: 11,
    color: PALETTE.inkMuted,
  },
  topicStripCount: {
    fontFamily: FONT.mono,
    fontSize: 11,
    color: PALETTE.inkMuted,
  },
  syncAlertBar: {
    marginHorizontal: 16,
    marginBottom: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    backgroundColor: "rgba(226, 201, 143, 0.07)",
    borderWidth: 1,
    borderColor: "rgba(226, 201, 143, 0.18)",
  },
  syncAlertText: {
    fontFamily: FONT.medium,
    fontSize: 12,
    color: PALETTE.amber,
  },

  listContent: {
    paddingHorizontal: 16,
    gap: 8,
  },
  emptyCard: {
    marginTop: 28,
    borderRadius: 20,
    padding: 22,
    backgroundColor: PALETTE.surface,
    borderWidth: 1,
    borderColor: PALETTE.line,
  },
  emptyTitle: {
    fontFamily: FONT.semibold,
    fontSize: 16,
    color: PALETTE.ink,
  },
  emptySub: {
    marginTop: 6,
    fontFamily: FONT.regular,
    fontSize: 13.5,
    lineHeight: 20,
    color: PALETTE.inkSecondary,
  },
  itemCard: {
    borderRadius: 16,
    paddingHorizontal: 14,
    paddingVertical: 12,
    backgroundColor: PALETTE.surface,
    borderWidth: 1,
    borderColor: PALETTE.line,
    gap: 7,
  },
  itemCardPressed: {
    backgroundColor: PALETTE.surfaceRaised,
  },
  itemMeta: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  badge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    backgroundColor: "rgba(237, 235, 229, 0.06)",
  },
  badgeText: {
    fontFamily: FONT.mono,
    fontSize: 9.5,
    letterSpacing: 1,
    color: PALETTE.inkSecondary,
  },
  itemTime: {
    fontFamily: FONT.mono,
    fontSize: 11,
    color: PALETTE.inkMuted,
  },
  itemPayload: {
    fontFamily: FONT.regular,
    fontSize: 14,
    lineHeight: 20,
    color: PALETTE.ink,
  },
  itemHint: {
    fontFamily: FONT.regular,
    fontSize: 11.5,
    color: PALETTE.inkMuted,
  },
  imagePreviewWrap: {
    gap: 8,
  },
  imagePreview: {
    width: "100%",
    height: 168,
    borderRadius: 12,
    backgroundColor: PALETTE.paper,
  },
  imageMetaText: {
    fontFamily: FONT.mono,
    fontSize: 11,
    color: PALETTE.inkSecondary,
  },
  composerDock: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    paddingTop: 12,
    paddingHorizontal: 16,
    borderTopWidth: 1,
    borderTopColor: "rgba(237, 235, 229, 0.1)",
    backgroundColor: "rgba(10, 10, 9, 0.85)",
    gap: 9,
  },
  inputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  composerInput: {
    flex: 1,
    height: 42,
    borderRadius: 14,
    paddingHorizontal: 14,
    backgroundColor: PALETTE.surface,
    borderWidth: 1,
    borderColor: PALETTE.lineStrong,
    fontFamily: FONT.regular,
    fontSize: 14,
    color: PALETTE.ink,
  },
  sendBtn: {
    height: 42,
    paddingHorizontal: 18,
    borderRadius: 14,
    backgroundColor: PALETTE.ink,
    alignItems: "center",
    justifyContent: "center",
  },
  sendBtnDisabled: {
    opacity: 0.35,
  },
  sendBtnText: {
    fontFamily: FONT.semibold,
    fontSize: 13.5,
    color: PALETTE.paper,
  },
  quickActionRow: {
    flexDirection: "row",
    gap: 8,
  },
  quickPill: {
    height: 32,
    paddingHorizontal: 13,
    borderRadius: 999,
    backgroundColor: "rgba(237, 235, 229, 0.07)",
    borderWidth: 1,
    borderColor: "rgba(237, 235, 229, 0.1)",
    alignItems: "center",
    justifyContent: "center",
  },
  quickPillText: {
    fontFamily: FONT.medium,
    fontSize: 12,
    color: PALETTE.inkSecondary,
  },
});
