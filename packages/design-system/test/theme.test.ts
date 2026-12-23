import { describe, expect, it } from 'vitest';
import {
  defaultThemes,
  deriveTheme,
  obsidianTheme,
  themeSchema,
  themeToCss,
  themeToCssVariables,
  validateTheme,
} from '../src';

describe('design tokens', () => {
  it('validates every built-in theme', () => {
    for (const theme of defaultThemes) {
      expect(themeSchema.safeParse(theme).success).toBe(true);
    }
  });

  it('generates CSS custom properties for all token groups', () => {
    const vars = themeToCssVariables(obsidianTheme);
    expect(vars['--ai-color-canvas']).toBe('#080a0d');
    expect(vars['--ai-spacing-md']).toBe('12px');
    expect(vars['--ai-typography-size-md']).toBe('13px');
    expect(vars['--ai-motion-duration-normal']).toBe('220ms');
    expect(vars['--ai-motion-ease-standard']).toBe('cubic-bezier(0.2, 0, 0, 1)');
    expect(vars['--ai-material-blur-md']).toBe('16px');
    expect(vars['--ai-component-orb-idle-size']).toBe('28px');

    const css = themeToCss(obsidianTheme);
    expect(css).toContain('color-scheme: dark;');
    expect(css).toContain('--ai-color-accent-primary: #7fb8e6;');
  });

  it('rejects malformed colors and unknown component-level tokens', () => {
    const invalid = structuredClone(obsidianTheme) as unknown as {
      tokens: { color: Record<string, string>; extra: Record<string, string> };
    };
    invalid.tokens.color.canvas = 'blue';
    invalid.tokens.extra = { nope: '#ffffff' };
    const result = validateTheme(invalid);
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('tokens.color.canvas');
    expect(result.errors.join('\n')).toContain('tokens');
  });

  it('derives a validated custom theme without mutating the base', () => {
    const custom = deriveTheme(obsidianTheme, {
      id: 'dark-knight',
      name: 'Dark Knight',
      tokenOverrides: {
        color: { accentPrimary: '#6d8fb5', accentHover: '#86a8ce' },
        motion: { durationOrbBase: 420 },
      },
    });
    expect(custom.base).toBe('custom');
    expect(custom.tokens.color.accentPrimary).toBe('#6d8fb5');
    expect(custom.tokens.motion.durationOrbBase).toBe(420);
    expect(obsidianTheme.tokens.color.accentPrimary).toBe('#7fb8e6');
    expect(themeToCssVariables(custom)['--ai-motion-duration-orb-base']).toBe('420ms');
  });

  it('ships separate dark and light themes sharing one schema', () => {
    expect(obsidianTheme.base).toBe('dark');
    expect(defaultThemes.find((theme) => theme.base === 'light')?.id).toBe('frost');
  });
});
