import "./style.css";
import { invoke, listen, previewView } from "./bridge";
import {
  ATMOSPHERE_THEMES,
  THEME_ORDER,
  type ThemeId,
  resolveTheme,
} from "./theme";

interface HandoffRecord {
  kind: string;
  payload: string;
  timestampMs: number;
  direction?: string;
  actionUrl?: string;
  actionPath?: string;
}

interface PairingInfo {
  uri: string;
  qrSvg: string;
  deviceName: string;
  server: string;
  customServer: boolean;
  hasToken: boolean;
  /** Largest file the relay takes, bytes (0 = unknown). */
  relayLimit: number;
  /** How long the relay keeps files, seconds (0 = unknown). */
  relayRetentionSecs: number;
}

interface DashboardSnapshot {
  firstRun: boolean;
  youtubeEnabled: boolean;
  receiveEnabled: boolean;
  receiveConnected: boolean;
  autoCopyInbound: boolean;
  theme: string;
  clipboardShortcut: string;
  pairedDeviceName: string;
  /** `ip:port` of the direct LAN server, or null if it couldn't start. */
  lanAddress: string | null;
  /** The "Wi-Fi direct" setting. */
  lanEnabled: boolean;
  /** The phone last heard from on this pairing (its `hello` or any message). */
  linkedPeer: { name: string; lastSeenMs: number } | null;
  /** Windows calls this network Public: the firewall may block Wi-Fi direct. */
  networkPublic: boolean;
  history: HandoffRecord[];
}

interface HandoffEventPayload {
  type: string;
  payload: string;
  tag?: string;
  actionUrl?: string;
  actionPath?: string;
}

type WorkspaceView = "overview" | "actions" | "activity";

interface CommandItem {
  id: string;
  label: string;
  hint: string;
  run: () => void | Promise<void>;
}

const HANDOFF_EVENT = "hoff://handoff";
const STATUS_EVENT = "hoff://status";
const FOCUS_COMPOSE_EVENT = "hoff://focus-compose";
const REFRESH_EVENT = "hoff://refresh";
const PEER_EVENT = "hoff://peer";
const TOTAL_STEPS = 4;

const KIND_BADGE: Record<string, string> = {
  youtube_handoff: "YT",
  url_handoff: "LINK",
  text_handoff: "TEXT",
  image_handoff: "IMG",
  file_handoff: "FILE",
};

const ambientLayer = document.getElementById("ambient-layer");
const heroHalo = document.getElementById("hero-halo");

const onboardingStage = document.getElementById("onboarding-stage");
const workspaceStage = document.getElementById("workspace-stage");
const stepDotsEl = document.getElementById("step-dots");
const onboardingThemesEl = document.getElementById("onboarding-themes");
const btnSkipOnboarding = document.getElementById("btn-skip-onboarding");
const btnOnboardingHide = document.getElementById("btn-onboarding-hide");
const btnStepBack = document.getElementById("btn-step-back");
const btnStepNext = document.getElementById("btn-step-next");
const stepNextLabel = document.getElementById("step-next-label");
const btnDemoFire = document.getElementById("btn-demo-fire");
const demoStatusPill = document.getElementById("demo-status-pill");
const demoPayloadUrl = document.getElementById("demo-payload-url");

const railThemesEl = document.getElementById("rail-themes");
const railStatusDot = document.getElementById("rail-status-dot");
const railStatusText = document.getElementById("rail-status-text");
const activityCountEl = document.getElementById("activity-count");
const linkDotEl = document.getElementById("link-dot");
const linkPingEl = document.getElementById("link-ping");
const linkTitleEl = document.getElementById("link-title");
const linkStateEl = document.getElementById("link-state");
const linkSubEl = document.getElementById("link-sub");
const btnLinkAction = document.getElementById("btn-link-action");
const overviewRecentEl = document.getElementById("overview-recent");
const activityListEl = document.getElementById("activity-list");
const overviewTopicEl = document.getElementById("overview-topic");
const actionsTopicUrlEl = document.getElementById("actions-topic-url");

const composeInput = document.getElementById(
  "compose-input",
) as HTMLInputElement | null;
const btnComposeSend = document.getElementById("btn-compose-send");
const btnSendClipboard = document.getElementById("btn-send-clipboard");
const btnSendFile = document.getElementById("btn-send-file");
const composeFeedback = document.getElementById("compose-feedback");
const btnActionsTest = document.getElementById("btn-actions-test");
const btnCopyTopic = document.getElementById("btn-copy-topic");
const btnToggleYoutube = document.getElementById("btn-toggle-youtube");
const toggleKnob = document.getElementById("toggle-knob");
const actionYtPill = document.getElementById("action-yt-pill");
const btnToggleReceive = document.getElementById("btn-toggle-receive");
const receiveKnob = document.getElementById("receive-knob");
const btnToggleAutocopy = document.getElementById("btn-toggle-autocopy");
const autocopyKnob = document.getElementById("autocopy-knob");
const btnToggleLan = document.getElementById("btn-toggle-lan");
const lanKnob = document.getElementById("lan-knob");
const relaySummaryEl = document.getElementById("relay-summary");
const relayModeEl = document.getElementById("relay-mode");
/** Self-hosting guide (server/README.md in the repo). */
const SELF_HOST_GUIDE_URL = "https://github.com/qqueeeeee/hoff/blob/main/server/README.md";
const btnRelayEdit = document.getElementById("btn-relay-edit");
const relayForm = document.getElementById("relay-form") as HTMLFormElement | null;
const relayServerInput = document.getElementById("relay-server") as HTMLInputElement | null;
const relayTokenInput = document.getElementById("relay-token") as HTMLInputElement | null;
const relayFeedbackEl = document.getElementById("relay-feedback");
const btnRelayDefault = document.getElementById("btn-relay-default");
const btnRelaySave = document.getElementById("btn-relay-save");
const btnReplayOnboarding = document.getElementById("btn-replay-onboarding");
const shortcutPresetsEl = document.getElementById("shortcut-presets");
const shortcutFeedbackEl = document.getElementById("shortcut-feedback");
const btnSeeAll = document.getElementById("btn-see-all");
const btnRailHide = document.getElementById("btn-rail-hide");
const btnWsHide = document.getElementById("btn-ws-hide");
const btnRailQuit = document.getElementById("btn-rail-quit");

const commandInput = document.getElementById(
  "command-input",
) as HTMLInputElement | null;
const commandMenu = document.getElementById("command-menu");

let currentStep = 0;
let activeView: WorkspaceView = "overview";
let currentTheme: ThemeId = "aurora";
let clipboardShortcut = "ctrl+alt+b";
let youtubeEnabled = true;
let receiveEnabled = true;
let receiveConnected = false;
let autoCopyInbound = true;
let lanEnabled = false;
let pairing: PairingInfo | null = null;
let resetArmedTimer: number | undefined;
let historyItems: HandoffRecord[] = [];
let inOnboarding = false;
let commandIndex = 0;
let composeFeedbackTimer: number | undefined;

function formatTime(tsMs: number): string {
  return new Date(tsMs).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatShortUrl(raw: string): string {
  return raw.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/$/, "");
}

function applyTheme(themeId: string): void {
  const theme = resolveTheme(themeId);
  currentTheme = theme.id;

  if (ambientLayer) {
    ambientLayer.style.background = theme.ambientGlow;
  }
  if (heroHalo) {
    heroHalo.style.background = theme.swatch;
  }

  renderThemePickers();
  renderDaemonStatus();
}

async function selectTheme(themeId: ThemeId): Promise<void> {
  applyTheme(themeId);
  await invoke("set_theme", { theme: themeId });
}

function renderThemePickers(): void {
  if (onboardingThemesEl) {
    onboardingThemesEl.replaceChildren();
    for (const id of THEME_ORDER) {
      const t = ATMOSPHERE_THEMES[id];
      const active = id === currentTheme;
      const card = document.createElement("button");
      card.type = "button";
      card.className = `rounded-xl p-3 text-left border transition-all cursor-pointer flex items-center gap-3 ${
        active
          ? "bg-white/[0.08] border-[#edebe5]/40 shadow-[0_8px_24px_rgba(0,0,0,0.35)]"
          : "bg-[#121210] border-[#262521] hover:border-[#3c3a35]"
      }`;

      const swatch = document.createElement("span");
      swatch.className =
        "w-8 h-8 rounded-lg shrink-0 border border-white/15 shadow-inner";
      swatch.style.background = t.swatch;

      const meta = document.createElement("div");
      meta.className = "min-w-0";

      const title = document.createElement("div");
      title.className = "text-[12.5px] font-medium text-[#edebe5]";
      title.textContent = t.name;

      const sub = document.createElement("div");
      sub.className = "text-[11px] text-[#858379] truncate";
      sub.textContent = t.subtitle;

      meta.append(title, sub);
      card.append(swatch, meta);
      card.addEventListener("click", () => void selectTheme(id));
      onboardingThemesEl.appendChild(card);
    }
  }

  if (railThemesEl) {
    railThemesEl.replaceChildren();
    for (const id of THEME_ORDER) {
      const t = ATMOSPHERE_THEMES[id];
      const active = id === currentTheme;
      const dot = document.createElement("button");
      dot.type = "button";
      dot.title = t.name;
      dot.className = `w-4 h-4 rounded-full transition-transform cursor-pointer ${
        active
          ? "ring-2 ring-[#edebe5]/80 ring-offset-2 ring-offset-[#0a0a09] scale-110"
          : "opacity-65 hover:opacity-100"
      }`;
      dot.style.background = t.swatch;
      dot.addEventListener("click", () => void selectTheme(id));
      railThemesEl.appendChild(dot);
    }
  }
}

function applySwitchVisual(
  btn: HTMLElement | null,
  knob: HTMLElement | null,
  enabled: boolean,
  dotColor: string,
): void {
  if (!btn || !knob) return;
  btn.setAttribute("aria-checked", String(enabled));
  if (enabled) {
    btn.style.backgroundColor = `${dotColor}cc`;
    knob.classList.remove("translate-x-[3px]");
    knob.classList.add("translate-x-[21px]");
  } else {
    btn.style.backgroundColor = "rgba(255,255,255,0.1)";
    knob.classList.remove("translate-x-[21px]");
    knob.classList.add("translate-x-[3px]");
  }
}

function renderDaemonStatus(): void {
  const theme = resolveTheme(currentTheme);

  if (railStatusDot && railStatusText) {
    if (receiveEnabled && receiveConnected) {
      railStatusDot.style.backgroundColor = theme.dot;
      railStatusDot.style.boxShadow = `0 0 8px ${theme.dot}aa`;
      railStatusText.textContent = "Listening";
    } else if (youtubeEnabled || receiveEnabled) {
      railStatusDot.style.backgroundColor = theme.dot;
      railStatusDot.style.boxShadow = "none";
      railStatusText.textContent = receiveEnabled ? "Connecting" : "Active";
    } else {
      railStatusDot.style.backgroundColor = "#6e6c65";
      railStatusDot.style.boxShadow = "none";
      railStatusText.textContent = "Paused";
    }
  }

  applySwitchVisual(btnToggleYoutube, toggleKnob, youtubeEnabled, theme.dot);
  applySwitchVisual(btnToggleReceive, receiveKnob, receiveEnabled, theme.dot);
  applySwitchVisual(
    btnToggleAutocopy,
    autocopyKnob,
    autoCopyInbound,
    theme.dot,
  );
  applySwitchVisual(btnToggleLan, lanKnob, lanEnabled, theme.dot);

  if (actionYtPill) {
    actionYtPill.textContent = youtubeEnabled ? "Enabled" : "Paused";
    actionYtPill.style.color = youtubeEnabled ? theme.dot : "#858379";
  }
  renderLink();
}

function renderHistoryRow(item: HandoffRecord): HTMLDivElement {
  const row = document.createElement("div");
  row.className =
    "w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left hover:bg-white/[0.04] transition-colors cursor-pointer";
  row.title = item.actionPath
    ? "Click to copy path · Show to reveal in Explorer"
    : item.actionUrl
      ? "Click to copy · Open to launch in browser"
      : "Click to copy";

  const left = document.createElement("div");
  left.className = "min-w-0 flex items-center gap-2.5";

  const tag = document.createElement("span");
  tag.className =
    "font-mono text-[10px] px-1.5 py-0.5 rounded bg-white/[0.05] text-[#a3a199] shrink-0";
  const prefix = item.direction === "inbound" ? "↓ " : "↑ ";
  tag.textContent = `${prefix}${KIND_BADGE[item.kind] ?? "HOFF"}`;

  const url = document.createElement("span");
  url.className = "text-[12.5px] text-[#edebe5] truncate";
  url.textContent =
    item.kind === "youtube_handoff" || item.kind === "url_handoff"
      ? formatShortUrl(item.payload)
      : item.payload;

  const right = document.createElement("div");
  right.className = "flex items-center gap-2 shrink-0";

  if (item.actionPath) {
    const showBtn = document.createElement("button");
    showBtn.type = "button";
    showBtn.className =
      "font-mono text-[10px] px-1.5 py-0.5 rounded bg-white/[0.07] hover:bg-white/[0.14] text-[#edebe5] transition-colors cursor-pointer";
    showBtn.textContent = "Show ↓";
    showBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void invoke("open_received_file", { path: item.actionPath });
    });
    right.appendChild(showBtn);
  } else if (item.actionUrl) {
    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className =
      "font-mono text-[10px] px-1.5 py-0.5 rounded bg-white/[0.07] hover:bg-white/[0.14] text-[#edebe5] transition-colors cursor-pointer";
    openBtn.textContent =
      item.kind === "file_handoff" || item.kind === "image_handoff"
        ? "Open ↓"
        : "Open ↗";
    openBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void invoke("open_external_url", { url: item.actionUrl });
    });
    right.appendChild(openBtn);
  }

  const time = document.createElement("span");
  time.className = "font-mono text-[10.5px] text-[#6e6c65] shrink-0";
  time.textContent = formatAgo(item.timestampMs);
  time.title = formatTime(item.timestampMs);

  left.append(tag, url);
  right.appendChild(time);
  row.append(left, right);

  row.addEventListener("click", async () => {
    const copyValue = item.actionPath ?? item.actionUrl ?? item.payload;
    try {
      await navigator.clipboard.writeText(copyValue);
      time.textContent = "Copied";
    } catch {
      time.textContent = "Copy failed";
    }
    window.setTimeout(() => {
      time.textContent = formatAgo(item.timestampMs);
    }, 1200);
  });

  return row;
}

/** "now", "4m", "2h", "3d" — compact, like a mail client. */
function formatAgo(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 45) return "now";
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

let linkedPeer: DashboardSnapshot["linkedPeer"] = null;
let lanAddress: string | null = null;
let networkPublic = false;

/** The link card: is a phone paired and heard from, is the relay up, is Wi-Fi direct available. */
function renderLink(): void {
  const theme = resolveTheme(currentTheme);
  const setDot = (color: string, live: boolean): void => {
    if (linkDotEl) linkDotEl.style.backgroundColor = color;
    if (linkPingEl) {
      linkPingEl.classList.toggle("hidden", !live);
      linkPingEl.style.backgroundColor = color;
    }
  };
  const transport = !lanEnabled || !lanAddress
    ? `via ${relayHost()}`
    : networkPublic
      ? "relay only · this Wi-Fi is set to Public"
      : `Wi-Fi direct on ${lanAddress.split(":")[0]}`;

  if (!linkedPeer) {
    setDot("#4a4943", false);
    if (linkTitleEl) linkTitleEl.textContent = "No phone linked yet";
    if (linkStateEl) linkStateEl.textContent = "";
    if (linkSubEl) linkSubEl.textContent = "Scan the pairing code with the hoff app";
    if (btnLinkAction) {
      btnLinkAction.textContent = "Pair phone";
      btnLinkAction.classList.remove("hidden");
    }
    return;
  }
  if (btnLinkAction) {
    // Offer the one fix the user can make: switch the network to Private.
    btnLinkAction.textContent = "Fix Wi-Fi";
    btnLinkAction.classList.toggle("hidden", !(lanEnabled && networkPublic));
  }
  if (linkTitleEl) linkTitleEl.textContent = linkedPeer.name || "Phone";
  const seen = formatAgo(linkedPeer.lastSeenMs);
  const seenLabel = seen === "now" ? "seen just now" : `seen ${seen} ago`;
  if (!receiveEnabled) {
    setDot("#858379", false);
    if (linkStateEl) linkStateEl.textContent = "paused";
    if (linkSubEl) linkSubEl.textContent = `Receiving is off · ${seenLabel}`;
  } else if (!receiveConnected) {
    setDot("#e2c98f", false);
    if (linkStateEl) linkStateEl.textContent = "reconnecting";
    if (linkSubEl) linkSubEl.textContent = `Relay unreachable, retrying · ${seenLabel}`;
  } else {
    setDot(theme.dot, true);
    if (linkStateEl) linkStateEl.textContent = "linked";
    if (linkSubEl) linkSubEl.textContent = `${seenLabel} · ${transport}`;
  }
}

function renderHistory(): void {
  const countStr = String(historyItems.length);
  if (activityCountEl) activityCountEl.textContent = countStr;

  const targets: Array<{ el: HTMLElement | null; limit: number }> = [
    { el: overviewRecentEl, limit: 3 },
    { el: activityListEl, limit: 12 },
  ];

  for (const { el, limit } of targets) {
    if (!el) continue;
    el.replaceChildren();
    if (historyItems.length === 0) {
      const empty = document.createElement("div");
      empty.className = "px-4 py-5 text-[12px] text-[#6e6c65] text-center";
      empty.textContent = "Waiting for a YouTube link on your clipboard...";
      el.appendChild(empty);
      continue;
    }

    for (const item of historyItems.slice(0, limit)) {
      el.appendChild(renderHistoryRow(item));
    }
  }
}

function renderOnboardingStep(): void {
  if (!onboardingStage) return;

  const sections = onboardingStage.querySelectorAll<HTMLElement>("[data-step]");
  sections.forEach((sec) => {
    const idx = Number(sec.dataset.step);
    if (idx === currentStep) {
      sec.classList.remove("hidden");
    } else {
      sec.classList.add("hidden");
    }
  });

  if (stepDotsEl) {
    stepDotsEl.replaceChildren();
    for (let i = 0; i < TOTAL_STEPS; i++) {
      const dot = document.createElement("button");
      dot.type = "button";
      dot.className = `h-1.5 rounded-full transition-all cursor-pointer ${
        i === currentStep
          ? "w-5 bg-[#edebe5]"
          : i < currentStep
            ? "w-1.5 bg-[#edebe5]/45"
            : "w-1.5 bg-[#edebe5]/15"
      }`;
      dot.addEventListener("click", () => {
        currentStep = i;
        renderOnboardingStep();
      });
      stepDotsEl.appendChild(dot);
    }
  }

  if (btnStepBack) {
    if (currentStep === 0) {
      btnStepBack.classList.add("invisible");
    } else {
      btnStepBack.classList.remove("invisible");
    }
  }

  if (stepNextLabel) {
    stepNextLabel.textContent =
      currentStep === TOTAL_STEPS - 1 ? "Enter hoff" : "Continue";
  }
}

function switchStage(showOnboarding: boolean): void {
  inOnboarding = showOnboarding;
  if (showOnboarding) {
    currentStep = 0;
    workspaceStage?.classList.add("hidden");
    onboardingStage?.classList.remove("hidden");
    renderOnboardingStep();
  } else {
    onboardingStage?.classList.add("hidden");
    workspaceStage?.classList.remove("hidden");
    setWorkspaceView(activeView);
  }
}

function setWorkspaceView(view: WorkspaceView): void {
  activeView = view;

  document.querySelectorAll<HTMLElement>("[data-nav]").forEach((btn) => {
    const match = btn.dataset.nav === view;
    if (match) {
      btn.classList.add("bg-white/[0.08]", "text-[#edebe5]");
      btn.classList.remove("text-[#858379]", "hover:bg-white/[0.04]");
    } else {
      btn.classList.remove("bg-white/[0.08]", "text-[#edebe5]");
      btn.classList.add("text-[#858379]", "hover:bg-white/[0.04]");
    }
  });

  document.querySelectorAll<HTMLElement>("[data-view]").forEach((sec) => {
    if (sec.dataset.view === view) {
      sec.classList.remove("hidden");
    } else {
      sec.classList.add("hidden");
    }
  });
}

async function finishOnboarding(): Promise<void> {
  await invoke("acknowledge_welcome");
  switchStage(false);
}

async function fireTestHandoff(
  button?: HTMLElement | null,
  idleText = "Send Test",
): Promise<void> {
  if (button) button.textContent = "Sending...";
  try {
    await invoke("trigger_test_handoff");
    if (button) button.textContent = "Sent";
  } catch {
    if (button) button.textContent = "Error";
  }
  if (button) {
    window.setTimeout(() => {
      button.textContent = idleText;
    }, 1800);
  }
}

async function toggleYoutubeSync(): Promise<void> {
  youtubeEnabled = !youtubeEnabled;
  renderDaemonStatus();
  await invoke("set_youtube_enabled", { enabled: youtubeEnabled });
}

function renderPairing(): void {
  if (!pairing) return;
  for (const id of ["pair-qr-onboarding", "pair-qr-actions"]) {
    const el = document.getElementById(id);
    // SVG markup is generated locally by the Rust `qrcode` crate, never from network input.
    if (el) el.innerHTML = pairing.qrSvg;
  }
}

async function loadPairing(): Promise<void> {
  pairing = await invoke<PairingInfo>("get_pairing");
  renderPairing();
  renderRelay();
}

function formatSize(bytes: number): string {
  if (bytes >= 1 << 30) return `${+(bytes / (1 << 30)).toFixed(1)} GB`;
  if (bytes >= 1 << 20) return `${Math.round(bytes / (1 << 20))} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function relayHost(): string {
  if (!pairing) return "relay";
  try {
    return new URL(pairing.server).host;
  } catch {
    return pairing.server;
  }
}

function formatDuration(secs: number): string {
  if (secs >= 2 * 86400) return `${Math.floor(secs / 86400)} days`;
  if (secs >= 3600) return `${Math.round(secs / 3600)} h`;
  return `${Math.max(1, Math.round(secs / 60))} min`;
}

/**
 * Two modes, same code: the public relay (no setup; text, links, screenshots, small files) or your
 * own server (files up to its limit). Limits and retention are the server's settings, read from it.
 */
function renderRelay(): void {
  if (!pairing) return;
  const parts = [relayHost(), pairing.customServer ? (pairing.hasToken ? "private" : "your server") : "public"];
  if (pairing.relayLimit > 0) parts.push(`files up to ${formatSize(pairing.relayLimit)}`);
  if (relaySummaryEl) relaySummaryEl.textContent = parts.join(" · ");
  if (relayModeEl) {
    const kept = pairing.relayRetentionSecs > 0 ? formatDuration(pairing.relayRetentionSecs) : null;
    relayModeEl.replaceChildren();
    if (pairing.customServer) {
      relayModeEl.textContent = kept
        ? `Files wait on your server, encrypted, and are deleted after ${kept}. Change that in the server's settings.`
        : "Files wait on your server, encrypted, until the server deletes them.";
    } else {
      relayModeEl.append("Public relay: text, links, screenshots and small files. For big files, ");
      const link = document.createElement("button");
      link.type = "button";
      link.className = "underline decoration-white/25 underline-offset-2 hover:text-[#edebe5] cursor-pointer";
      link.textContent = "run your own server";
      link.addEventListener("click", () => void invoke("open_external_url", { url: SELF_HOST_GUIDE_URL }));
      relayModeEl.append(link, ".");
    }
  }
  if (btnRelayEdit) btnRelayEdit.textContent = pairing.customServer ? "Change" : "Use my own";
  btnRelayDefault?.classList.toggle("hidden", !pairing.customServer);
}

async function saveRelay(server: string, token: string): Promise<void> {
  if (relayFeedbackEl) {
    relayFeedbackEl.textContent = "Checking the server…";
    relayFeedbackEl.style.color = "#a3a199";
  }
  btnRelaySave?.setAttribute("disabled", "true");
  try {
    pairing = await invoke<PairingInfo>("set_relay_server", { server, token });
    renderPairing();
    renderRelay();
    relayForm?.classList.add("hidden");
    if (relayTokenInput) relayTokenInput.value = "";
    // The phone only learns the new address from the QR code.
    document.getElementById("pair-panel")?.classList.remove("hidden");
    if (relaySummaryEl) relaySummaryEl.textContent += " · re-scan the code on your phone";
  } catch (err) {
    if (relayFeedbackEl) {
      relayFeedbackEl.textContent = String(err);
      relayFeedbackEl.style.color = "#e8b4a8";
    }
  } finally {
    btnRelaySave?.removeAttribute("disabled");
  }
}

async function resetPairing(button: HTMLElement): Promise<void> {
  // Two-step confirm in place of a modal dialog: first click arms, second click (within 4s) resets.
  if (!button.dataset.armed) {
    button.dataset.armed = "1";
    button.textContent = "Click again to reset";
    window.clearTimeout(resetArmedTimer);
    resetArmedTimer = window.setTimeout(() => {
      delete button.dataset.armed;
      button.textContent = "Reset pairing";
    }, 4000);
    return;
  }
  window.clearTimeout(resetArmedTimer);
  delete button.dataset.armed;
  try {
    pairing = await invoke<PairingInfo>("reset_pairing");
    renderPairing();
    button.textContent = "New code · re-scan phone";
  } catch {
    button.textContent = "Reset failed";
  }
  window.setTimeout(() => {
    button.textContent = "Reset pairing";
  }, 2500);
}

async function copyTopicUrl(button?: HTMLElement | null): Promise<void> {
  try {
    if (!pairing) await loadPairing();
    await navigator.clipboard.writeText(pairing?.uri ?? "");
    if (button) {
      const prev = button.textContent ?? "Copy code";
      button.textContent = "Copied";
      window.setTimeout(() => {
        button.textContent = prev;
      }, 1500);
    }
  } catch {
    if (button) button.textContent = "Copy failed";
  }
}

function setComposeFeedback(message: string, accent = false): void {
  if (!composeFeedback) return;
  if (composeFeedbackTimer !== undefined) {
    window.clearTimeout(composeFeedbackTimer);
  }
  composeFeedback.textContent = message;
  composeFeedback.style.color = accent
    ? resolveTheme(currentTheme).dot
    : "#858379";
  composeFeedbackTimer = window.setTimeout(() => {
    composeFeedbackTimer = undefined;
    if (composeFeedback) {
      composeFeedback.textContent = "Text, link, image, or drop any file";
      composeFeedback.style.color = "#858379";
    }
  }, 2200);
}

async function pickAndSendFile(): Promise<void> {
  setComposeFeedback("Choose a file...");
  try {
    const summary = await invoke<string | null>("pick_and_send_file");
    if (!summary) {
      setComposeFeedback("Text, link, image, or drop any file");
      return;
    }
    setComposeFeedback(`Sent · ${summary}`, true);
  } catch {
    setComposeFeedback("File handoff failed");
  }
}

async function submitComposeInput(): Promise<void> {
  const raw = composeInput?.value.trim() ?? "";
  if (!raw) {
    await sendClipboardNow();
    return;
  }

  if (btnComposeSend) btnComposeSend.textContent = "Sending...";
  try {
    const kind = await invoke<string>("send_manual_handoff", { input: raw });
    if (composeInput) composeInput.value = "";
    const badge = KIND_BADGE[kind] ?? "HOFF";
    setComposeFeedback(`Sent · ${badge}`, true);
  } catch {
    setComposeFeedback("Failed to send");
  } finally {
    if (btnComposeSend) btnComposeSend.textContent = "Send";
  }
}

async function sendClipboardNow(): Promise<void> {
  setComposeFeedback("Reading clipboard...");
  try {
    const kind = await invoke<string>("send_clipboard_handoff");
    const badge = KIND_BADGE[kind] ?? "HOFF";
    setComposeFeedback(`Sent clipboard · ${badge}`, true);
  } catch {
    setComposeFeedback("Clipboard empty");
  }
}

const SHORTCUT_LABELS: Record<string, string> = {
  "ctrl+alt+b": "Ctrl+Alt+B",
  "ctrl+alt+v": "Ctrl+Alt+V",
  "ctrl+shift+y": "Ctrl+Shift+Y",
  "ctrl+shift+j": "Ctrl+Shift+J",
};

function renderShortcuts(): void {
  const display = SHORTCUT_LABELS[clipboardShortcut] ?? "Ctrl+Alt+B";
  document.querySelectorAll<HTMLElement>(".shortcut-badge").forEach((el) => {
    el.textContent = display;
  });

  if (!shortcutPresetsEl) return;
  shortcutPresetsEl.replaceChildren();

  for (const [key, label] of Object.entries(SHORTCUT_LABELS)) {
    const active = key === clipboardShortcut;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = label;
    btn.className = `font-mono text-[10px] px-2 py-1 rounded-md border transition-colors cursor-pointer ${
      active
        ? "bg-[#edebe5] text-[#0a0a09] border-[#edebe5] font-medium"
        : "bg-white/[0.04] text-[#a3a199] border-white/[0.08] hover:text-[#edebe5]"
    }`;
    btn.addEventListener("click", async () => {
      try {
        const updated = await invoke<string>("set_clipboard_shortcut", {
          shortcut: key,
        });
        clipboardShortcut = updated;
        renderShortcuts();
        if (shortcutFeedbackEl) shortcutFeedbackEl.textContent = "Updated";
      } catch {
        if (shortcutFeedbackEl) {
          shortcutFeedbackEl.textContent = "Conflict with OS/app";
        }
      }
    });
    shortcutPresetsEl.appendChild(btn);
  }
}

function getCommands(): CommandItem[] {
  const shortcutLabel = SHORTCUT_LABELS[clipboardShortcut] ?? "Ctrl+Alt+B";
  return [
    {
      id: "clipboard",
      label: "Send current clipboard now",
      hint: shortcutLabel,
      run: () => sendClipboardNow(),
    },
    {
      id: "file",
      label: "Send a file to phone...",
      hint: "File",
      run: () => pickAndSendFile(),
    },
    {
      id: "compose",
      label: "Focus Quick Send composer",
      hint: "Ctrl+Alt+Space",
      run: () => {
        setWorkspaceView("overview");
        composeInput?.focus();
      },
    },
    {
      id: "preview",
      label: "Fire test YouTube handoff",
      hint: "ntfy.sh",
      run: () => fireTestHandoff(btnActionsTest, "Send Test"),
    },
    {
      id: "toggle",
      label: youtubeEnabled
        ? "Pause YouTube clipboard watcher"
        : "Resume YouTube clipboard watcher",
      hint: youtubeEnabled ? "Active" : "Paused",
      run: () => toggleYoutubeSync(),
    },
    {
      id: "copy",
      label: "Copy phone pairing code",
      hint: "Pair",
      run: () => copyTopicUrl(btnCopyTopic),
    },
    {
      id: "actions",
      label: "Go to Actions",
      hint: "View",
      run: () => setWorkspaceView("actions"),
    },
    {
      id: "activity",
      label: "Go to Activity",
      hint: "View",
      run: () => setWorkspaceView("activity"),
    },
    {
      id: "tour",
      label: "Replay welcome onboarding",
      hint: "Tour",
      run: async () => {
        await invoke("reset_onboarding");
        switchStage(true);
      },
    },
    {
      id: "hide",
      label: "Hide hoff to system tray",
      hint: "Tray",
      run: () => invoke("hide_dashboard"),
    },
    {
      id: "quit",
      label: "Quit hoff daemon",
      hint: "Exit",
      run: () => invoke("quit_daemon"),
    },
  ];
}

function getFilteredCommands(): CommandItem[] {
  const query = commandInput?.value.trim().toLowerCase() ?? "";
  const all = getCommands();
  if (!query) return all;
  return all.filter(
    (cmd) =>
      cmd.label.toLowerCase().includes(query) ||
      cmd.hint.toLowerCase().includes(query),
  );
}

function renderCommandMenu(open: boolean): void {
  if (!commandMenu) return;
  if (!open) {
    commandMenu.classList.add("hidden");
    return;
  }

  const items = getFilteredCommands();
  if (commandIndex >= items.length) commandIndex = 0;

  commandMenu.replaceChildren();
  if (items.length === 0) {
    const empty = document.createElement("div");
    empty.className = "px-3 py-2 text-[11.5px] text-[#6e6c65]";
    empty.textContent = "No matching commands";
    commandMenu.appendChild(empty);
  } else {
    items.forEach((cmd, idx) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = `w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between text-[12px] text-left cursor-pointer transition-colors ${
        idx === commandIndex
          ? "bg-white/[0.1] text-[#edebe5]"
          : "text-[#a3a199] hover:bg-white/[0.06] hover:text-[#edebe5]"
      }`;

      const label = document.createElement("span");
      label.textContent = cmd.label;

      const hint = document.createElement("span");
      hint.className = "font-mono text-[10px] text-[#6e6c65]";
      hint.textContent = cmd.hint;

      row.append(label, hint);
      row.addEventListener("mousedown", (e) => {
        e.preventDefault();
        void executeCommand(cmd);
      });
      commandMenu.appendChild(row);
    });
  }

  commandMenu.classList.remove("hidden");
}

async function executeCommand(cmd: CommandItem): Promise<void> {
  if (commandInput) {
    commandInput.value = "";
    commandInput.blur();
  }
  renderCommandMenu(false);
  await cmd.run();
}

async function init(): Promise<void> {
  const snapshot = await invoke<DashboardSnapshot>("get_dashboard_state");
  youtubeEnabled = snapshot.youtubeEnabled;
  receiveEnabled = snapshot.receiveEnabled;
  receiveConnected = snapshot.receiveConnected;
  autoCopyInbound = snapshot.autoCopyInbound;
  clipboardShortcut = snapshot.clipboardShortcut || "ctrl+alt+b";
  historyItems = snapshot.history;
  applyTheme(snapshot.theme);
  renderShortcuts();
  renderHistory();

  linkedPeer = snapshot.linkedPeer ?? null;
  lanAddress = snapshot.lanAddress;
  lanEnabled = Boolean(snapshot.lanEnabled);
  networkPublic = Boolean(snapshot.networkPublic);
  renderDaemonStatus();
  if (overviewTopicEl) overviewTopicEl.textContent = "end-to-end encrypted";
  btnLinkAction?.addEventListener("click", () => {
    if (linkedPeer && networkPublic) {
      void invoke("open_network_settings");
      return;
    }
    setWorkspaceView("actions");
    const panel = document.getElementById("pair-panel");
    const show = document.getElementById("btn-show-qr");
    if (panel?.classList.contains("hidden")) show?.click();
  });
  // Keep "seen 3m ago" and row times fresh.
  window.setInterval(() => {
    renderLink();
    renderHistory();
  }, 30_000);
  if (actionsTopicUrlEl) {
    actionsTopicUrlEl.textContent = `This PC: ${snapshot.pairedDeviceName}`;
  }
  void loadPairing();

  const btnShowQr = document.getElementById("btn-show-qr");
  const pairPanel = document.getElementById("pair-panel");
  btnShowQr?.addEventListener("click", () => {
    const hidden = pairPanel?.classList.toggle("hidden");
    btnShowQr.textContent = hidden ? "Show QR" : "Hide QR";
  });
  const btnResetPairing = document.getElementById("btn-reset-pairing");
  btnResetPairing?.addEventListener("click", () => void resetPairing(btnResetPairing));
  const btnCopyPairOnboarding = document.getElementById("btn-copy-pair-onboarding");
  btnCopyPairOnboarding?.addEventListener("click", () => void copyTopicUrl(btnCopyPairOnboarding));

  switchStage(snapshot.firstRun);
  if (previewView === "actions" || previewView === "activity") setWorkspaceView(previewView);

  btnStepBack?.addEventListener("click", () => {
    if (currentStep > 0) {
      currentStep--;
      renderOnboardingStep();
    }
  });

  btnStepNext?.addEventListener("click", () => {
    if (currentStep < TOTAL_STEPS - 1) {
      currentStep++;
      renderOnboardingStep();
    } else {
      void finishOnboarding();
    }
  });

  btnSkipOnboarding?.addEventListener("click", () => void finishOnboarding());
  btnOnboardingHide?.addEventListener(
    "click",
    () => void invoke("hide_dashboard"),
  );
  btnDemoFire?.addEventListener(
    "click",
    () => void fireTestHandoff(btnDemoFire, "Fire test handoff"),
  );

  document.querySelectorAll<HTMLElement>("[data-nav]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.nav as WorkspaceView | undefined;
      if (target) setWorkspaceView(target);
    });
  });

  btnSeeAll?.addEventListener("click", () => setWorkspaceView("activity"));
  btnComposeSend?.addEventListener("click", () => void submitComposeInput());
  btnSendClipboard?.addEventListener("click", () => void sendClipboardNow());
  btnSendFile?.addEventListener("click", () => void pickAndSendFile());
  composeInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void submitComposeInput();
    }
  });
  composeInput?.addEventListener("paste", (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith("image/")) {
        e.preventDefault();
        void sendClipboardNow();
        return;
      }
    }
  });
  btnActionsTest?.addEventListener(
    "click",
    () => void fireTestHandoff(btnActionsTest, "Send Test"),
  );
  btnCopyTopic?.addEventListener("click", () => void copyTopicUrl(btnCopyTopic));
  btnToggleYoutube?.addEventListener("click", () => void toggleYoutubeSync());
  btnToggleReceive?.addEventListener("click", async () => {
    receiveEnabled = !receiveEnabled;
    renderDaemonStatus();
    await invoke("set_receive_enabled", { enabled: receiveEnabled });
  });
  btnToggleAutocopy?.addEventListener("click", async () => {
    autoCopyInbound = !autoCopyInbound;
    renderDaemonStatus();
    await invoke("set_auto_copy_inbound", { enabled: autoCopyInbound });
  });
  btnToggleLan?.addEventListener("click", async () => {
    lanEnabled = !lanEnabled;
    renderDaemonStatus();
    await invoke("set_lan_enabled", { enabled: lanEnabled });
  });
  btnRelayEdit?.addEventListener("click", () => {
    const hidden = relayForm?.classList.toggle("hidden");
    if (!hidden && relayServerInput) {
      relayServerInput.value = pairing?.customServer ? pairing.server : "";
      relayServerInput.focus();
    }
  });
  relayForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    const server = relayServerInput?.value.trim() ?? "";
    if (!server) {
      relayServerInput?.focus();
      return;
    }
    void saveRelay(server, relayTokenInput?.value.trim() ?? "");
  });
  btnRelayDefault?.addEventListener("click", () => void saveRelay("", ""));
  btnReplayOnboarding?.addEventListener("click", async () => {
    await invoke("reset_onboarding");
    switchStage(true);
  });

  btnRailHide?.addEventListener("click", () => void invoke("hide_dashboard"));
  btnWsHide?.addEventListener("click", () => void invoke("hide_dashboard"));
  btnRailQuit?.addEventListener("click", () => void invoke("quit_daemon"));

  commandInput?.addEventListener("focus", () => {
    commandIndex = 0;
    renderCommandMenu(true);
  });
  commandInput?.addEventListener("blur", () => {
    window.setTimeout(() => renderCommandMenu(false), 120);
  });
  commandInput?.addEventListener("input", () => {
    commandIndex = 0;
    renderCommandMenu(true);
  });
  commandInput?.addEventListener("keydown", (e) => {
    const items = getFilteredCommands();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (items.length > 0) commandIndex = (commandIndex + 1) % items.length;
      renderCommandMenu(true);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (items.length > 0) {
        commandIndex = (commandIndex - 1 + items.length) % items.length;
      }
      renderCommandMenu(true);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = items[commandIndex];
      if (target) void executeCommand(target);
    } else if (e.key === "Escape") {
      commandInput.value = "";
      commandInput.blur();
      renderCommandMenu(false);
    }
  });

  window.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      if (!inOnboarding && commandInput) {
        e.preventDefault();
        commandInput.focus();
      }
    } else if (inOnboarding && e.key === "Enter") {
      const activeEl = document.activeElement;
      if (activeEl && activeEl.tagName === "BUTTON") return;
      e.preventDefault();
      if (currentStep < TOTAL_STEPS - 1) {
        currentStep++;
        renderOnboardingStep();
      } else {
        void finishOnboarding();
      }
    }
  });

  await listen(FOCUS_COMPOSE_EVENT, () => {
    if (!inOnboarding) {
      setWorkspaceView("overview");
      window.setTimeout(() => composeInput?.focus(), 40);
    }
  });

  const syncHistoryFromDaemon = async (): Promise<void> => {
    try {
      const latest = await invoke<DashboardSnapshot>("get_dashboard_state");
      historyItems = latest.history;
      receiveConnected = latest.receiveConnected;
      linkedPeer = latest.linkedPeer ?? null;
      lanAddress = latest.lanAddress;
      lanEnabled = Boolean(latest.lanEnabled);
      networkPublic = Boolean(latest.networkPublic);
      renderDaemonStatus();
      renderLink();
      renderHistory();
    } catch {
      // Ignore transient IPC error while closing
    }
  };

  await listen<boolean>(STATUS_EVENT, (event) => {
    receiveConnected = Boolean(event.payload);
    renderDaemonStatus();
    renderLink();
  });

  await listen(PEER_EVENT, () => {
    void syncHistoryFromDaemon();
  });

  await listen(REFRESH_EVENT, () => {
    void syncHistoryFromDaemon();
  });

  window.addEventListener("focus", () => {
    void syncHistoryFromDaemon();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      void syncHistoryFromDaemon();
    }
  });

  await listen<HandoffEventPayload>(HANDOFF_EVENT, (event) => {
    if (
      !event.payload?.payload ||
      event.payload.type === "daemon_status"
    ) {
      return;
    }

    if (inOnboarding && demoStatusPill && demoPayloadUrl) {
      demoPayloadUrl.textContent =
        event.payload.type === "youtube_handoff" ||
        event.payload.type === "url_handoff"
          ? formatShortUrl(event.payload.payload)
          : event.payload.payload;
      demoStatusPill.textContent = "Delivered · Check top edge";
      demoStatusPill.style.color = resolveTheme(currentTheme).dot;
      demoStatusPill.style.borderColor = `${resolveTheme(currentTheme).dot}55`;
    }

    historyItems.unshift({
      kind: event.payload.type,
      payload: event.payload.payload,
      timestampMs: Date.now(),
      direction: event.payload.tag?.startsWith("IN") ? "inbound" : "outbound",
      actionUrl: event.payload.actionUrl,
      actionPath: event.payload.actionPath,
    });
    historyItems = historyItems.slice(0, 16);
    renderHistory();
  });
}

void init();
