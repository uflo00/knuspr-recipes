import { Check, Loader2, Search, Sparkles } from 'lucide-react';

export type ProcessingStage = 'extracting' | 'searching';

interface ProcessingViewProps {
  stage: ProcessingStage;
  recipeTitle?: string;
  ingredientCount?: number;
}

export function ProcessingView({
  stage,
  recipeTitle,
  ingredientCount,
}: ProcessingViewProps) {
  const isSearching = stage === 'searching';

  return (
    <section className="mx-auto flex min-h-[65vh] max-w-md flex-col items-center justify-center px-6 py-12 text-center">
      <div className="mb-6 flex h-16 w-16 items-center justify-center rounded-2xl bg-knuspr-50 text-knuspr-600 ring-1 ring-knuspr-100">
        <Loader2 className="h-8 w-8 animate-spin" />
      </div>

      <h2 className="font-display text-xl font-bold text-ink">
        {isSearching ? 'Checking Knuspr shelves…' : 'Reading your recipe…'}
      </h2>

      {recipeTitle && (
        <p className="mt-1.5 text-sm font-medium text-knuspr-700">{recipeTitle}</p>
      )}

      <div className="mt-7 w-full space-y-2.5 text-left">
        <div
          className={`flex items-center gap-3 rounded-xl border px-4 py-3 text-sm transition ${
            isSearching
              ? 'border-knuspr-100 bg-knuspr-50/50 text-knuspr-800'
              : 'border-border bg-surface text-ink shadow-xs'
          }`}
        >
          <span
            className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${
              isSearching ? 'bg-knuspr-600 text-white' : 'bg-knuspr-50 text-knuspr-600'
            }`}
          >
            {isSearching ? <Check className="h-3.5 w-3.5" /> : <Sparkles className="h-3.5 w-3.5" />}
          </span>
          <span className="font-medium">
            {isSearching
              ? `Extracted ${ingredientCount ?? 0} ingredients`
              : 'Extracting ingredients with Gemini'}
          </span>
        </div>

        <div
          className={`flex items-center gap-3 rounded-xl border px-4 py-3 text-sm transition ${
            isSearching
              ? 'border-border bg-surface text-ink shadow-xs'
              : 'border-transparent bg-surface-muted/60 text-ink-muted'
          }`}
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-surface-muted text-ink-muted">
            <Search className="h-3.5 w-3.5" />
          </span>
          <span className="font-medium">
            {isSearching
              ? `Searching Knuspr.de in parallel (${ingredientCount ?? 0} queries)`
              : 'Match products on Knuspr.de'}
          </span>
        </div>
      </div>
    </section>
  );
}
