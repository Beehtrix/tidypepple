import type { Platform } from '@/platform';
import { stripeBilling } from './stripe';
import type { BillingProvider } from './types';

export type { BillingProvider, Checkout, PurchaseResult } from './types';

/** Stripe-Payment-Link (gehostete Checkout-Seite). Bewusst kein Embed – siehe docs/billing.md zur CSP. */
const CHECKOUT_BASE = ((): string | null => {
  const url = import.meta.env['VITE_STRIPE_CHECKOUT_URL'];
  return typeof url === 'string' && url !== '' ? url : null;
})();

/** Schalter für den Verkauf über Google Play, standardmäßig aus (siehe .env.example). */
export const PLAY_BILLING_ENABLED = import.meta.env['VITE_PLAY_BILLING'] === 'on';

/**
 * Welcher Bezahlweg gilt:
 * - Browser und Android-App zum Direktdownload (`android`): immer Stripe,
 *   unabhängig vom Play-Schalter. Die App öffnet den Checkout im Custom Tab.
 * - App aus Google Play (`twa`): nur Google Play, und nur wenn der Schalter an ist und Play
 *   antwortet. Sonst gar kein Kauf – ein Link zu Stripe wäre in einer Play-App unzulässig.
 */
export function selectBilling(
  platform: Platform,
  play: BillingProvider | null,
  stripe: BillingProvider = stripeBilling(CHECKOUT_BASE),
): BillingProvider | null {
  if (platform !== 'twa') return stripe;
  return play;
}
