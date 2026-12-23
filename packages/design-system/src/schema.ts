import { z } from 'zod';

const color = z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/, 'Expected a hex color');
const pixels = z.number().finite().nonnegative().max(16_384);
const unitless = z.number().finite().nonnegative().max(2_000);
const cssValue = z.string().min(1).max(200);
const milliseconds = z.number().int().nonnegative().max(60_000);

/**
 * Complete semantic token set. Every visual component consumes these values
 * through CSS custom properties; themes only ever change this JSON.
 */
export const themeTokensSchema = z
  .object({
    color: z
      .object({
        canvas: color,
        surface: color,
        elevated: color,
        overlay: color,
        editor: color,
        terminal: color,
        borderSubtle: color,
        borderStrong: color,
        textPrimary: color,
        textSecondary: color,
        textMuted: color,
        accentPrimary: color,
        accentHover: color,
        accentMuted: color,
        danger: color,
        warning: color,
        success: color,
        info: color,
      })
      .strict(),
    typography: z
      .object({
        fontSans: cssValue,
        fontMono: cssValue,
        sizeXs: pixels,
        sizeSm: pixels,
        sizeMd: pixels,
        sizeLg: pixels,
        sizeXl: pixels,
        weightRegular: unitless,
        weightMedium: unitless,
        weightSemibold: unitless,
        lineHeightTight: unitless,
        lineHeightNormal: unitless,
      })
      .strict(),
    spacing: z
      .object({
        xxs: pixels,
        xs: pixels,
        sm: pixels,
        md: pixels,
        lg: pixels,
        xl: pixels,
        xxl: pixels,
      })
      .strict(),
    radius: z
      .object({
        sm: pixels,
        md: pixels,
        lg: pixels,
        xl: pixels,
        full: pixels,
      })
      .strict(),
    border: z
      .object({
        hairline: pixels,
        strong: pixels,
      })
      .strict(),
    shadow: z
      .object({
        subtle: cssValue,
        raised: cssValue,
        overlay: cssValue,
      })
      .strict(),
    material: z
      .object({
        blurSm: pixels,
        blurMd: pixels,
        blurLg: pixels,
        surfaceOpacity: unitless,
        overlayOpacity: unitless,
      })
      .strict(),
    motion: z
      .object({
        durationInstant: milliseconds,
        durationFast: milliseconds,
        durationNormal: milliseconds,
        durationSlow: milliseconds,
        durationOrbBase: milliseconds,
        durationOrbDistanceScale: milliseconds,
        easeStandard: cssValue,
        easeEnter: cssValue,
        easeExit: cssValue,
      })
      .strict(),
    component: z
      .object({
        controlHeight: pixels,
        controlHeightSmall: pixels,
        tabHeight: pixels,
        panelHeaderHeight: pixels,
        statusBarHeight: pixels,
        titleBarHeight: pixels,
        orbIdleSize: pixels,
        orbActiveSize: pixels,
        scrollbarWidth: pixels,
      })
      .strict(),
  })
  .strict();

export type ThemeTokens = z.infer<typeof themeTokensSchema>;

export const themeSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9-]*$/),
    name: z.string().min(1).max(64),
    base: z.enum(['dark', 'light', 'custom']),
    tokens: themeTokensSchema,
  })
  .strict();

export type Theme = z.infer<typeof themeSchema>;
