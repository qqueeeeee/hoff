const fs = require("fs");
const path = require("path");
const {
  withAndroidManifest,
  withDangerousMod,
  withMainApplication,
} = require("expo/config-plugins");

const PACKAGE_NAME = "com.hoff.mobile";

// Native Kotlin sources live in ./android/*.kt (real files, so they get syntax highlighting and no
// template-string escaping). This plugin copies them into the generated android/ project.
const KOTLIN_SOURCES_DIR = path.join(__dirname, "android");

function ensurePermission(manifest, name) {
  manifest["uses-permission"] = manifest["uses-permission"] || [];
  const exists = manifest["uses-permission"].some(
    (p) => p.$ && p.$["android:name"] === name,
  );
  if (!exists) {
    manifest["uses-permission"].push({ $: { "android:name": name } });
  }
}

module.exports = function withHoffSyncService(config) {
  config = withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults.manifest;
    ensurePermission(manifest, "android.permission.FOREGROUND_SERVICE");
    ensurePermission(manifest, "android.permission.FOREGROUND_SERVICE_REMOTE_MESSAGING");
    ensurePermission(manifest, "android.permission.RECEIVE_BOOT_COMPLETED");
    ensurePermission(manifest, "android.permission.POST_NOTIFICATIONS");
    ensurePermission(manifest, "android.permission.WAKE_LOCK");
    ensurePermission(manifest, "android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS");
    // HoffLan only uses the direct LAN path on Wi-Fi/Ethernet.
    ensurePermission(manifest, "android.permission.ACCESS_NETWORK_STATE");

    const app = manifest.application?.[0];
    if (app) {
      // The direct LAN transport talks plain HTTP to the PC's private IP. Every payload is sealed with
      // the pairing key (protocol/PROTOCOL.md §5), so TLS would add certificates without adding secrecy.
      app.$ = app.$ || {};
      app.$["android:usesCleartextTraffic"] = "true";
      app.service = (app.service || []).filter(
        (s) => s.$?.["android:name"] !== ".HoffSyncService",
      );
      app.service.push({
        $: {
          "android:name": ".HoffSyncService",
          "android:enabled": "true",
          "android:exported": "false",
          "android:stopWithTask": "false",
          "android:process": ":sync",
          "android:foregroundServiceType": "remoteMessaging",
        },
      });

      app.activity = (app.activity || []).filter(
        (a) => a.$?.["android:name"] !== ".HoffShareActivity",
      );
      app.activity.push({
        $: {
          "android:name": ".HoffShareActivity",
          "android:label": "hoff",
          "android:exported": "true",
          "android:excludeFromRecents": "true",
          "android:noHistory": "true",
          "android:theme": "@android:style/Theme.Translucent.NoTitleBar",
        },
        "intent-filter": [
          {
            action: [{ $: { "android:name": "android.intent.action.SEND" } }],
            category: [{ $: { "android:name": "android.intent.category.DEFAULT" } }],
            data: [{ $: { "android:mimeType": "text/plain" } }],
          },
          {
            action: [{ $: { "android:name": "android.intent.action.SEND" } }],
            category: [{ $: { "android:name": "android.intent.category.DEFAULT" } }],
            data: [{ $: { "android:mimeType": "image/*" } }],
          },
          {
            action: [{ $: { "android:name": "android.intent.action.SEND" } }],
            category: [{ $: { "android:name": "android.intent.category.DEFAULT" } }],
            data: [{ $: { "android:mimeType": "*/*" } }],
          },
          {
            action: [{ $: { "android:name": "android.intent.action.SEND_MULTIPLE" } }],
            category: [{ $: { "android:name": "android.intent.category.DEFAULT" } }],
            data: [{ $: { "android:mimeType": "image/*" } }],
          },
          {
            action: [{ $: { "android:name": "android.intent.action.SEND_MULTIPLE" } }],
            category: [{ $: { "android:name": "android.intent.category.DEFAULT" } }],
            data: [{ $: { "android:mimeType": "*/*" } }],
          },
        ],
      });

      app.receiver = (app.receiver || []).filter(
        (r) =>
          r.$?.["android:name"] !== ".HoffActionReceiver" &&
          r.$?.["android:name"] !== ".HoffBootReceiver" &&
          r.$?.["android:name"] !== ".HoffDebugReceiver",
      );
      // Test control for scripts/e2e.mjs. DUMP is held only by the adb shell and the system, so no
      // other app can send these broadcasts. Addressed explicitly (-n), so no intent-filter.
      app.receiver.push({
        $: {
          "android:name": ".HoffDebugReceiver",
          "android:enabled": "true",
          "android:exported": "true",
          "android:permission": "android.permission.DUMP",
        },
      });
      app.receiver.push({
        $: {
          "android:name": ".HoffActionReceiver",
          "android:enabled": "true",
          "android:exported": "false",
        },
      });
      app.receiver.push({
        $: {
          "android:name": ".HoffBootReceiver",
          "android:enabled": "true",
          "android:exported": "false",
          "android:process": ":sync",
        },
        "intent-filter": [
          {
            action: [{ $: { "android:name": "android.intent.action.BOOT_COMPLETED" } }],
          },
        ],
      });
    }
    return cfg;
  });

  config = withMainApplication(config, (cfg) => {
    let src = cfg.modResults.contents;
    if (!src.includes("add(HoffSyncPackage())")) {
      src = src.replace(
        "// add(MyReactNativePackage())",
        "// add(MyReactNativePackage())\n          add(HoffSyncPackage())",
      );
    }
    cfg.modResults.contents = src;
    return cfg;
  });

  config = withDangerousMod(config, [
    "android",
    async (cfg) => {
      const targetDir = path.join(
        cfg.modRequest.platformProjectRoot,
        "app",
        "src",
        "main",
        "java",
        ...PACKAGE_NAME.split("."),
      );
      fs.mkdirSync(targetDir, { recursive: true });
      for (const file of fs.readdirSync(KOTLIN_SOURCES_DIR)) {
        if (!file.endsWith(".kt")) continue;
        fs.copyFileSync(path.join(KOTLIN_SOURCES_DIR, file), path.join(targetDir, file));
      }
      return cfg;
    },
  ]);

  return config;
};
