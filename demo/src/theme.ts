import { createTheme, type MantineColorsTuple, SegmentedControl } from "@mantine/core";

// Fairmint's colors, copied from its design system (@fairmint/ui). Everything else is Mantine's default.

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

const gray: MantineColorsTuple = [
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

// Dark mode: Fairmint's charcoal surfaces in place of Mantine's warm gray. Shade 7 is the page;
// shade 8 (segmented control tracks) is one step lighter so the track shows against it.
const dark: MantineColorsTuple = [
  "#FFFFFF",
  "#E7E9F0",
  "#B8C2D0",
  "#9DA4AE",
  "#2F3746",
  "#202329",
  "#17191D",
  "#111214",
  "#1B1D21",
  "#111214",
];

// Shade 6 keeps white text on filled buttons readable (WCAG AA) in both color schemes.
export const theme = createTheme({
  primaryColor: "indigo",
  primaryShade: 6,
  colors: { indigo, gray, dark },
  components: {
    // The dark surfaces are close together: a lighter indicator shows which option is on.
    SegmentedControl: SegmentedControl.extend({
      styles: {
        indicator: {
          backgroundColor: "light-dark(var(--mantine-color-white), var(--mantine-color-dark-4))",
        },
      },
    }),
  },
});

/** Text that reports a problem: plain `red` is too light for small text on white (WCAG AA). */
export const PROBLEM_COLOR = "light-dark(var(--mantine-color-red-9), var(--mantine-color-red-4))";
