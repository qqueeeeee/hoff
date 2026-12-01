import { Linking, NativeModules, Platform } from "react-native";

/**
 * JS bridge to the native Android module (`HoffSyncModule.kt`). All crypto and relay I/O is
 * native; the pairing key never enters JS. iOS has no native module yet, so the relay functions
 * reject there (see `isRelaySupported`).
 */

export interface NativeSyncStatus {
  bridgeAvailable: boolean;
  serviceRunning: boolean;
  notificationsEnabled: boolean;
  batteryUnrestricted: boolean;
  sseConnected: boolean;
  paired: boolean;
  pairedDeviceName?: string | null;
  /** Name the PC reported in its `hello` (empty until the PC has answered on this pairing). */
  linkedName?: string | null;
  /** When the PC was last heard from (ms since epoch, 0 = never). */
  linkSeenMs?: number;
}

/** The relay in use and its own settings (0 = unknown). */
export interface RelayInfo {
  host: string;
  customServer: boolean;
  hasToken: boolean;
  /** Largest file the server takes, bytes. */
  fileLimit: number;
  /** How long the server keeps files, seconds. */
  retentionSecs: number;
  lanEnabled: boolean;
}

export interface PairingState {
  paired: boolean;
  deviceName?: string | null;
  /** Relay host (no token), e.g. "ntfy.sh". */
  server?: string | null;
  customServer?: boolean;
  /** "Wi-Fi direct": try the PC on the local network before the relay. */
  lanEnabled?: boolean;
}

interface HoffSyncBridgeType {
  getPairing(): Promise<PairingState>;
  pairWithUri(uri: string): Promise<{ deviceName: string }>;
  unpair(): Promise<boolean>;
  setLanEnabled(enabled: boolean): Promise<boolean>;
  getRelayInfo(refresh: boolean): Promise<RelayInfo>;
  checkLink(): Promise<boolean>;
  sendText(text: string): Promise<{ kind: string; payload: string }>;
  sendFile(uri: string, fileName: string | null, mime: string | null): Promise<string>;
  fetchFeed(since: string): Promise<string>;
  downloadAndOpen(envelopeJson: string, attachmentUrl: string): Promise<string>;
  decryptToCache(envelopeJson: string, attachmentUrl: string): Promise<string>;
  startSync(): Promise<boolean>;
  stopSync(): Promise<boolean>;
  getDeviceId(): Promise<string>;
  setAppForeground(inForeground: boolean): void;
  isSyncRunning(): Promise<boolean>;
  getSyncStatus(): Promise<NativeSyncStatus>;
  requestIgnoreBatteryOptimizations(): Promise<boolean>;
  openNotificationSettings(): Promise<boolean>;
}

const bridge = NativeModules.HoffSyncBridge as HoffSyncBridgeType | undefined;

export const isRelaySupported = Platform.OS === "android" && Boolean(bridge);

export function requireBridge(): HoffSyncBridgeType {
  if (Platform.OS !== "android" || !bridge) {
    throw new Error("hoff sync isn't available on this platform yet");
  }
  return bridge;
}

const OFFLINE_STATUS: NativeSyncStatus = {
  bridgeAvailable: false,
  serviceRunning: false,
  notificationsEnabled: false,
  batteryUnrestricted: false,
  sseConnected: false,
  paired: false,
};

export async function getPairingState(): Promise<PairingState> {
  if (!isRelaySupported) return { paired: false };
  try {
    return await requireBridge().getPairing();
  } catch {
    return { paired: false };
  }
}

/** Throws with a user-readable message if the code is invalid. */
export async function pairWithUri(uri: string): Promise<string> {
  const res = await requireBridge().pairWithUri(uri.trim());
  return res.deviceName;
}

export async function setLanEnabled(enabled: boolean): Promise<boolean> {
  return requireBridge().setLanEnabled(enabled);
}

/** Cached relay info; `refresh` asks the server again (falls back to the cache offline). */
export async function getRelayInfo(refresh = false): Promise<RelayInfo | null> {
  if (!isRelaySupported) return null;
  try {
    return await requireBridge().getRelayInfo(refresh);
  } catch {
    return null;
  }
}

export async function unpair(): Promise<void> {
  if (!isRelaySupported) return;
  await requireBridge().unpair();
}

/** Re-sends the link-check hello; the PC's answer shows up in getNativeSyncStatus().linkSeenMs. */
export async function checkLink(): Promise<void> {
  await requireBridge().checkLink();
}

export async function startNativeBackgroundSync(): Promise<boolean> {
  if (!isRelaySupported) return false;
  try {
    return await requireBridge().startSync();
  } catch {
    return false;
  }
}

export async function stopNativeBackgroundSync(): Promise<boolean> {
  if (!isRelaySupported) return false;
  try {
    return await requireBridge().stopSync();
  } catch {
    return false;
  }
}

export function notifyNativeAppForeground(inForeground: boolean): void {
  if (!isRelaySupported) return;
  try {
    requireBridge().setAppForeground(inForeground);
  } catch {
    // No-op if native bridge not present
  }
}

export async function getNativeSyncStatus(): Promise<NativeSyncStatus | null> {
  if (Platform.OS !== "android") return null;
  if (!bridge?.getSyncStatus) return OFFLINE_STATUS;
  try {
    return await bridge.getSyncStatus();
  } catch {
    return OFFLINE_STATUS;
  }
}

export async function requestBatteryOptimizationExemption(): Promise<boolean> {
  if (!isRelaySupported) return false;
  try {
    return await requireBridge().requestIgnoreBatteryOptimizations();
  } catch {
    return false;
  }
}

export async function openAppNotificationSettings(): Promise<void> {
  if (isRelaySupported) {
    try {
      await requireBridge().openNotificationSettings();
      return;
    } catch {
      // Fallback below
    }
  }
  await Linking.openSettings();
}
