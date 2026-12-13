import type { LocationCoords } from '../../shared/types';

const STORAGE_KEYS = {
  location: 'knuspr_location_v2',
  geminiKey: 'knuspr_byok_gemini_key_v2',
  recentRecipes: 'knuspr_recent_recipes_v2',
} as const;

export interface RecentRecipeEntry {
  id: string;
  title: string;
  input: string;
  ingredientCount: number;
  savedAt: number;
}

export function loadSavedLocation(fallback: LocationCoords): LocationCoords {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.location);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<LocationCoords>;
    if (parsed.lat && parsed.lng) {
      return { lat: String(parsed.lat), lng: String(parsed.lng) };
    }
  } catch {
    // ignore corrupt storage
  }
  return fallback;
}

export function saveLocation(coords: LocationCoords): void {
  localStorage.setItem(STORAGE_KEYS.location, JSON.stringify(coords));
}

export function loadClientGeminiKey(): string {
  return localStorage.getItem(STORAGE_KEYS.geminiKey) || '';
}

export function saveClientGeminiKey(key: string): void {
  const trimmed = key.trim();
  if (trimmed) {
    localStorage.setItem(STORAGE_KEYS.geminiKey, trimmed);
  } else {
    localStorage.removeItem(STORAGE_KEYS.geminiKey);
  }
}

export function loadRecentRecipes(): RecentRecipeEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.recentRecipes);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.slice(0, 8) as RecentRecipeEntry[];
  } catch {
    // ignore
  }
  return [];
}

export function addRecentRecipe(entry: Omit<RecentRecipeEntry, 'id' | 'savedAt'>): RecentRecipeEntry[] {
  const existing = loadRecentRecipes().filter((item) => item.input !== entry.input);
  const next: RecentRecipeEntry[] = [
    {
      ...entry,
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      savedAt: Date.now(),
    },
    ...existing,
  ].slice(0, 6);
  localStorage.setItem(STORAGE_KEYS.recentRecipes, JSON.stringify(next));
  return next;
}

export function clearRecentRecipes(): void {
  localStorage.removeItem(STORAGE_KEYS.recentRecipes);
}

/**
 * Scales numeric values inside an ingredient amount string (e.g. "250 g" * 2 -> "500 g",
 * "1,5 EL" * 2 -> "3 EL") without mangling text-only amounts like "etwas".
 */
export function scaleAmount(amount: string, multiplier: number): string {
  if (!amount || multiplier === 1) return amount;
  return amount.replace(/\d+(?:[.,]\d+)?/g, (match) => {
    const usesComma = match.includes(',');
    const value = Number.parseFloat(match.replace(',', '.'));
    if (!Number.isFinite(value)) return match;
    const scaled = Math.round(value * multiplier * 10) / 10;
    const formatted = Number.isInteger(scaled) ? String(scaled) : scaled.toFixed(1);
    return usesComma ? formatted.replace('.', ',') : formatted;
  });
}

export function formatEuro(amount: number): string {
  return new Intl.NumberFormat('de-DE', {
    style: 'currency',
    currency: 'EUR',
  }).format(amount);
}
