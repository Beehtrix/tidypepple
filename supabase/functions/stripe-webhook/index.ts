/**
 * Stripe-Webhook (Managed Payments) → Tabelle `subscriptions`.
 *
 * Läuft als Supabase Edge Function (Deno). Die eigentliche Logik steht in
 * `../_shared/stripe.ts` und ist dort ohne Deno testbar; hier bleibt nur die Verdrahtung.
 *
 * Einrichten (Einzelheiten in docs/billing.md):
 *   supabase secrets set STRIPE_WEBHOOK_SECRET=whsec_...
 *   supabase secrets set STRIPE_SECRET_KEY=rk_live_...        # eingeschränkter Key, nur lesen
 *   supabase secrets set STRIPE_PRICE_IDS=price_...,price_... # Preise des Sync-Abos
 *   supabase secrets set STRIPE_ALLOW_TEST_MODE=true          # nur solange getestet wird
 *   supabase functions deploy stripe-webhook --no-verify-jwt
 *
 * `--no-verify-jwt` ist nötig, weil Stripe kein Supabase-Token mitschickt. Authentifiziert
 * wird stattdessen über die Signatur im Header `Stripe-Signature` – deshalb ist deren
 * Prüfung hier die einzige Sicherheitsgrenze und darf nie übersprungen werden.
 */

import { createClient } from 'jsr:@supabase/supabase-js@2';
import {
  parseEvent,
  parsePriceIds,
  STRIPE_API_VERSION,
  subscriptionState,
  verifySignature,
  wantsLoginLink,
  type StripeEvent,
  type StripeSubscription,
} from '../_shared/stripe.ts';

const WEBHOOK_SECRET = Deno.env.get('STRIPE_WEBHOOK_SECRET') ?? '';
// Zum Abrufen des Abos. Ein eingeschränkter Key (rk_…) mit Leserecht auf Subscriptions und
// Customers genügt; mehr soll diese Function nicht können.
const SECRET_KEY = Deno.env.get('STRIPE_SECRET_KEY') ?? '';
// Nur Abos mit diesen Preisen berechtigen. Der Webhook sieht alle Abos des Stripe-Kontos –
// auch die anderer Produkte.
const PRICE_IDS = parsePriceIds(Deno.env.get('STRIPE_PRICE_IDS'));
// Testkäufe nur annehmen, wenn ausdrücklich erlaubt – sonst gäben sie im Echtbetrieb
// kostenlos Sync-Berechtigung.
const ALLOW_TEST_MODE = Deno.env.get('STRIPE_ALLOW_TEST_MODE') === 'true';
// Adresse der App. Ohne sie wird nach einem Kauf ohne Konto kein Anmeldelink verschickt;
// der Käufer kann sich dann trotzdem selbst mit der E-Mail aus der Bestellung anmelden.
const APP_URL = Deno.env.get('APP_URL') ?? '';
const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

const missingSecrets = (): string[] =>
  (
    [
      ['STRIPE_WEBHOOK_SECRET', WEBHOOK_SECRET !== ''],
      ['STRIPE_SECRET_KEY', SECRET_KEY !== ''],
      ['STRIPE_PRICE_IDS', PRICE_IDS.size > 0],
      ['SUPABASE_SERVICE_ROLE_KEY', SERVICE_ROLE_KEY !== ''],
    ] as const
  )
    .filter(([, ok]) => !ok)
    .map(([name]) => name);

/**
 * Für Uptime Kuma (HTTP-Monitor, GET): 200, wenn die Function läuft, konfiguriert ist und die
 * Datenbank erreicht. Sonst merkt niemand, dass Käufe ins Leere laufen – Stripe wiederholt
 * fehlgeschlagene Events bis zu drei Tage und gibt dann auf. Die Antwort nennt keine
 * Einzelheiten; die stehen im Log.
 */
async function health(): Promise<Response> {
  const missing = missingSecrets();
  if (missing.length > 0) {
    console.error('Health: Secrets fehlen:', missing.join(', '));
    return new Response('Nicht konfiguriert', { status: 503 });
  }
  const { error } = await createClient(SUPABASE_URL, SERVICE_ROLE_KEY)
    .from('subscriptions')
    .select('provider_sub_id')
    .limit(1);
  if (error !== null) {
    console.error('Health: Datenbank nicht erreichbar:', error.message);
    return new Response('Datenbank nicht erreichbar', { status: 503 });
  }
  return new Response('OK', { status: 200 });
}

/** Das Abo frisch bei Stripe holen, mit Kunde (für die E-Mail). */
async function fetchSubscription(id: string): Promise<StripeSubscription | null> {
  const url = `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(id)}?expand[]=customer`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${SECRET_KEY}`, 'Stripe-Version': STRIPE_API_VERSION },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Stripe antwortet ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return (await res.json()) as StripeSubscription;
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'GET') return health();
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });

  // 500 statt 200: Stripe wiederholt das Event, sobald der Wert gesetzt ist, und im
  // Dashboard steht der Fehlschlag sichtbar – ein stilles „Ignoriert“ verlöre den Kauf.
  const missing = missingSecrets();
  if (missing.length > 0) {
    console.error('Secrets fehlen – Webhook wird abgelehnt:', missing.join(', '));
    return new Response('Nicht konfiguriert', { status: 500 });
  }

  // Erst den rohen Text lesen, dann prüfen, dann parsen. Ein vorheriges `req.json()`
  // würde die signierte Bytefolge verändern und die Prüfung wertlos machen.
  const rawBody = await req.text();
  const valid = await verifySignature(rawBody, req.headers.get('Stripe-Signature'), WEBHOOK_SECRET);
  if (!valid) return new Response('Ungültige Signatur', { status: 401 });

  let payload: StripeEvent;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return new Response('Kein gültiges JSON', { status: 400 });
  }

  // Irrelevantes Event oder nicht erlaubter Testmodus: mit 200 bestätigen, sonst wiederholt
  // Stripe tagelang.
  const ref = parseEvent(payload, { allowTestMode: ALLOW_TEST_MODE });
  if (ref === null) {
    console.log('Ignoriert:', payload.type, payload.id, payload.livemode === true ? 'live' : 'test');
    return new Response('Ignoriert', { status: 200 });
  }

  let sub: StripeSubscription | null;
  try {
    sub = await fetchSubscription(ref.subscriptionId);
  } catch (e) {
    console.error('Abo nicht abrufbar:', ref.subscriptionId, e instanceof Error ? e.message : e);
    // 500 ⇒ Stripe versucht es erneut.
    return new Response('Stripe nicht erreichbar', { status: 500 });
  }
  // Ein Abo, das es nicht (mehr) gibt, oder eines mit fremdem Preis: Protokolliert, damit
  // ein vergessener Preis in STRIPE_PRICE_IDS in den Logs auffällt.
  const state = sub === null ? null : subscriptionState(sub, PRICE_IDS);
  if (state === null) {
    const prices = sub?.items?.data?.map((i) => i.price?.id).join(',');
    console.log('Ignoriert (kein Sync-Abo):', ref.event, ref.subscriptionId, prices ?? 'nicht gefunden');
    return new Response('Ignoriert', { status: 200 });
  }

  const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

  // Webhooks treffen doppelt und gelegentlich verdreht ein. Die Funktion verwirft ein Event,
  // das älter ist als der gespeicherte Stand. Weil der Zustand eben frisch abgerufen wurde,
  // geht dabei nichts verloren. Eine vorhandene Zuordnung zum Konto bleibt erhalten, wenn
  // das Event keine mitbringt – Konto und Checkout-E-Mail kennt nur checkout.session.completed.
  const { error } = await supabase.rpc('apply_subscription_event', {
    p_provider_sub_id: state.providerSubId,
    p_user_id: ref.userId,
    p_email: ref.email ?? state.email,
    p_provider: 'stripe',
    p_provider_customer_id: state.providerCustomerId,
    p_status: state.status,
    p_provider_status: state.providerStatus,
    p_current_period_end: state.currentPeriodEnd,
    p_event_at: ref.eventAt,
  });

  if (error !== null) {
    console.error('Abo konnte nicht geschrieben werden:', error.message);
    // 500 ⇒ Stripe versucht es erneut. Genau das ist hier erwünscht.
    return new Response('Schreibfehler', { status: 500 });
  }

  // Erst nach dem Schreiben: die Mail soll nur rausgehen, wenn das Abo auch gilt.
  // Ein Fehler hier wird nur protokolliert – ein 500 ließe Stripe wiederholen und ggf.
  // mehrere Mails verschicken, und anmelden kann sich der Käufer auch selbst.
  if (wantsLoginLink(ref) && ref.email !== null && APP_URL !== '') {
    const { error: mailError } = await supabase.auth.signInWithOtp({
      email: ref.email,
      options: { emailRedirectTo: APP_URL },
    });
    if (mailError !== null) console.error('Anmeldelink nach Kauf nicht verschickt:', mailError.message);
  }

  return new Response('OK', { status: 200 });
});
