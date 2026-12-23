import { themeSchema, type Theme, type ThemeTokens } from './schema';

function formatValue(topLevel: keyof ThemeTokens, group: string, value: number | string): string {
  if (typeof value === 'string') return value;
  switch (topLevel) {
    case 'typography':
      if (group === 'size') return `${value}px`;
      return String(value);
    case 'spacing':
    case 'radius':
    case 'border':
    case 'component':
      return `${value}px`;
    case 'material':
      return group === 'blur' ? `${value}px` : String(value);
    case 'motion':
      return group === 'duration' ? `${value}ms` : String(value);
    default:
      return String(value);
  }
}

/**
 * Flattens tokens into CSS custom properties. Group names inside each category
 * are derived from the token key (for example `sizeMd` becomes `size-md`).
 */
export function themeToCssVariables(theme: Theme): Record<string, string> {
  const variables: Record<string, string> = {};
  for (const [category, groups] of Object.entries(theme.tokens) as Array<
    [keyof ThemeTokens, Record<string, number | string>]
  >) {
    for (const [key, value] of Object.entries(groups)) {
      if (value === undefined) continue;
      variables[`--ai-${category}-${kebab(key)}`] = formatValue(category, groupOf(key), value);
    }
  }
  return variables;
}

function kebab(value: string): string {
  return value.replace(/[A-Z]/g, (letter, offset) => `${offset === 0 ? '' : '-'}${letter.toLowerCase()}`);
}

function groupOf(key: string): string {
  return key.replace(/[A-Z].*$/, '');
}

export function themeToCss(theme: Theme, selector = ':root'): string {
  const variables = themeToCssVariables(theme);
  const declarations = Object.entries(variables)
    .map(([name, value]) => `  ${name}: ${value};`)
    .join('\n');
  return `${selector} {\n  color-scheme: ${theme.base === 'light' ? 'light' : 'dark'};\n${declarations}\n}\n`;
}

export interface ThemeValidationResult {
  ok: boolean;
  theme?: Theme;
  errors: string[];
}

/**
 * Single validation entry point used by the theme JSON editor, the visual
 * editor and Helper-driven edits.
 */
export function validateTheme(input: unknown): ThemeValidationResult {
  const result = themeSchema.safeParse(input);
  if (!result.success) {
    return {
      ok: false,
      errors: result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    };
  }
  return { ok: true, theme: result.data, errors: [] };
}

/** Produces a new custom theme without mutating the base. */
export function deriveTheme(base: Theme, changes: { id: string; name: string; tokenOverrides?: Record<string, Record<string, number | string>> }): Theme {
  const tokens = structuredClone(base.tokens) as unknown as Record<string, Record<string, number | string>>;
  for (const [category, values] of Object.entries(changes.tokenOverrides ?? {})) {
    if (!(category in tokens)) throw new Error(`Unknown token category: ${category}`);
    for (const [key, value] of Object.entries(values)) {
      if (!(key in tokens[category]!)) throw new Error(`Unknown token: ${category}.${key}`);
      tokens[category]![key] = value;
    }
  }
  const candidate = {
    schemaVersion: 1,
    id: changes.id,
    name: changes.name,
    base: 'custom',
    tokens,
  };
  const result = validateTheme(candidate);
  if (!result.ok || !result.theme) throw new Error(`Invalid theme: ${result.errors.join('; ')}`);
  return result.theme;
}
