import { type CSSVariablesResolver, createTheme, type MantineColorsTuple } from "@mantine/core";

/*
 * Fairmint's design system as a Mantine theme. The values are copied from @fairmint/ui 0.4.52
 * (src/theme/index.ts), Fairmint's product design system. The package itself is not a dependency:
 * its licence is proprietary and this repository is Apache-2.0, and it is built on Mantine 8.
 * Change a value there first, then here.
 */

/** Primary: buttons, links, focus. Shade 5 is the accent; filled surfaces use 6 (WCAG AA). */
const indigo: MantineColorsTuple = [
  "#EEF2FF",
  "#E0E7FF",
  "#C7D2FE",
  "#A5B4FC",
  "#818CF8",
  "#6366F1",
  "#4F46E5",
  "#4338CA",
  "#3730A3",
  "#253974",
];

const neutral: MantineColorsTuple = [
  "#F8F9FA",
  "#F3F4F6",
  "#E5E7EB",
  "#D2D6DB",
  "#9DA4AE",
  "#6C737F",
  "#4D5761",
  "#2F3746",
  "#1C2536",
  "#111927",
];

const success: MantineColorsTuple = [
  "#F0FDF9",
  "#D1FAE5",
  "#A7F3D0",
  "#6EE7B7",
  "#34D399",
  "#10B981",
  "#059669",
  "#047857",
  "#065F46",
  "#134E48",
];

const warning: MantineColorsTuple = [
  "#FFFAEB",
  "#FEF0C7",
  "#FEDF89",
  "#FEC84B",
  "#FDB022",
  "#F79009",
  "#DC6803",
  "#B54708",
  "#93370D",
  "#7A2E0E",
];

const error: MantineColorsTuple = [
  "#FEF3F2",
  "#FEE4E2",
  "#FECDCA",
  "#FDA29B",
  "#F97066",
  "#F04438",
  "#D92D20",
  "#B42318",
  "#912018",
  "#7A271A",
];

/** Dark mode is charcoal, not Mantine's warm gray. */
const charcoal = {
  canvas: "#111214",
  surface: "#17191D",
  chrome: "#1B1D21",
  control: "#202329",
  border: "#2F3746",
  brandSubtle: "#2F3746",
  brandSubtleHover: "#3A4456",
  text: "#FFFFFF",
  textSecondary: "#9DA4AE",
  textTertiary: "#8F99AB",
  textDisabled: "#6C737F",
  primary: "#6366F1",
  primaryHover: "#818CF8",
  primaryActive: "#A5B4FC",
  successBg: "#163E38",
  successText: "#6FE3BE",
  warningBg: "#402A12",
  warningText: "#FDB022",
} as const;

/** Mantine reads its `dark` ramp directly in some components (Card, Paper borders). */
const dark: MantineColorsTuple = [
  charcoal.text,
  "#E7E9F0",
  "#B8C2D0",
  charcoal.textSecondary,
  charcoal.border,
  charcoal.control,
  charcoal.surface,
  charcoal.canvas,
  charcoal.canvas,
  charcoal.canvas,
];

export const theme = createTheme({
  primaryColor: "indigo",
  primaryShade: 5,
  colors: { indigo, gray: neutral, dark, success, warning, error },
  fontFamily:
    '"Inter Variable", "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif',
  headings: {
    fontFamily: '"Plus Jakarta Sans Variable", "Plus Jakarta Sans", sans-serif',
    fontWeight: "700",
  },
  radius: { xs: "0.25rem", sm: "0.375rem", md: "0.5rem", lg: "0.75rem", xl: "1rem" },
  defaultRadius: "md",
});

/*
 * White text on shade 5 fails WCAG AA for every palette, so filled and text variants use indigo 6
 * and the status scales 7, in both schemes; shade 5 still drives focus rings. Dark mode also swaps
 * Mantine's surfaces, text and the indigo and gray steps for Fairmint's charcoal roles, so
 * `indigo.6` there is #6366F1, readable on charcoal.
 */
const AA_SHADE = { indigo: 6, success: 7, warning: 7, error: 7 } as const;
const RAMPS = { indigo, success, warning, error } as const;

function filled(): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [name, shade] of Object.entries(AA_SHADE) as [keyof typeof AA_SHADE, number][]) {
    vars[`--mantine-color-${name}-filled`] = RAMPS[name][shade];
    vars[`--mantine-color-${name}-filled-hover`] = RAMPS[name][shade + 1];
  }
  vars["--mantine-primary-color-filled"] = indigo[AA_SHADE.indigo];
  vars["--mantine-primary-color-filled-hover"] = indigo[AA_SHADE.indigo + 1];
  return vars;
}

function lightText(): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [name, shade] of Object.entries(AA_SHADE) as [keyof typeof AA_SHADE, number][]) {
    for (const v of ["light-color", "outline", "text"])
      vars[`--mantine-color-${name}-${v}`] = RAMPS[name][shade];
  }
  vars["--mantine-primary-color-light-color"] = indigo[AA_SHADE.indigo];
  vars["--mantine-color-anchor"] = indigo[AA_SHADE.indigo];
  return vars;
}

export const cssVariablesResolver: CSSVariablesResolver = () => ({
  variables: {},
  light: { ...filled(), ...lightText() },
  dark: {
    ...filled(),
    "--mantine-color-body": charcoal.canvas,
    "--mantine-color-text": charcoal.text,
    "--mantine-color-bright": charcoal.text,
    "--mantine-color-dimmed": charcoal.textSecondary,
    "--mantine-color-default": charcoal.surface,
    "--mantine-color-default-hover": charcoal.control,
    "--mantine-color-default-color": charcoal.text,
    "--mantine-color-default-border": charcoal.border,
    "--mantine-color-anchor": charcoal.primaryActive,
    "--mantine-primary-color-light": charcoal.brandSubtle,
    "--mantine-primary-color-light-hover": charcoal.brandSubtleHover,
    "--mantine-primary-color-light-color": charcoal.primaryActive,
    "--mantine-color-indigo-text": charcoal.primaryActive,
    "--mantine-color-indigo-light": charcoal.brandSubtle,
    "--mantine-color-indigo-light-hover": charcoal.brandSubtleHover,
    "--mantine-color-indigo-light-color": charcoal.primaryActive,
    "--mantine-primary-color-3": charcoal.primaryActive,
    "--mantine-primary-color-4": charcoal.primaryActive,
    "--mantine-primary-color-6": charcoal.primary,
    "--mantine-primary-color-7": charcoal.primaryHover,
    "--mantine-primary-color-8": charcoal.primaryHover,
    "--mantine-primary-color-9": charcoal.brandSubtle,
    "--mantine-color-indigo-3": charcoal.primaryActive,
    "--mantine-color-indigo-4": charcoal.primaryActive,
    "--mantine-color-indigo-6": charcoal.primary,
    "--mantine-color-indigo-7": charcoal.primaryHover,
    "--mantine-color-indigo-8": charcoal.primaryHover,
    "--mantine-color-indigo-9": charcoal.brandSubtle,
    "--mantine-color-indigo-outline": charcoal.primaryActive,
    "--mantine-color-gray-filled": charcoal.border,
    "--mantine-color-gray-filled-hover": "#B8C2D0",
    "--mantine-color-gray-4": "#B8C2D0",
    "--mantine-color-gray-5": charcoal.textTertiary,
    "--mantine-color-gray-6": charcoal.textSecondary,
    "--mantine-color-gray-7": charcoal.border,
    "--mantine-color-gray-8": charcoal.chrome,
    "--mantine-color-gray-9": charcoal.canvas,
    "--mantine-color-gray-light": charcoal.control,
    "--mantine-color-gray-light-color": charcoal.textSecondary,
    "--mantine-color-success-light": charcoal.successBg,
    "--mantine-color-success-light-color": charcoal.successText,
    "--mantine-color-warning-light": charcoal.warningBg,
    "--mantine-color-warning-light-color": charcoal.warningText,
    "--mantine-color-error-light": error[9],
    "--mantine-color-error-light-hover": error[8],
    "--mantine-color-error-light-color": error[2],
    "--mantine-color-error-text": error[2],
  },
});
