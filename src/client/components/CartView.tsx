import { useState } from 'react';
import {
  ArrowLeft,
  ExternalLink,
  Loader2,
  Minus,
  Package,
  Plus,
  RefreshCw,
  ShoppingBag,
  Trash2,
} from 'lucide-react';
import type { KnusprCart, KnusprCartItem } from '../../shared/types';
import { formatEuro } from '../lib/storage';

interface CartViewProps {
  cart: KnusprCart;
  isLoading: boolean;
  pendingIds: Set<number>;
  onBack: () => void;
  onRefresh: () => void;
  onChangeQuantity: (item: KnusprCartItem, delta: number) => void;
  onRemoveItem: (item: KnusprCartItem) => void;
}

function CartItemRow({
  item,
  isPending,
  onChangeQuantity,
  onRemoveItem,
}: {
  item: KnusprCartItem;
  isPending: boolean;
  onChangeQuantity: (delta: number) => void;
  onRemoveItem: () => void;
}) {
  const [imgFailed, setImgFailed] = useState(false);

  return (
    <article className="flex items-center gap-3 rounded-2xl border border-border bg-surface p-3 shadow-xs transition hover:border-knuspr-500/40">
      <a
        href={item.productUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="group flex min-w-0 flex-1 items-center gap-3 focus:outline-none"
      >
        <div className="flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-canvas p-1.5">
          {item.imageUrl && !imgFailed ? (
            <img
              src={item.imageUrl}
              alt={item.productName}
              loading="lazy"
              onError={() => setImgFailed(true)}
              className="max-h-full max-w-full object-contain transition-transform duration-150 group-hover:scale-105"
            />
          ) : (
            <Package className="h-5 w-5 text-ink-muted/40" />
          )}
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-sm font-semibold text-ink group-hover:text-knuspr-700">
              {item.productName}
            </span>
            <ExternalLink className="h-3 w-3 shrink-0 text-ink-muted/50 transition group-hover:text-knuspr-600" />
          </div>
          <div className="mt-0.5 flex items-center gap-2 text-xs text-ink-muted">
            <span className="font-bold text-knuspr-700 tabular-nums">
              {formatEuro(item.price)}
            </span>
            {item.textualAmount && <span>· {item.textualAmount}</span>}
          </div>
        </div>
      </a>

      <div className="flex items-center gap-1.5">
        <button
          type="button"
          disabled={isPending}
          onClick={() => onChangeQuantity(-1)}
          aria-label={`Decrease quantity of ${item.productName}`}
          className="flex h-8 w-8 items-center justify-center rounded-full bg-surface-muted text-ink transition hover:bg-border disabled:opacity-50"
        >
          <Minus className="h-3.5 w-3.5" />
        </button>
        <span className="w-6 text-center text-sm font-bold text-ink tabular-nums">
          {isPending ? <Loader2 className="mx-auto h-3.5 w-3.5 animate-spin" /> : item.quantity}
        </span>
        <button
          type="button"
          disabled={isPending}
          onClick={() => onChangeQuantity(1)}
          aria-label={`Increase quantity of ${item.productName}`}
          className="flex h-8 w-8 items-center justify-center rounded-full bg-knuspr-600 text-white transition hover:bg-knuspr-700 disabled:opacity-50"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          disabled={isPending}
          onClick={onRemoveItem}
          aria-label={`Remove ${item.productName}`}
          className="ml-1 flex h-8 w-8 items-center justify-center rounded-full text-ink-muted transition hover:bg-red-50 hover:text-red-600 disabled:opacity-50"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>
    </article>
  );
}

export function CartView({
  cart,
  isLoading,
  pendingIds,
  onBack,
  onRefresh,
  onChangeQuantity,
  onRemoveItem,
}: CartViewProps) {
  return (
    <section className="mx-auto flex min-h-[calc(100dvh-4rem)] max-w-2xl flex-col px-4 pb-28 pt-4">
      <div className="mb-4 flex items-center justify-between">
        <button
          id="btn-cart-back"
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-sm font-semibold text-ink-muted transition hover:bg-surface-muted hover:text-ink"
        >
          <ArrowLeft className="h-4 w-4" />
          Back
        </button>

        <div className="text-center">
          <h1 className="font-display text-lg font-extrabold text-ink">Your Knuspr Cart</h1>
          {cart.items.length > 0 && (
            <p className="text-xs font-medium text-knuspr-700 tabular-nums">
              {cart.totalItemCount} items · {formatEuro(cart.totalPrice)}
            </p>
          )}
        </div>

        <button
          id="btn-cart-refresh"
          type="button"
          onClick={onRefresh}
          disabled={isLoading}
          aria-label="Refresh cart"
          className="flex h-9 w-9 items-center justify-center rounded-xl border border-border bg-surface text-ink-muted transition hover:border-knuspr-500/50 hover:text-knuspr-700"
        >
          <RefreshCw className={`h-4 w-4 ${isLoading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {cart.items.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center rounded-2xl border border-border bg-surface p-10 text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-surface-muted text-ink-muted">
            <ShoppingBag className="h-6 w-6" />
          </div>
          <h2 className="font-display text-base font-bold text-ink">Your cart is empty</h2>
          <p className="mt-1 max-w-xs text-xs text-ink-muted">
            Search a recipe and tap the + button on products to add them straight to Knuspr.de.
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {cart.items.map((item) => (
            <CartItemRow
              key={item.orderFieldId}
              item={item}
              isPending={pendingIds.has(item.productId)}
              onChangeQuantity={(delta) => onChangeQuantity(item, delta)}
              onRemoveItem={() => onRemoveItem(item)}
            />
          ))}
        </div>
      )}

      <div className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-white/95 backdrop-blur safe-pb">
        <div className="mx-auto flex max-w-2xl items-center justify-between gap-4 px-4 pt-3">
          <div>
            <div className="text-[11px] font-medium text-ink-muted">Estimated total</div>
            <div className="font-display text-lg font-extrabold text-ink tabular-nums">
              {formatEuro(cart.totalPrice)}
            </div>
          </div>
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
    </section>
  );
}
