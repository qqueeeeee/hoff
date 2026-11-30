import { Linking, NativeModules, Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";

const DEVICE_ID_STORAGE_KEY = "hoff.deviceId.v1";
let cachedDeviceId: string | null = null;

export interface NativeSyncStatus {
  bridgeAvailable: boolean;
  serviceRunning: boolean;
  notificationsEnabled: boolean;
  batteryUnrestricted: boolean;
  sseConnected: boolean;
  topic: string;
}

interface HoffSyncBridgeType {
  startSync(topic: string): Promise<boolean>;
  stopSync(): Promise<boolean>;
  saveTopic(topic: string): void;
  getDeviceId(): Promise<string>;
  setAppForeground(inForeground: boolean): void;
  isSyncRunning(): Promise<boolean>;
  getSyncStatus(): Promise<NativeSyncStatus>;
  requestIgnoreBatteryOptimizations(): Promise<boolean>;
  openNotificationSettings(): Promise<boolean>;
}

const bridge = NativeModules.HoffSyncBridge as HoffSyncBridgeType | undefined;

export async function startNativeBackgroundSync(topic: string): Promise<boolean> {
  if (Platform.OS !== "android" || !bridge) return false;
  try {
    return await bridge.startSync(topic);
  } catch {
    return false;
  }
}

export async function stopNativeBackgroundSync(): Promise<boolean> {
  if (Platform.OS !== "android" || !bridge) return false;
  try {
    return await bridge.stopSync();
  } catch {
    return false;
  }
}

export function notifyNativeAppForeground(inForeground: boolean): void {
  if (Platform.OS !== "android" || !bridge) return;
  try {
    bridge.setAppForeground(inForeground);
  } catch {
    // No-op if native bridge not present
  }
}

export function saveNativeTopic(topic: string): void {
  if (Platform.OS !== "android" || !bridge?.saveTopic) return;
  try {
    bridge.saveTopic(topic);
  } catch {
    // No-op if native bridge not present
  }
}

export async function getNativeSyncStatus(): Promise<NativeSyncStatus | null> {
  if (Platform.OS !== "android") return null;
  if (!bridge?.getSyncStatus) {
    return {
      bridgeAvailable: false,
      serviceRunning: false,
      notificationsEnabled: false,
      batteryUnrestricted: false,
      sseConnected: false,
      topic: "",
    };
  }
  try {
    return await bridge.getSyncStatus();
  } catch {
    return {
      bridgeAvailable: false,
      serviceRunning: false,
      notificationsEnabled: false,
      batteryUnrestricted: false,
      sseConnected: false,
      topic: "",
    };
  }
}

export async function requestBatteryOptimizationExemption(): Promise<boolean> {
  if (Platform.OS !== "android" || !bridge?.requestIgnoreBatteryOptimizations) {
    return false;
  }
  try {
    return await bridge.requestIgnoreBatteryOptimizations();
  } catch {
    return false;
  }
}

export async function getMobileDeviceId(): Promise<string> {
  if (cachedDeviceId) return cachedDeviceId;

  if (Platform.OS === "android" && bridge?.getDeviceId) {
    try {
      const nativeId = (await bridge.getDeviceId()).trim();
      if (nativeId) {
        cachedDeviceId = nativeId;
        return nativeId;
      }
    } catch {
      // Fall back to AsyncStorage
    }
  }

  try {
    const existing = (await AsyncStorage.getItem(DEVICE_ID_STORAGE_KEY))?.trim();
    if (existing) {
      cachedDeviceId = existing;
      return existing;
    }
    const generated = `mob_${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`;
    await AsyncStorage.setItem(DEVICE_ID_STORAGE_KEY, generated);
    cachedDeviceId = generated;
    return generated;
  } catch {
    return "mob_fallback";
  }
}

export async function openAppNotificationSettings(): Promise<void> {
  if (Platform.OS === "android" && bridge?.openNotificationSettings) {
    try {
      await bridge.openNotificationSettings();
      return;
    } catch {
      // Fallback below
    }
  }
  await Linking.openSettings();
}
