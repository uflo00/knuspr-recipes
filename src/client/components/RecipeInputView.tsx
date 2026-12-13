import { useRef, useState, type ChangeEvent } from 'react';
import {
  Camera,
  ClipboardPaste,
  Clock,
  Sparkles,
  Trash2,
  X,
  Link as LinkIcon,
  FileText,
} from 'lucide-react';
import type { RecentRecipeEntry } from '../lib/storage';

interface RecipeInputViewProps {
  input: string;
  onInputChange: (val: string) => void;
  onSubmit: (payload: {
    input?: string;
    imageBase64?: string;
    imageMimeType?: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/heic' | 'image/heif';
  }) => void;
  recentRecipes: RecentRecipeEntry[];
  onClearRecent: () => void;
  onSelectRecent: (entry: RecentRecipeEntry) => void;
  missingGeminiKey: boolean;
  onOpenSettings: () => void;
}

const SUPPORTED_MIME = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);

async function readFileAsBase64(file: File): Promise<{
  base64: string;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/heic' | 'image/heif';
  previewUrl: string;
}> {
  const mimeType = SUPPORTED_MIME.has(file.type)
    ? (file.type as 'image/jpeg' | 'image/png' | 'image/webp' | 'image/heic' | 'image/heif')
    : 'image/jpeg';

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const commaIdx = result.indexOf(',');
      if (commaIdx === -1) {
        reject(new Error('Could not read image file.'));
        return;
      }
      resolve({
        base64: result.slice(commaIdx + 1),
        mimeType,
        previewUrl: result,
      });
    };
    reader.onerror = () => reject(new Error('Failed to read image file.'));
    reader.readAsDataURL(file);
  });
}

export function RecipeInputView({
  input,
  onInputChange,
  onSubmit,
  recentRecipes,
  onClearRecent,
  onSelectRecent,
  missingGeminiKey,
  onOpenSettings,
}: RecipeInputViewProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [photo, setPhoto] = useState<{
    name: string;
    base64: string;
    mimeType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/heic' | 'image/heif';
    previewUrl: string;
  } | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(null);

  const canSubmit = Boolean(input.trim() || photo);

  const handlePaste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) onInputChange(text);
    } catch {
      // Clipboard API unavailable or denied; user can paste manually
    }
  };

  const handlePhotoChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setPhotoError(null);

    if (file.size > 5 * 1024 * 1024) {
      setPhotoError('Please choose an image smaller than 5 MB.');
      return;
    }

    try {
      const encoded = await readFileAsBase64(file);
      setPhoto({ name: file.name, ...encoded });
    } catch (err) {
      setPhotoError(err instanceof Error ? err.message : 'Could not load image.');
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleSubmit = () => {
    if (!canSubmit) return;
    onSubmit({
      input: input.trim() || undefined,
      imageBase64: photo?.base64,
      imageMimeType: photo?.mimeType,
    });
  };

  const isUrl = /^https?:\/\//i.test(input.trim());

  return (
    <section className="mx-auto max-w-xl px-4 pb-12 pt-7 sm:pt-10">
      <div className="mb-6">
        <h1 className="font-display text-2xl font-extrabold tracking-tight text-ink sm:text-3xl">
          What are we cooking today?
        </h1>
        <p className="mt-1.5 text-sm leading-relaxed text-ink-muted">
          Paste a Cookidoo or recipe link, drop in ingredients, or snap a cookbook page to match
          products on Knuspr.de.
        </p>
      </div>

      {missingGeminiKey && (
        <button
          id="missing-gemini-banner"
          type="button"
          onClick={onOpenSettings}
          className="mb-5 flex w-full items-center justify-between gap-3 rounded-2xl border border-amber-300/80 bg-amber-50 px-4 py-3 text-left text-sm text-amber-900 transition hover:bg-amber-100/80"
        >
          <span>
            <strong className="font-semibold">Gemini API key needed.</strong> Add yours in Settings
            to extract recipe ingredients.
          </span>
          <span className="shrink-0 font-semibold text-amber-800 underline underline-offset-2">
            Settings
          </span>
        </button>
      )}

      <div className="rounded-2xl border border-border bg-surface p-4 shadow-sm">
        <div className="mb-2.5 flex items-center justify-between">
          <label
            htmlFor="recipe-input"
            className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-ink-muted"
          >
            {isUrl ? (
              <>
                <LinkIcon className="h-3.5 w-3.5 text-knuspr-600" />
                Recipe URL detected
              </>
            ) : (
              <>
                <FileText className="h-3.5 w-3.5 text-ink-muted" />
                Link or Recipe Text
              </>
            )}
          </label>
          <div className="flex items-center gap-1.5">
            {input && (
              <button
                type="button"
                onClick={() => onInputChange('')}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-ink-muted transition hover:bg-surface-muted hover:text-ink"
              >
                <X className="h-3.5 w-3.5" />
                Clear
              </button>
            )}
            <button
              id="btn-paste-clipboard"
              type="button"
              onClick={handlePaste}
              className="inline-flex items-center gap-1 rounded-lg bg-surface-muted px-2.5 py-1 text-xs font-medium text-ink transition hover:bg-knuspr-50 hover:text-knuspr-700"
            >
              <ClipboardPaste className="h-3.5 w-3.5" />
              Paste
            </button>
          </div>
        </div>

        <textarea
          id="recipe-input"
          value={input}
          onChange={(e) => onInputChange(e.target.value)}
          rows={5}
          placeholder="https://cookidoo.de/recipes/recipe/de-DE/r47883&#10;or paste any recipe text or ingredient list..."
          className="w-full resize-y rounded-xl border border-border bg-canvas/70 p-3.5 text-sm leading-relaxed text-ink placeholder:text-ink-muted/60 focus:border-knuspr-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-knuspr-500/20"
        />

        {/* Photo attachment for cookbook pages / screenshots */}
        <div className="mt-3">
          <input
            ref={fileInputRef}
            id="recipe-photo-input"
            type="file"
            accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
            onChange={handlePhotoChange}
            className="hidden"
          />

          {photo ? (
            <div className="flex items-center gap-3 rounded-xl border border-knuspr-100 bg-knuspr-50/60 p-2.5">
              <img
                src={photo.previewUrl}
                alt="Recipe preview"
                className="h-14 w-14 rounded-lg object-cover ring-1 ring-border"
              />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium text-ink">{photo.name}</div>
                <div className="text-xs text-knuspr-700">Ready to read with Gemini vision</div>
              </div>
              <button
                type="button"
                onClick={() => setPhoto(null)}
                aria-label="Remove recipe photo"
                className="rounded-lg p-1.5 text-ink-muted transition hover:bg-white hover:text-ink"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          ) : (
            <button
              id="btn-upload-photo"
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-canvas/50 px-3 py-2.5 text-xs font-medium text-ink-muted transition hover:border-knuspr-500/60 hover:bg-knuspr-50/40 hover:text-knuspr-700"
            >
              <Camera className="h-4 w-4" />
              Upload cookbook photo or recipe screenshot
            </button>
          )}
          {photoError && <p className="mt-1.5 text-xs text-red-600">{photoError}</p>}
        </div>

        <button
          id="btn-parse-recipe"
          type="button"
          disabled={!canSubmit}
          onClick={handleSubmit}
          className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-knuspr-600 px-5 py-3.5 text-sm font-bold text-white shadow-sm transition hover:bg-knuspr-700 active:scale-[0.99] disabled:cursor-not-allowed disabled:bg-border disabled:text-ink-muted disabled:shadow-none"
        >
          <Sparkles className="h-4 w-4" />
          Find Groceries on Knuspr
        </button>
      </div>

      {/* Quick try sample & recent recipes */}
      {recentRecipes.length > 0 && (
        <div className="mt-7">
          <div className="mb-2.5 flex items-center justify-between px-1">
            <h2 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-ink-muted">
              <Clock className="h-3.5 w-3.5" />
              Recent Recipes
            </h2>
            <button
              type="button"
              onClick={onClearRecent}
              className="inline-flex items-center gap-1 text-xs font-medium text-ink-muted transition hover:text-red-600"
            >
              <Trash2 className="h-3 w-3" />
              Clear
            </button>
          </div>
          <div className="space-y-2">
            {recentRecipes.map((entry) => (
              <button
                key={entry.id}
                type="button"
                onClick={() => onSelectRecent(entry)}
                className="flex w-full items-center justify-between gap-3 rounded-xl border border-border bg-surface px-3.5 py-2.5 text-left transition hover:border-knuspr-500/50 hover:bg-knuspr-50/30"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-semibold text-ink">{entry.title}</div>
                  <div className="truncate text-xs text-ink-muted">{entry.input}</div>
                </div>
                <span className="shrink-0 rounded-full bg-surface-muted px-2.5 py-0.5 text-xs font-medium text-ink-muted tabular-nums">
                  {entry.ingredientCount} items
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
