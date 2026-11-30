export type ThemeId = "obsidian" | "aurora" | "dusk" | "sunset";

export interface AtmosphereTheme {
  id: ThemeId;
  name: string;
  subtitle: string;
  swatch: string;
  ambientGlow: string;
  accent: string;
  dot: string;
}

export const ATMOSPHERE_THEMES: Record<ThemeId, AtmosphereTheme> = {
  obsidian: {
    id: "obsidian",
    name: "Obsidian",
    subtitle: "Editorial monochrome",
    swatch: "linear-gradient(150deg, #2b2a27, #121210)",
    ambientGlow:
      "radial-gradient(ellipse 85% 60% at 50% -12%, rgba(237, 235, 229, 0.085), transparent 68%)",
    accent: "#edebe5",
    dot: "#c3ceb2",
  },
  aurora: {
    id: "aurora",
    name: "Aurora",
    subtitle: "Northern emerald slate",
    swatch: "linear-gradient(150deg, #154c3a, #102637)",
    ambientGlow:
      "radial-gradient(ellipse 85% 62% at 50% -12%, rgba(21, 76, 58, 0.48), transparent 70%)",
    accent: "#9ed9c4",
    dot: "#7cd4b3",
  },
  dusk: {
    id: "dusk",
    name: "Dusk",
    subtitle: "Twilight indigo mist",
    swatch: "linear-gradient(150deg, #2c244f, #13131c)",
    ambientGlow:
      "radial-gradient(ellipse 85% 62% at 50% -12%, rgba(168, 180, 245, 0.24), transparent 70%)",
    accent: "#a8b4f5",
    dot: "#a8b4f5",
  },
  sunset: {
    id: "sunset",
    name: "Sunset",
    subtitle: "Warm amber ember",
    swatch: "linear-gradient(150deg, #682e0d, #400d1e)",
    ambientGlow:
      "radial-gradient(ellipse 85% 62% at 50% -12%, rgba(226, 201, 143, 0.22), transparent 70%)",
    accent: "#e2c98f",
    dot: "#e2c98f",
  },
};

export const THEME_ORDER: ThemeId[] = ["aurora", "dusk", "sunset", "obsidian"];

export function resolveTheme(id?: string | null): AtmosphereTheme {
  if (id && id in ATMOSPHERE_THEMES) {
    return ATMOSPHERE_THEMES[id as ThemeId];
  }
  return ATMOSPHERE_THEMES.aurora;
}
