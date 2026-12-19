function rootComputedStyle(): CSSStyleDeclaration | null {
  if (
    typeof document === 'undefined' ||
    document.documentElement == null ||
    typeof globalThis.getComputedStyle !== 'function'
  ) {
    return null;
  }
  return globalThis.getComputedStyle(document.documentElement);
}

export function readToken(name: `--${string}`, fallback?: string): string {
  const style = rootComputedStyle();
  if (!style) {
    return fallback ?? '';
  }
  const value = style.getPropertyValue(name).trim();
  if (value === '') {
    return fallback ?? '';
  }
  return value;
}

export function readTokens<T extends Record<string, readonly [`--${string}`, string]>>(
  specs: T,
): Record<keyof T, string> {
  const style = rootComputedStyle();
  const result = {} as Record<keyof T, string>;
  for (const key of Object.keys(specs) as Array<keyof T>) {
    const [name, fallback] = specs[key];
    const value = style ? style.getPropertyValue(name).trim() : '';
    result[key] = value === '' ? fallback : value;
  }
  return result;
}
