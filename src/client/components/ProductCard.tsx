import { useState } from 'react';
import { ExternalLink, Loader2, Minus, Plus, Package } from 'lucide-react';
import type { KnusprProduct } from '../../shared/types';
import { formatEuro } from '../lib/storage';

interface ProductCardProps {
  product: KnusprProduct;
  cartQuantity: number;
  isPending: boolean;
  isLoggedIn: boolean;
  onChangeQuantity: (delta: number) => void;
}

export function ProductCard({
  product,
  cartQuantity,
  isPending,
  isLoggedIn,
  onChangeQuantity,
}: ProductCardProps) {
  const [imgFailed, setImgFailed] = useState(false);
  const inCart = cartQuantity > 0;

  return (
    <article
      className={`group flex w-40 shrink-0 snap-start flex-col rounded-xl border bg-surface p-2.5 transition ${
        inCart
          ? 'border-knuspr-500 ring-1 ring-knuspr-500/20'
          : 'border-border hover:border-knuspr-500/50'
      }`}
    >
      <a
        href={product.productUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="block focus:outline-none"
      >
        <div className="relative mb-2 flex h-32 items-center justify-center overflow-hidden rounded-lg bg-canvas p-2">
          {product.imageUrl && !imgFailed ? (
            <img
              src={product.imageUrl}
              alt={product.productName}
              loading="lazy"
              onError={() => setImgFailed(true)}
              className="max-h-full max-w-full object-contain transition-transform duration-200 group-hover:scale-105"
            />
          ) : (
            <Package className="h-8 w-8 text-ink-muted/40" />
          )}

          <span
            aria-hidden="true"
            className="absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-white/85 text-ink-muted opacity-0 shadow-2xs backdrop-blur transition group-hover:opacity-100"
          >
            <ExternalLink className="h-3 w-3" />
          </span>

          {!product.inStock && (
            <span className="absolute left-1.5 top-1.5 rounded-md bg-ink/80 px-1.5 py-0.5 text-[10px] font-semibold text-white">
              Out of stock
            </span>
          )}
        </div>

        <h4 className="line-clamp-2 min-h-[2.25rem] text-xs font-semibold leading-snug text-ink group-hover:text-knuspr-700">
          {product.productName}
        </h4>

        <div className="mt-1 truncate text-[11px] text-ink-muted">
          {product.textualAmount || '\u00A0'}
        </div>
      </a>

      <div className="mt-auto flex items-center justify-between border-t border-border/70 pt-2.5">
        <span className="font-display text-sm font-bold text-knuspr-700 tabular-nums">
          {formatEuro(product.price)}
        </span>

        {isLoggedIn ? (
          inCart ? (
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={isPending}
                onClick={() => onChangeQuantity(-1)}
                aria-label={`Remove one ${product.productName}`}
                className="flex h-7 w-7 items-center justify-center rounded-full bg-surface-muted text-ink transition hover:bg-border active:scale-95 disabled:opacity-50"
              >
                <Minus className="h-3.5 w-3.5" />
              </button>
              <span className="w-5 text-center text-xs font-bold text-ink tabular-nums">
                {isPending ? <Loader2 className="mx-auto h-3.5 w-3.5 animate-spin" /> : cartQuantity}
              </span>
              <button
                type="button"
                disabled={isPending}
                onClick={() => onChangeQuantity(1)}
                aria-label={`Add one more ${product.productName}`}
                className="flex h-7 w-7 items-center justify-center rounded-full bg-knuspr-600 text-white shadow-xs transition hover:bg-knuspr-700 active:scale-95 disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={isPending || !product.inStock}
              onClick={() => onChangeQuantity(1)}
              aria-label={`Add ${product.productName} to cart`}
              className="flex h-7 w-7 items-center justify-center rounded-full bg-ink text-white shadow-xs transition hover:bg-knuspr-600 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Plus className="h-3.5 w-3.5" />
              )}
            </button>
          )
        ) : (
          <span className="text-[10px] font-medium text-ink-muted">Sign in</span>
        )}
      </div>
    </article>
  );
}
