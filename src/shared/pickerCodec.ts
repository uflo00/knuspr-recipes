import type { ExtractedIngredient, LocationCoords, ParsedRecipe } from './types.js';

export interface PickerListInputItem {
  searchTerm: string;
  amount?: string;
  originalText?: string;
  category?: 'main' | 'pantry';
}

export interface PickerListPayload {
  title: string;
  servings: number | null;
  sourceUrl: string | null;
  location?: LocationCoords;
  items: PickerListInputItem[];
}

/**
 * Compact wire format for URL query parameter `/?list=<base64url>`:
 * { t: title, s?: servings, u?: sourceUrl, l?: [lat, lng], i: [searchTerm, amount?, originalText?, isPantry?][] }
 */
type CompactWireItem = [string, string?, string?, (0 | 1)?];

interface CompactWireList {
  t: string;
  s?: number;
  u?: string;
  l?: [string, string];
  i: CompactWireItem[];
}

function bytesToBase64Url(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64url');
  }
  let binary = '';
  for (let idx = 0; idx < bytes.length; idx++) {
    binary += String.fromCharCode(bytes[idx]!);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function base64UrlToBytes(encoded: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(encoded, 'base64url'));
  }
  const padded = encoded.replaceAll('-', '+').replaceAll('_', '/') + '==='.slice((encoded.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let idx = 0; idx < binary.length; idx++) {
    out[idx] = binary.charCodeAt(idx);
  }
  return out;
}

export function encodePickerListParam(payload: PickerListPayload): string {
  const wire: CompactWireList = {
    t: payload.title.trim().slice(0, 120) || 'Grocery Picker',
    ...(payload.servings ? { s: payload.servings } : {}),
    ...(payload.sourceUrl ? { u: payload.sourceUrl } : {}),
    ...(payload.location?.lat && payload.location?.lng
      ? { l: [payload.location.lat, payload.location.lng] }
      : {}),
    i: payload.items.slice(0, 40).map((item) => {
      const tuple: CompactWireItem = [item.searchTerm.trim()];
      const amt = item.amount?.trim() || '';
      const orig =
        item.originalText?.trim() && item.originalText.trim() !== item.searchTerm.trim()
          ? item.originalText.trim()
          : '';
      const isPantry: 0 | 1 = item.category === 'pantry' ? 1 : 0;

      if (isPantry) {
        tuple.push(amt, orig, 1);
      } else if (orig) {
        tuple.push(amt, orig);
      } else if (amt) {
        tuple.push(amt);
      }
      return tuple;
    }),
  };

  const jsonBytes = new TextEncoder().encode(JSON.stringify(wire));
  return bytesToBase64Url(jsonBytes);
}

export function decodePickerListParam(
  encoded: string
): { recipe: ParsedRecipe; location?: LocationCoords } | null {
  try {
    if (!encoded || encoded.length > 16_000) return null;
    const bytes = base64UrlToBytes(encoded);
    const wire = JSON.parse(new TextDecoder().decode(bytes)) as Partial<CompactWireList>;
    if (!wire || typeof wire.t !== 'string' || !Array.isArray(wire.i) || wire.i.length === 0) {
      return null;
    }

    const ingredients: ExtractedIngredient[] = [];
    for (let idx = 0; idx < Math.min(wire.i.length, 40); idx++) {
      const row = wire.i[idx];
      if (!Array.isArray(row) || typeof row[0] !== 'string' || !row[0].trim()) continue;
      const searchTerm = row[0].trim();
      const amount = typeof row[1] === 'string' ? row[1].trim() : '';
      const originalText =
        typeof row[2] === 'string' && row[2].trim() ? row[2].trim() : searchTerm;
      const category = row[3] === 1 ? 'pantry' : 'main';

      ingredients.push({
        id: `pick-${idx}-${searchTerm.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 12)}`,
        searchTerm,
        amount,
        originalText,
        score: category === 'pantry' ? 2 : 8,
        category,
      });
    }

    if (ingredients.length === 0) return null;

    const location =
      Array.isArray(wire.l) && typeof wire.l[0] === 'string' && typeof wire.l[1] === 'string'
        ? { lat: wire.l[0], lng: wire.l[1] }
        : undefined;

    return {
      recipe: {
        title: wire.t.trim() || 'Grocery Picker',
        servings: typeof wire.s === 'number' && wire.s > 0 ? wire.s : null,
        sourceUrl: typeof wire.u === 'string' && /^https?:\/\//i.test(wire.u) ? wire.u : null,
        ingredients,
      },
      location,
    };
  } catch {
    return null;
  }
}
