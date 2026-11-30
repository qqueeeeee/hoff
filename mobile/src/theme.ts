export type ThemeId = "aurora" | "dusk" | "sunset" | "obsidian";

export interface MobileAtmosphere {
  id: ThemeId;
  name: string;
  subtitle: string;
  gradient: [string, string];
  glowTint: string;
  accent: string;
  dot: string;
}

/**
 * Type families (loaded in App.tsx with expo-font). Android can't synthesize weights for custom
 * fonts, so each weight is its own family and styles use these instead of `fontWeight`.
 */
export const FONT = {
  regular: "Geist_400Regular",
  medium: "Geist_500Medium",
  semibold: "Geist_600SemiBold",
  mono: "GeistMono_400Regular",
  monoMedium: "GeistMono_500Medium",
  serifItalic: "InstrumentSerif_400Regular_Italic",
} as const;

export const PALETTE = {
  paper: "#0a0a09",
  surface: "#121210",
  surfaceRaised: "#1a1917",
  ink: "#edebe5",
  inkSecondary: "#a3a199",
  inkMuted: "#6e6c65",
  line: "#262521",
  lineStrong: "#33322d",
  sage: "#c3ceb2",
  amber: "#e2c98f",
  blue: "#a8b4f5",
  red: "#e8a898",
} as const;

export const ATMOSPHERES: Record<ThemeId, MobileAtmosphere> = {
  aurora: {
    id: "aurora",
    name: "Aurora",
    subtitle: "Northern emerald slate",
    gradient: ["#154c3a", "#102637"],
    glowTint: "rgba(21, 76, 58, 0.34)",
    accent: "#9ed9c4",
    dot: "#7cd4b3",
  },
  dusk: {
    id: "dusk",
    name: "Dusk",
    subtitle: "Twilight indigo mist",
    gradient: ["#2c244f", "#13131c"],
    glowTint: "rgba(168, 180, 245, 0.2)",
    accent: "#a8b4f5",
    dot: "#a8b4f5",
  },
  sunset: {
    id: "sunset",
    name: "Sunset",
    subtitle: "Warm amber ember",
    gradient: ["#682e0d", "#400d1e"],
    glowTint: "rgba(226, 201, 143, 0.2)",
    accent: "#e2c98f",
    dot: "#e2c98f",
  },
  obsidian: {
    id: "obsidian",
    name: "Obsidian",
    subtitle: "Editorial monochrome",
    gradient: ["#272623", "#121210"],
    glowTint: "rgba(237, 235, 229, 0.08)",
    accent: "#edebe5",
    dot: "#c3ceb2",
  },
};

export const THEME_ORDER: ThemeId[] = ["aurora", "dusk", "sunset", "obsidian"];

export function resolveAtmosphere(id?: string | null): MobileAtmosphere {
  if (id && id in ATMOSPHERES) {
    return ATMOSPHERES[id as ThemeId];
  }
  return ATMOSPHERES.aurora;
}
