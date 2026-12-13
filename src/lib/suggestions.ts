export const MAX_SUGGESTIONS = 8;

export function normalizeSuggestions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];

  const seen = new Set<string>();
  const suggestions: string[] = [];

  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const value = entry.trim();
    if (!value) continue;

    const key = value.toLowerCase();
    if (seen.has(key)) continue;

    seen.add(key);
    suggestions.push(value);
    if (suggestions.length >= MAX_SUGGESTIONS) break;
  }

  return suggestions;
}
