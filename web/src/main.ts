import "./style.css";

type ThemeId = "aurora" | "dusk" | "sunset" | "obsidian";
type PresetKey = "youtube" | "link" | "text" | "image";

interface ThemeDef {
  id: ThemeId;
  name: string;
  swatch: string;
  sky: string;
  phoneGlow: string;
  dot: string;
}

const THEMES: Record<ThemeId, ThemeDef> = {
  aurora: {
    id: "aurora",
    name: "Aurora",
    swatch: "linear-gradient(150deg, #154c3a, #102637)",
    sky: "radial-gradient(68% 48% at 50% -6%, rgba(21, 76, 58, 0.42), transparent 72%), radial-gradient(40% 30% at 80% 10%, rgba(16, 38, 55, 0.45), transparent 70%)",
    phoneGlow:
      "radial-gradient(ellipse 90% 55% at 50% 0%, rgba(21, 76, 58, 0.38), transparent 70%)",
    dot: "#7cd4b3",
  },
  dusk: {
    id: "dusk",
    name: "Dusk",
    swatch: "linear-gradient(150deg, #2c244f, #13131c)",
    sky: "radial-gradient(68% 48% at 50% -6%, rgba(168, 180, 245, 0.2), transparent 72%), radial-gradient(45% 32% at 22% 12%, rgba(44, 36, 79, 0.48), transparent 70%)",
    phoneGlow:
      "radial-gradient(ellipse 90% 55% at 50% 0%, rgba(168, 180, 245, 0.25), transparent 70%)",
    dot: "#a8b4f5",
  },
  sunset: {
    id: "sunset",
    name: "Sunset",
    swatch: "linear-gradient(150deg, #682e0d, #400d1e)",
    sky: "radial-gradient(68% 48% at 50% -6%, rgba(226, 201, 143, 0.18), transparent 72%), radial-gradient(45% 32% at 76% 12%, rgba(104, 46, 13, 0.42), transparent 70%)",
    phoneGlow:
      "radial-gradient(ellipse 90% 55% at 50% 0%, rgba(226, 201, 143, 0.22), transparent 70%)",
    dot: "#e2c98f",
  },
  obsidian: {
    id: "obsidian",
    name: "Obsidian",
    swatch: "linear-gradient(150deg, #2b2a27, #121210)",
    sky: "radial-gradient(68% 48% at 50% -6%, rgba(237, 235, 229, 0.085), transparent 72%)",
    phoneGlow:
      "radial-gradient(ellipse 90% 55% at 50% 0%, rgba(237, 235, 229, 0.09), transparent 70%)",
    dot: "#c3ceb2",
  },
};

const PRESETS: Record<
  PresetKey,
  {
    type: string;
    tag: string;
    pillText: string;
    wire: string;
    cta: string;
    isImage?: boolean;
  }
> = {
  youtube: {
    type: "YOUTUBE",
    tag: "[ YOUTUBE ]",
    pillText: "youtu.be/dQw4w9WgXcQ",
    wire: 'POST ntfy.sh/hoff_dev_sandbox_99 → {"type":"youtube_handoff","payload":"https://youtu.be/dQw4w9WgXcQ"}',
    cta: "Tap to open in YouTube ↗",
  },
  link: {
    type: "LINK",
    tag: "[ LINK ]",
    pillText: "thisisask.com/safeguards",
    wire: 'POST ntfy.sh/hoff_dev_sandbox_99 → {"type":"url_handoff","payload":"https://thisisask.com/safeguards"}',
    cta: "Tap to open link ↗",
  },
  text: {
    type: "TEXT",
    tag: "[ TEXT ]",
    pillText: "Meet at 8pm · 422 Hayes St",
    wire: 'POST ntfy.sh/hoff_dev_sandbox_99 → {"type":"text_handoff","payload":"Meet at 8pm · 422 Hayes St"}',
    cta: "Tap to copy text",
  },
  image: {
    type: "IMAGE",
    tag: "[ IMAGE ]",
    pillText: "1920x1080 image (318 KB)",
    wire: 'PUT ntfy.sh/hoff_dev_sandbox_99 → Filename: hoff_179597.png (318 KB)',
    cta: "Tap to inspect image",
    isImage: true,
  },
};

const skyBackdrop = document.getElementById("sky-backdrop");
const heroDot = document.getElementById("hero-dot");
const navThemes = document.getElementById("nav-themes");

const simDesktopPill = document.getElementById("sim-desktop-pill");
const simDesktopDot = document.getElementById("sim-desktop-dot");
const simDesktopTag = document.getElementById("sim-desktop-tag");
const simDesktopText = document.getElementById("sim-desktop-text");
const simWireCode = document.getElementById("sim-wire-code");

const simPhoneGlow = document.getElementById("sim-phone-glow");
const simPhoneStatus = document.getElementById("sim-phone-status");
const simPhoneCard = document.getElementById("sim-phone-card");
const simPhoneBadge = document.getElementById("sim-phone-badge");
const simPhoneImage = document.getElementById("sim-phone-image");
const simPhoneBody = document.getElementById("sim-phone-body");
const simPhoneCta = document.getElementById("sim-phone-cta");

const demoForm = document.getElementById("demo-form") as HTMLFormElement | null;
const demoInput = document.getElementById(
  "demo-input",
) as HTMLInputElement | null;

let activeTheme: ThemeId = "aurora";
let pillTimer: number | undefined;

function applyTheme(id: ThemeId): void {
  activeTheme = id;
  const theme = THEMES[id];

  if (skyBackdrop) skyBackdrop.style.background = theme.sky;
  if (simPhoneGlow) simPhoneGlow.style.background = theme.phoneGlow;
  if (heroDot) {
    heroDot.style.backgroundColor = theme.dot;
    heroDot.style.boxShadow = `0 0 10px ${theme.dot}aa`;
  }
  if (simDesktopDot) {
    simDesktopDot.style.backgroundColor = theme.dot;
    simDesktopDot.style.boxShadow = `0 0 8px ${theme.dot}aa`;
  }

  renderThemeSwatches();
}

function renderThemeSwatches(): void {
  if (!navThemes) return;
  navThemes.replaceChildren();

  (["aurora", "dusk", "sunset", "obsidian"] as ThemeId[]).forEach((id) => {
    const t = THEMES[id];
    const btn = document.createElement("button");
    btn.type = "button";
    btn.title = `${t.name} atmosphere`;
    btn.className = `w-3.5 h-3.5 rounded-full transition-transform cursor-pointer ${
      id === activeTheme
        ? "ring-1 ring-[#edebe5] ring-offset-2 ring-offset-[#121210] scale-110"
        : "opacity-60 hover:opacity-100"
    }`;
    btn.style.background = t.swatch;
    btn.addEventListener("click", () => applyTheme(id));
    navThemes.appendChild(btn);
  });
}

function triggerStageDemo(opts: {
  type: string;
  tag: string;
  pillText: string;
  wire: string;
  cta: string;
  isImage?: boolean;
}): void {
  if (
    !simDesktopPill ||
    !simDesktopTag ||
    !simDesktopText ||
    !simWireCode ||
    !simPhoneBadge ||
    !simPhoneBody ||
    !simPhoneCta ||
    !simPhoneImage ||
    !simPhoneStatus ||
    !simPhoneCard
  ) {
    return;
  }

  simDesktopTag.textContent = opts.tag;
  simDesktopText.textContent = opts.pillText;
  simWireCode.textContent = opts.wire;

  if (pillTimer !== undefined) window.clearTimeout(pillTimer);
  simDesktopPill.classList.remove("translate-y-0");
  simDesktopPill.classList.add("-translate-y-full");

  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      simDesktopPill.classList.remove("-translate-y-full");
      simDesktopPill.classList.add("translate-y-0");
    });
  });

  pillTimer = window.setTimeout(() => {
    simDesktopPill.classList.remove("translate-y-0");
    simDesktopPill.classList.add("-translate-y-full");
  }, 3000);

  // Sync phone card slightly after desktop send
  simPhoneStatus.textContent = "Receiving...";
  simPhoneCard.style.transform = "scale(0.98)";
  window.setTimeout(() => {
    simPhoneStatus.textContent = "Synced";
    simPhoneBadge.textContent = opts.type;
    simPhoneBody.textContent = opts.pillText;
    simPhoneCta.textContent = opts.cta;
    if (opts.isImage) {
      simPhoneImage.classList.remove("hidden");
      simPhoneImage.classList.add("flex");
    } else {
      simPhoneImage.classList.add("hidden");
      simPhoneImage.classList.remove("flex");
    }
    simPhoneCard.style.transform = "scale(1)";
  }, 240);
}

function selectPreset(key: PresetKey): void {
  document.querySelectorAll<HTMLElement>(".preset-btn").forEach((btn) => {
    const active = btn.dataset.preset === key;
    if (active) {
      btn.classList.add(
        "bg-[#edebe5]/12",
        "border-[#edebe5]/35",
        "text-[#edebe5]",
      );
      btn.classList.remove(
        "bg-white/[0.03]",
        "border-[#262521]",
        "text-[#a3a199]",
      );
    } else {
      btn.classList.remove(
        "bg-[#edebe5]/12",
        "border-[#edebe5]/35",
        "text-[#edebe5]",
      );
      btn.classList.add(
        "bg-white/[0.03]",
        "border-[#262521]",
        "text-[#a3a199]",
      );
    }
  });

  triggerStageDemo(PRESETS[key]);
}

function classifyCustomInput(raw: string): {
  type: string;
  tag: string;
  pillText: string;
  wire: string;
  cta: string;
} {
  const trimmed = raw.trim().slice(0, 512);
  let parsed: URL | null = null;
  if (!/\s/.test(trimmed)) {
    try {
      const candidate = new URL(trimmed);
      if (candidate.protocol === "http:" || candidate.protocol === "https:") {
        parsed = candidate;
      }
    } catch {
      parsed = null;
    }
  }

  if (parsed) {
    const host = parsed.hostname.toLowerCase();
    const isYt =
      host === "youtu.be"
        ? parsed.pathname.replace(/^\/+|\/+$/g, "").length > 0
        : [
              "youtube.com",
              "www.youtube.com",
              "m.youtube.com",
              "music.youtube.com",
            ].includes(host) &&
          (parsed.pathname === "/watch"
            ? Boolean(parsed.searchParams.get("v")?.trim())
            : ["/shorts/", "/live/", "/embed/", "/v/"].some((p) =>
                parsed!.pathname.startsWith(p),
              ));

    if (isYt) {
      return {
        type: "YOUTUBE",
        tag: "[ YOUTUBE ]",
        pillText: trimmed.replace(/^https?:\/\/(www\.)?/i, ""),
        wire: `POST ntfy.sh/hoff_dev_sandbox_99 → {"type":"youtube_handoff","payload":"${trimmed}"}`,
        cta: "Tap to open in YouTube ↗",
      };
    }
    return {
      type: "LINK",
      tag: "[ LINK ]",
      pillText: trimmed.replace(/^https?:\/\/(www\.)?/i, ""),
      wire: `POST ntfy.sh/hoff_dev_sandbox_99 → {"type":"url_handoff","payload":"${trimmed}"}`,
      cta: "Tap to open link ↗",
    };
  }

  return {
    type: "TEXT",
    tag: "[ TEXT ]",
    pillText: trimmed,
    wire: `POST ntfy.sh/hoff_dev_sandbox_99 → {"type":"text_handoff","payload":"${trimmed}"}`,
    cta: "Tap to copy text",
  };
}

function setupSpotlightCards(): void {
  document.querySelectorAll<HTMLElement>(".spotlight-card").forEach((card) => {
    let rafId = 0;
    card.addEventListener("mousemove", (e) => {
      if (rafId) return;
      const clientX = e.clientX;
      const clientY = e.clientY;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const rect = card.getBoundingClientRect();
        card.style.setProperty("--mx", `${clientX - rect.left}px`);
        card.style.setProperty("--my", `${clientY - rect.top}px`);
      });
    });
  });
}

function setupScrollReveal(): void {
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.setAttribute("data-reveal", "visible");
          observer.unobserve(entry.target);
        }
      }
    },
    { threshold: 0.12 },
  );

  document.querySelectorAll("[data-reveal]").forEach((el) => {
    observer.observe(el);
  });
}

applyTheme("aurora");
setupSpotlightCards();
setupScrollReveal();

document.querySelectorAll<HTMLElement>(".preset-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const key = btn.dataset.preset as PresetKey | undefined;
    if (key) selectPreset(key);
  });
});

demoForm?.addEventListener("submit", (e) => {
  e.preventDefault();
  const val = demoInput?.value.trim() ?? "";
  if (!val) return;
  triggerStageDemo(classifyCustomInput(val));
  if (demoInput) demoInput.value = "";
});

// Trigger initial showcase animation smoothly after load
window.setTimeout(() => selectPreset("youtube"), 450);
