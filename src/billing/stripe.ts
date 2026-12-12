import type { Session } from '@supabase/supabase-js';
import type { BillingProvider, Checkout } from './types';

/**
 * Adresse des Stripe-Payment-Links (mit Managed Payments). Angemeldet wird das Konto als
 * `client_reference_id` mitgegeben, damit das Abo direkt daran hängt, und die E-Mail
 * vorbelegt. Ohne Anmeldung ("erst bezahlen") bleibt die Adresse nackt: dann ordnet der
 * Webhook das Abo über die E-Mail aus dem Checkout zu.
 */
export function checkoutUrlFor(base: string | null, session: Session | null): string | null {
  if (base === null) return null;
  try {
    const url = new URL(base);
    if (session !== null) {
      url.searchParams.set('client_reference_id', session.user.id);
      if (session.user.email !== undefined) url.searchParams.set('prefilled_email', session.user.email);
    }
    return url.toString();
  } catch {
    return null;
  }
}

export function stripeBilling(base: string | null): BillingProvider {
  return {
    id: 'stripe',
    allowsPurchaseWithoutAccount: true,
    checkout: (session): Checkout | null => {
      const href = checkoutUrlFor(base, session);
      return href === null ? null : { kind: 'link', href };
    },
  };
}
