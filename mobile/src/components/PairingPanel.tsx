import React, { useRef, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { isRelaySupported, pairWithUri } from "../nativeSync";
import { parsePairingUri } from "../protocol";
import { FONT, PALETTE } from "../theme";

interface PairingPanelProps {
  pairedDeviceName: string | null;
  onPaired: (deviceName: string) => void;
  accent: string;
}

/**
 * Scan the desktop's QR code (or paste its `hoff://pair?...` code) to import the shared topic + key.
 * The code is validated in JS for instant feedback, then re-validated and stored natively.
 */
export function PairingPanel({ pairedDeviceName, onPaired, accent }: PairingPanelProps) {
  const [permission, requestPermission] = useCameraPermissions();
  const [scanning, setScanning] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // onBarcodeScanned can fire many times per second; only handle the first hit.
  const handled = useRef(false);

  const submit = async (raw: string) => {
    setError(null);
    if (!parsePairingUri(raw)) {
      setError("That isn't a hoff pairing code. Copy it from hoff on your PC → Actions → Phone Pairing.");
      handled.current = false;
      return;
    }
    if (!isRelaySupported) {
      setError("Pairing is Android-only for now. iOS support is coming.");
      return;
    }
    setBusy(true);
    try {
      const name = await pairWithUri(raw);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setScanning(false);
      setCode("");
      onPaired(name);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Pairing failed");
      handled.current = false;
    } finally {
      setBusy(false);
    }
  };

  const startScan = async () => {
    setError(null);
    if (!permission?.granted) {
      const res = await requestPermission();
      if (!res.granted) {
        setError("Camera access is off. Paste the pairing code instead.");
        return;
      }
    }
    handled.current = false;
    setScanning(true);
  };

  return (
    <View style={styles.card}>
      {pairedDeviceName ? (
        <View style={styles.pairedRow}>
          <View style={[styles.dot, { backgroundColor: accent }]} />
          <Text style={styles.pairedText}>
            Paired with <Text style={styles.pairedName}>{pairedDeviceName}</Text> · end-to-end encrypted
          </Text>
        </View>
      ) : null}

      {scanning ? (
        <View style={styles.cameraWrap}>
          <CameraView
            style={StyleSheet.absoluteFill}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
            onBarcodeScanned={({ data }) => {
              if (handled.current || busy) return;
              handled.current = true;
              void submit(data);
            }}
          />
          <View style={[styles.reticle, { borderColor: accent }]} pointerEvents="none" />
          <Pressable onPress={() => setScanning(false)} style={styles.cancelScan} hitSlop={8}>
            <Text style={styles.cancelScanText}>Cancel</Text>
          </Pressable>
        </View>
      ) : (
        <Pressable
          onPress={() => void startScan()}
          style={({ pressed }) => [styles.primaryBtn, pressed && { opacity: 0.85 }]}
        >
          <Text style={styles.primaryText}>
            {pairedDeviceName ? "Re-pair: scan new QR" : "Scan QR from your PC"}
          </Text>
        </Pressable>
      )}

      <Text style={styles.label}>or paste the pairing code</Text>
      <View style={styles.inputRow}>
        <TextInput
          value={code}
          onChangeText={setCode}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder="hoff://pair?v=1&t=…"
          placeholderTextColor={PALETTE.inkMuted}
          style={styles.input}
        />
        <Pressable
          onPress={async () => {
            const clip = await Clipboard.getStringAsync();
            if (clip.trim()) {
              setCode(clip.trim());
              void submit(clip.trim());
            }
          }}
          style={styles.smallBtn}
        >
          <Text style={styles.smallBtnText}>Paste</Text>
        </Pressable>
        <Pressable
          disabled={!code.trim() || busy}
          onPress={() => void submit(code)}
          style={[styles.smallBtn, (!code.trim() || busy) && { opacity: 0.4 }]}
        >
          {busy ? <ActivityIndicator size="small" color={PALETTE.ink} /> : <Text style={styles.smallBtnText}>Pair</Text>}
        </Pressable>
      </View>

      {error ? <Text style={styles.error}>{error}</Text> : null}
      <Text style={styles.hint}>
        On your PC: hoff → Actions → Phone Pairing → Show QR. The code holds a private channel and key;
        don't share it.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 18,
    padding: 16,
    backgroundColor: PALETTE.surface,
    borderWidth: 1,
    borderColor: PALETTE.lineStrong,
    gap: 10,
  },
  pairedRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  dot: { width: 8, height: 8, borderRadius: 999 },
  pairedText: { fontFamily: FONT.regular, fontSize: 12.5, color: PALETTE.inkSecondary, flexShrink: 1 },
  pairedName: { color: PALETTE.ink, fontFamily: FONT.semibold },
  cameraWrap: {
    height: 240,
    borderRadius: 14,
    overflow: "hidden",
    backgroundColor: PALETTE.paper,
    alignItems: "center",
    justifyContent: "center",
  },
  reticle: { width: 170, height: 170, borderRadius: 18, borderWidth: 2 },
  cancelScan: {
    position: "absolute",
    bottom: 10,
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 999,
    backgroundColor: "rgba(10,10,9,0.7)",
  },
  cancelScanText: { color: PALETTE.ink, fontFamily: FONT.medium, fontSize: 12.5 },
  primaryBtn: {
    height: 44,
    borderRadius: 12,
    backgroundColor: PALETTE.ink,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryText: { fontFamily: FONT.semibold, fontSize: 14, color: PALETTE.paper },
  label: { fontFamily: FONT.medium, fontSize: 12, color: PALETTE.inkSecondary, marginTop: 2 },
  inputRow: { flexDirection: "row", gap: 8, alignItems: "center" },
  input: {
    flex: 1,
    height: 42,
    borderRadius: 12,
    paddingHorizontal: 12,
    backgroundColor: PALETTE.paper,
    borderWidth: 1,
    borderColor: PALETTE.line,
    fontFamily: FONT.mono,
    fontSize: 12,
    color: PALETTE.ink,
  },
  smallBtn: {
    height: 42,
    minWidth: 58,
    paddingHorizontal: 12,
    borderRadius: 12,
    backgroundColor: "rgba(237, 235, 229, 0.08)",
    borderWidth: 1,
    borderColor: PALETTE.lineStrong,
    alignItems: "center",
    justifyContent: "center",
  },
  smallBtnText: { fontFamily: FONT.semibold, fontSize: 13, color: PALETTE.ink },
  error: { fontFamily: FONT.regular, fontSize: 12, lineHeight: 17, color: PALETTE.red },
  hint: { fontFamily: FONT.regular, fontSize: 12, lineHeight: 17, color: PALETTE.inkMuted },
});
