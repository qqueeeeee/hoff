import { Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as BackgroundTask from "expo-background-task";
import * as Notifications from "expo-notifications";
import * as TaskManager from "expo-task-manager";
import { getMobileDeviceId } from "./nativeSync";
import {
  DEFAULT_NTFY_TOPIC,
  type MobileHandoffItem,
  isOwnSender,
  pollTopic,
} from "./ntfy";

export const ANDROID_CHANNEL_ID = "hoff_handoffs";
export const BACKGROUND_SYNC_TASK = "HOFF_BACKGROUND_SYNC";

export const NOTIF_ACTION_COPY = "COPY_HANDOFF";
export const NOTIF_ACTION_OPEN = "OPEN_HANDOFF";

const CATEGORY_LINK = "HOFF_LINK";
const CATEGORY_TEXT = "HOFF_TEXT";
const CATEGORY_FILE = "HOFF_FILE";

const BG_SEEN_IDS_KEY = "hoff.bg.seenIds.v1";
const BG_LAST_SEC_KEY = "hoff.bg.lastSec.v1";
const TOPIC_KEY = "hoff.topic.v1";

let handlerConfigured = false;

export function categoryForItem(item: MobileHandoffItem): string {
  switch (item.kind) {
    case "youtube_handoff":
    case "url_handoff":
      return CATEGORY_LINK;
    case "file_handoff":
    case "image_handoff":
      return CATEGORY_FILE;
    default:
      return CATEGORY_TEXT;
  }
}

export function titleForItem(item: MobileHandoffItem): string {
  switch (item.kind) {
    case "youtube_handoff":
      return "YouTube Handoff";
    case "url_handoff":
      return "Link Handoff";
    case "image_handoff":
      return "Screenshot Handoff";
    case "file_handoff":
      return "File Handoff";
    default:
      return "Text Handoff";
  }
}

export async function initializeNotifications(): Promise<boolean> {
  if (!handlerConfigured) {
    handlerConfigured = true;
    Notifications.setNotificationHandler({
      handleNotification: async () => ({
        shouldShowBanner: true,
        shouldShowList: true,
        shouldPlaySound: true,
        shouldSetBadge: false,
      }),
    });
  }

  if (Platform.OS === "android") {
    await Notifications.setNotificationChannelAsync(ANDROID_CHANNEL_ID, {
      name: "hoff Handoffs",
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 140, 80, 140],
      lightColor: "#7cd4b3",
      enableVibrate: true,
      showBadge: false,
    });
  }

  await Promise.all([
    Notifications.setNotificationCategoryAsync(CATEGORY_LINK, [
      {
        identifier: NOTIF_ACTION_COPY,
        buttonTitle: "Copy",
        options: { opensAppToForeground: true },
      },
      {
        identifier: NOTIF_ACTION_OPEN,
        buttonTitle: "Open",
        options: { opensAppToForeground: true },
      },
    ]),
    Notifications.setNotificationCategoryAsync(CATEGORY_TEXT, [
      {
        identifier: NOTIF_ACTION_COPY,
        buttonTitle: "Copy",
        options: { opensAppToForeground: true },
      },
    ]),
    Notifications.setNotificationCategoryAsync(CATEGORY_FILE, [
      {
        identifier: NOTIF_ACTION_OPEN,
        buttonTitle: "Download",
        options: { opensAppToForeground: true },
      },
      {
        identifier: NOTIF_ACTION_COPY,
        buttonTitle: "Copy Info",
        options: { opensAppToForeground: true },
      },
    ]),
  ]);

  const existing = await Notifications.getPermissionsAsync();
  let status = existing.status;
  if (status !== "granted") {
    const req = await Notifications.requestPermissionsAsync();
    status = req.status;
  }
  return status === "granted";
}

export async function presentHandoffNotification(
  item: MobileHandoffItem,
): Promise<void> {
  await Notifications.scheduleNotificationAsync({
    content: {
      title: titleForItem(item),
      body: item.payload,
      categoryIdentifier: categoryForItem(item),
      sound: true,
      data: {
        item,
      },
      ...(Platform.OS === "android"
        ? { channelId: ANDROID_CHANNEL_ID }
        : {}),
    },
    trigger: null,
  });
}

try {
  if (!TaskManager.isTaskDefined(BACKGROUND_SYNC_TASK)) {
    TaskManager.defineTask(BACKGROUND_SYNC_TASK, async () => {
      try {
        const [savedTopic, savedLastSec, savedSeenRaw] = await Promise.all([
          AsyncStorage.getItem(TOPIC_KEY),
          AsyncStorage.getItem(BG_LAST_SEC_KEY),
          AsyncStorage.getItem(BG_SEEN_IDS_KEY),
        ]);

        const topic = savedTopic?.trim() || DEFAULT_NTFY_TOPIC;
        const since = savedLastSec
          ? String(Math.max(0, Number(savedLastSec) - 2))
          : "15m";
        const seenList: string[] = savedSeenRaw
          ? (JSON.parse(savedSeenRaw) as string[])
          : [];
        const seenSet = new Set(seenList);

        const [fetched, myDeviceId] = await Promise.all([
          pollTopic(topic, since),
          getMobileDeviceId(),
        ]);
        const fresh = fetched.filter(
          (it) => !seenSet.has(it.id) && !isOwnSender(it, myDeviceId),
        );

        for (const item of fresh.slice(0, 3)) {
          await presentHandoffNotification(item);
        }

        for (const it of fetched) seenSet.add(it.id);
        const nextSeen = Array.from(seenSet).slice(-120);
        await Promise.all([
          AsyncStorage.setItem(
            BG_LAST_SEC_KEY,
            String(Math.floor(Date.now() / 1000)),
          ),
          AsyncStorage.setItem(BG_SEEN_IDS_KEY, JSON.stringify(nextSeen)),
        ]);

        return BackgroundTask.BackgroundTaskResult.Success;
      } catch {
        return BackgroundTask.BackgroundTaskResult.Failed;
      }
    });
  }
} catch {
  // Ignore if TaskManager native bridge is unavailable in this environment
}

export async function registerBackgroundSync(): Promise<void> {
  try {
    // Android uses native HoffSyncService (SSE foreground service). Running WorkManager
    // alongside it with a separate seen-ID store causes delayed duplicate notifications.
    if (Platform.OS === "android") {
      const already = await TaskManager.isTaskRegisteredAsync(
        BACKGROUND_SYNC_TASK,
      );
      if (already) {
        await BackgroundTask.unregisterTaskAsync(BACKGROUND_SYNC_TASK);
      }
      return;
    }

    const status = await BackgroundTask.getStatusAsync();
    if (status !== BackgroundTask.BackgroundTaskStatus.Available) {
      return;
    }
    const already = await TaskManager.isTaskRegisteredAsync(
      BACKGROUND_SYNC_TASK,
    );
    if (!already) {
      await BackgroundTask.registerTaskAsync(BACKGROUND_SYNC_TASK, {
        minimumInterval: 15,
      });
    }
  } catch {
    // Graceful no-op on simulators or restricted environments
  }
}
