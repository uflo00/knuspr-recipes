import { useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Loader2,
  Pencil,
  Search,
  Check,
  X,
  Users,
} from 'lucide-react';
import type {
  IngredientSearchResult,
  KnusprCart,
  KnusprProduct,
  ParsedRecipe,
} from '../../shared/types';
import { formatEuro, scaleAmount } from '../lib/storage';
import { ProductCard } from './ProductCard';

interface ResultsViewProps {
  recipe: ParsedRecipe;
  results: IngredientSearchResult[];
  cart: KnusprCart;
  pendingIds: Set<number>;
  isLoggedIn: boolean;
  onBack: () => void;
  onChangeQuantity: (product: KnusprProduct, delta: number) => void;
  onReSearchIngredient: (ingredientId: string, newTerm: string) => Promise<void>;
  onOpenCart: () => void;
}

const SCALE_OPTIONS = [0.5, 1, 1.5, 2];

interface IngredientRowProps {
  row: IngredientSearchResult;
  multiplier: number;
  cartByProductId: Map<number, number>;
  pendingIds: Set<number>;
  isLoggedIn: boolean;
  onChangeQuantity: (product: KnusprProduct, delta: number) => void;
  onReSearch: (newTerm: string) => Promise<void>;
}

function IngredientRow({
  row,
  multiplier,
  cartByProductId,
  pendingIds,
  isLoggedIn,
  onChangeQuantity,
  onReSearch,
}: IngredientRowProps) {
  const [isEditing, setIsEditing] = useState(false);
  const [draftTerm, setDraftTerm] = useState(row.ingredient.searchTerm);
  const [isSearching, setIsSearching] = useState(false);

  const scaledAmount = scaleAmount(row.ingredient.amount, multiplier);
  const matchedInCartCount = row.products.reduce(
    (acc, p) => acc + (cartByProductId.get(p.productId) ?? 0),
    0
  );

  const handleSubmitEdit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = draftTerm.trim();
    if (!trimmed) return;
    setIsSearching(true);
    try {
      await onReSearch(trimmed);
      setIsEditing(false);
    } finally {
      setIsSearching(false);
    }
  };

  return (
    <section className="overflow-hidden rounded-2xl border border-border bg-surface shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/80 bg-surface-muted/60 px-4 py-2.5">
        {isEditing ? (
          <form onSubmit={handleSubmitEdit} className="flex flex-1 items-center gap-2">
            <input
              type="text"
              value={draftTerm}
              onChange={(e) => setDraftTerm(e.target.value)}
              autoFocus
              aria-label="Edit Knuspr search term"
              className="flex-1 rounded-lg border border-knuspr-500 bg-white px-2.5 py-1 text-sm font-medium text-ink focus:outline-none focus:ring-2 focus:ring-knuspr-500/20"
            />
            <button
              type="submit"
              disabled={isSearching || !draftTerm.trim()}
              className="inline-flex h-8 items-center gap-1 rounded-lg bg-knuspr-600 px-2.5 text-xs font-semibold text-white transition hover:bg-knuspr-700 disabled:opacity-50"
            >
              {isSearching ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
              Search
            </button>
            <button
              type="button"
              onClick={() => {
                setDraftTerm(row.ingredient.searchTerm);
                setIsEditing(false);
              }}
              aria-label="Cancel edit"
              className="flex h-8 w-8 items-center justify-center rounded-lg text-ink-muted hover:bg-white hover:text-ink"
            >
              <X className="h-4 w-4" />
            </button>
          </form>
        ) : (
          <>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <h3 className="font-display text-sm font-bold text-ink">
                  {row.ingredient.searchTerm}
                </h3>
                {scaledAmount && (
                  <span className="text-xs font-medium text-ink-muted">{scaledAmount}</span>
                )}
                {matchedInCartCount > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-knuspr-100 px-2 py-0.5 text-[10px] font-bold text-knuspr-800">
                    <Check className="h-2.5 w-2.5" />
                    {matchedInCartCount} in cart
                  </span>
                )}
              </div>
              {row.ingredient.originalText.toLowerCase() !==
                row.ingredient.searchTerm.toLowerCase() && (
                <div className="truncate text-[11px] text-ink-muted">
                  Recipe: {row.ingredient.originalText}
                </div>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setDraftTerm(row.ingredient.searchTerm);
                  setIsEditing(true);
                }}
                title="Edit search term"
                className="inline-flex items-center gap-1 rounded-lg border border-border bg-white px-2 py-1 text-[11px] font-medium text-ink-muted transition hover:border-knuspr-500/50 hover:text-knuspr-700"
              >
                <Pencil className="h-3 w-3" />
                Refine
              </button>
              <span className="rounded-lg border border-border bg-white px-2 py-1 text-[11px] font-semibold text-ink-muted tabular-nums">
                {row.products.length}
              </span>
            </div>
          </>
        )}
      </div>

      <div className="p-3">
        {row.error ? (
          <div className="rounded-xl bg-red-50 px-3 py-2.5 text-xs text-red-700">
            Search error: {row.error}
          </div>
        ) : row.products.length === 0 ? (
          <div className="flex items-center justify-between gap-3 rounded-xl bg-canvas px-3.5 py-3 text-xs text-ink-muted">
            <span>No direct matches found on Knuspr.</span>
            <button
              type="button"
              onClick={() => setIsEditing(true)}
              className="inline-flex items-center gap-1 font-semibold text-knuspr-700 hover:underline"
            >
              <Search className="h-3.5 w-3.5" />
              Try another term
            </button>
          </div>
        ) : (
          <div className="shelf-scroll flex snap-x gap-3 overflow-x-auto pb-1.5">
            {row.products.map((product) => (
              <ProductCard
                key={product.productId}
                product={product}
                cartQuantity={cartByProductId.get(product.productId) ?? 0}
                isPending={pendingIds.has(product.productId)}
                isLoggedIn={isLoggedIn}
                onChangeQuantity={(delta) => onChangeQuantity(product, delta)}
              />
            ))}
          </div>
        )}

        <div className="mt-2 flex justify-end">
          <a
            href={`https://www.knuspr.de/suche?q=${encodeURIComponent(row.ingredient.searchTerm)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-[11px] font-medium text-knuspr-700 hover:underline"
          >
            More on Knuspr.de
            <ExternalLink className="h-3 w-3" />
          </a>
        </div>
      </div>
    </section>
  );
}

export function ResultsView({
  recipe,
  results,
  cart,
  pendingIds,
  isLoggedIn,
  onBack,
  onChangeQuantity,
  onReSearchIngredient,
  onOpenCart,
}: ResultsViewProps) {
  const [multiplier, setMultiplier] = useState(1);
  const [showPantry, setShowPantry] = useState(false);
  const [hidePicked, setHidePicked] = useState(false);

  const cartByProductId = new Map<number, number>();
  for (const item of cart.items) {
    cartByProductId.set(item.productId, item.quantity);
  }

  const isRowPicked = (row: IngredientSearchResult) =>
    row.products.some((p) => (cartByProductId.get(p.productId) ?? 0) > 0);

  const mainRows = results.filter((r) => r.ingredient.category === 'main');
  const pantryRows = results.filter((r) => r.ingredient.category === 'pantry');
  const pickedMainCount = mainRows.filter(isRowPicked).length;
  const visibleMainRows = hidePicked ? mainRows.filter((r) => !isRowPicked(r)) : mainRows;

  const hasAmounts =
    recipe.servings !== null || results.some((r) => Boolean(r.ingredient.amount.trim()));
  const scaledServings =
    recipe.servings !== null ? Math.round(recipe.servings * multiplier * 10) / 10 : null;

  return (
    <div className="mx-auto max-w-3xl px-4 pb-32 pt-4">
      {/* Recipe / Picker bar */}
      <div className="mb-5 rounded-2xl border border-border bg-surface p-4 shadow-xs">
        <div className="flex items-start justify-between gap-3">
          <button
            id="btn-results-back"
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-semibold text-ink-muted transition hover:bg-surface-muted hover:text-ink"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            New search
          </button>

          {recipe.sourceUrl && (
            <a
              href={recipe.sourceUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-xs font-medium text-knuspr-700 hover:underline"
            >
              Original recipe
              <ExternalLink className="h-3 w-3" />
            </a>
          )}
        </div>

        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <h1 className="font-display text-xl font-extrabold text-ink sm:text-2xl">
            {recipe.title}
          </h1>

          {isLoggedIn && mainRows.length > 0 && (
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded-full bg-knuspr-50 px-2.5 py-1 text-xs font-semibold text-knuspr-800 tabular-nums">
                <Check className="h-3.5 w-3.5 text-knuspr-600" />
                {pickedMainCount} / {mainRows.length} picked
              </span>
              {pickedMainCount > 0 && (
                <button
                  type="button"
                  onClick={() => setHidePicked((v) => !v)}
                  className={`rounded-full border px-2.5 py-1 text-xs font-semibold transition ${
                    hidePicked
                      ? 'border-knuspr-600 bg-knuspr-600 text-white'
                      : 'border-border bg-surface-muted text-ink-muted hover:text-ink'
                  }`}
                >
                  {hidePicked ? 'Show all' : 'Hide picked'}
                </button>
              )}
            </div>
          )}
        </div>

        {hasAmounts && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-border/70 pt-3">
            <div className="flex items-center gap-2 text-xs text-ink-muted">
              <Users className="h-3.5 w-3.5" />
              <span>
                {scaledServings !== null ? `${scaledServings} servings` : 'Scale amounts'}
              </span>
            </div>

            <div className="inline-flex rounded-xl bg-surface-muted p-0.5">
              {SCALE_OPTIONS.map((factor) => (
                <button
                  key={factor}
                  type="button"
                  onClick={() => setMultiplier(factor)}
                  className={`rounded-lg px-2.5 py-1 text-xs font-semibold tabular-nums transition ${
                    multiplier === factor
                      ? 'bg-white text-knuspr-700 shadow-xs'
                      : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  {factor}×
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Main ingredients */}
      <div className="space-y-4">
        {visibleMainRows.length === 0 && hidePicked ? (
          <div className="rounded-2xl border border-knuspr-100 bg-knuspr-50/70 p-6 text-center">
            <div className="font-display text-base font-bold text-knuspr-800">
              All {mainRows.length} items picked!
            </div>
            <p className="mt-1 text-xs text-knuspr-700">
              Tap Checkout on Knuspr.de below or show all items to adjust quantities.
            </p>
            <button
              type="button"
              onClick={() => setHidePicked(false)}
              className="mt-3 rounded-xl bg-white px-3.5 py-1.5 text-xs font-semibold text-knuspr-700 shadow-2xs ring-1 ring-knuspr-200 hover:bg-knuspr-50"
            >
              Show all items
            </button>
          </div>
        ) : (
          visibleMainRows.map((row) => (
            <IngredientRow
              key={row.ingredient.id}
              row={row}
              multiplier={multiplier}
              cartByProductId={cartByProductId}
              pendingIds={pendingIds}
              isLoggedIn={isLoggedIn}
              onChangeQuantity={onChangeQuantity}
              onReSearch={(newTerm) => onReSearchIngredient(row.ingredient.id, newTerm)}
            />
          ))
        )}
      </div>

      {/* Collapsible pantry staples */}
      {pantryRows.length > 0 && (
        <div className="mt-6">
          <button
            id="btn-toggle-pantry"
            type="button"
            onClick={() => setShowPantry((prev) => !prev)}
            className="flex w-full items-center justify-between rounded-2xl border border-border bg-surface-muted/80 px-4 py-3 text-left transition hover:bg-surface-muted"
          >
            <div>
              <div className="font-display text-sm font-bold text-ink">
                Pantry Staples ({pantryRows.length})
              </div>
              <div className="text-xs text-ink-muted">
                Basics you may already have at home (salt, oil, spices…)
              </div>
            </div>
            {showPantry ? (
              <ChevronUp className="h-4 w-4 text-ink-muted" />
            ) : (
              <ChevronDown className="h-4 w-4 text-ink-muted" />
            )}
          </button>

          {showPantry && (
            <div className="mt-3 space-y-4">
              {pantryRows.map((row) => (
                <IngredientRow
                  key={row.ingredient.id}
                  row={row}
                  multiplier={multiplier}
                  cartByProductId={cartByProductId}
                  pendingIds={pendingIds}
                  isLoggedIn={isLoggedIn}
                  onChangeQuantity={onChangeQuantity}
                  onReSearch={(newTerm) => onReSearchIngredient(row.ingredient.id, newTerm)}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* Sticky bottom checkout bar */}
      <div className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-white/95 backdrop-blur safe-pb">
        <div className="mx-auto flex max-w-3xl items-center gap-3 px-4 pt-3">
          {isLoggedIn && (
            <button
              type="button"
              onClick={onOpenCart}
              className="flex flex-col rounded-xl border border-border bg-canvas px-3.5 py-2 text-left transition hover:border-knuspr-500/50"
            >
              <span className="text-[11px] font-medium text-ink-muted">
                {cart.totalItemCount} {cart.totalItemCount === 1 ? 'item' : 'items'}
              </span>
              <span className="font-display text-sm font-bold text-ink tabular-nums">
                {formatEuro(cart.totalPrice)}
              </span>
            </button>
          )}

          <a
            href="https://www.knuspr.de/bestellung/mein-warenkorb"
            target="_blank"
            rel="noopener noreferrer"
            className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-knuspr-600 px-5 py-3 text-sm font-bold text-white shadow-sm transition hover:bg-knuspr-700"
          >
            <span>Checkout on Knuspr.de</span>
            <ExternalLink className="h-4 w-4" />
          </a>
        </div>
      </div>
    </div>
  );
}
