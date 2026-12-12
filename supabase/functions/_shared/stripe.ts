/**
 * Reine Logik der Stripe-Anbindung (Managed Payments): Signaturprüfung, Event lesen,
 * Abo auf das eigene Vokabular abbilden.
 *
 * Bewusst ohne Deno- und ohne Supabase-Bezug, damit sie in den normalen Unit-Tests läuft.
 * Die Edge Function daneben ist nur noch Verdrahtung.
 */

/** Anbieterunabhängiges Vokabular – siehe `subscriptions.status` in 0001_schema.sql. */
export type SubscriptionStatus = 'active' | 'past_due' | 'paused' | 'canceled';

/** Stripe-API-Version, mit der die Function das Abo abruft. Managed Payments braucht basil. */
export const STRIPE_API_VERSION = '2025-03-31.basil';

/** So alt darf eine Signatur sein (Sekunden), wie in Stripes eigenen Bibliotheken. */
export const SIGNATURE_TOLERANCE_S = 300;

const HEX = /^[0-9a-f]+$/i;

/** Vergleich ohne frühen Abbruch, damit die Laufzeit nichts über das Geheimnis verrät. */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Header `Stripe-Signature: t=<unix>,v1=<hex>[,v1=<hex>…]` prüfen.
 *
 * Signiert ist `<t>.<roher Body>` mit dem Webhook-Secret (`whsec_…`, so wie es im Dashboard
 * steht). Der Body muss unverändert hereinkommen – wer vorher `await req.json()` aufruft und
 * neu serialisiert, prüft eine andere Bytefolge. Mehrere `v1` gibt es, während Stripe das
 * Secret rotiert; einer muss passen. Der Zeitstempel verhindert, dass ein mitgeschnittener
 * Request später noch einmal eingespielt wird.
 */
export async function verifySignature(
  rawBody: string,
  header: string | null,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (header === null || header === '' || secret === '') return false;

  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const [key, value] = part.split('=', 2).map((s) => s.trim());
    if (key === 't' && value !== undefined && /^\d+$/.test(value)) timestamp = Number(value);
    if (key === 'v1' && value !== undefined && HEX.test(value)) signatures.push(value.toLowerCase());
  }
  if (timestamp === null || signatures.length === 0) return false;
  if (Math.abs(nowSeconds - timestamp) > SIGNATURE_TOLERANCE_S) return false;

  const expected = await hmacHex(secret, `${timestamp}.${rawBody}`);
  // Alle vergleichen, nicht beim ersten Treffer aufhören – gleiche Laufzeit für alle Fälle.
  return signatures.map((s) => timingSafeEqual(expected, s)).includes(true);
}

/**
 * Events, die ein Abo anlegen oder verändern. Alles andere wird bestätigt und ignoriert.
 *
 * `checkout.session.completed` ist das einzige Event mit `client_reference_id`, also dem
 * Konto, mit dem gekauft wurde. Die `customer.subscription.*`-Events tragen den Zustand.
 * Rechnungs-Events (`invoice.*`) braucht es nicht: was eine Zahlung am Abo ändert, meldet
 * Stripe zusätzlich als `customer.subscription.updated`.
 */
const RELEVANT_EVENTS = new Set([
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'customer.subscription.paused',
  'customer.subscription.resumed',
]);

export interface StripeEvent {
  id?: string;
  type?: string;
  /** Unix-Sekunden. */
  created?: number;
  livemode?: boolean;
  data?: { object?: Record<string, unknown> };
}

/** Was aus einem Event folgt, bevor das Abo selbst bei Stripe abgerufen wird. */
export interface EventRef {
  event: string;
  subscriptionId: string;
  /** Konto aus `client_reference_id`, nur bei `checkout.session.completed`. */
  userId: string | null;
  /** E-Mail aus dem Checkout, kleingeschrieben, nur bei `checkout.session.completed`. */
  email: string | null;
  eventAt: string;
}

export interface ParseOptions {
  /**
   * Events aus dem Testmodus (Sandbox) annehmen. Standardmäßig aus: Ein Testkauf kostet
   * nichts und darf im Echtbetrieb keine Sync-Berechtigung verschaffen.
   */
  allowTestMode?: boolean;
}

const nonEmpty = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;

const idOf = (value: unknown): string | null => {
  if (typeof value === 'string') return nonEmpty(value);
  if (typeof value === 'object' && value !== null) return nonEmpty((value as { id?: unknown }).id);
  return null;
};

/**
 * Event in einen Verweis auf das Abo übersetzen, oder `null`, wenn es nichts am Abo ändert.
 *
 * Den Zustand liest die Function danach frisch bei Stripe (`GET /v1/subscriptions/:id`):
 * Stripe liefert Events in keiner festen Reihenfolge, und `checkout.session.completed` trägt
 * gar keinen Abo-Zustand. Mit dem frischen Abruf ist jede Verarbeitung auf dem neuesten Stand.
 */
export function parseEvent(payload: StripeEvent, { allowTestMode = false }: ParseOptions = {}): EventRef | null {
  const event = payload.type;
  if (event === undefined || !RELEVANT_EVENTS.has(event)) return null;
  if (payload.livemode !== true && !allowTestMode) return null;
  const object = payload.data?.object;
  if (object === undefined) return null;

  const eventAt = new Date((payload.created ?? Math.floor(Date.now() / 1000)) * 1000).toISOString();

  if (event === 'checkout.session.completed') {
    // Einmalzahlungen und Sessions anderer Art haben kein Abo.
    if (object['mode'] !== 'subscription') return null;
    const subscriptionId = idOf(object['subscription']);
    if (subscriptionId === null) return null;
    const details = object['customer_details'] as { email?: unknown } | null | undefined;
    return {
      event,
      subscriptionId,
      userId: nonEmpty(object['client_reference_id']),
      email: (nonEmpty(details?.email) ?? nonEmpty(object['customer_email']))?.toLowerCase() ?? null,
      eventAt,
    };
  }

  // Nur ein Abo-Objekt trägt Abo-ID – sonst könnte eine Rechnungs- oder Kunden-ID als
  // Abo-ID in der Tabelle landen.
  if (object['object'] !== 'subscription') return null;
  const subscriptionId = idOf(object['id']);
  if (subscriptionId === null) return null;
  return { event, subscriptionId, userId: null, email: null, eventAt };
}

/** Das Abo, wie `GET /v1/subscriptions/:id?expand[]=customer` es liefert (nur was gebraucht wird). */
export interface StripeSubscription {
  id: string;
  status: string;
  customer?: string | { id?: string; email?: string | null; deleted?: boolean } | null;
  cancel_at_period_end?: boolean;
  cancel_at?: number | null;
  canceled_at?: number | null;
  ended_at?: number | null;
  /** Vor API-Version basil am Abo, seitdem an den Positionen. */
  current_period_end?: number;
  items?: { data?: { price?: { id?: string }; current_period_end?: number }[] };
}

export interface SubscriptionState {
  providerSubId: string;
  providerCustomerId: string | null;
  email: string | null;
  status: SubscriptionStatus;
  providerStatus: string;
  currentPeriodEnd: string | null;
}

const iso = (seconds: number | null | undefined): string | null =>
  typeof seconds === 'number' ? new Date(seconds * 1000).toISOString() : null;

/**
 * Stripe-Abo auf das eigene Vokabular abbilden, oder `null`, wenn es kein Sync-Abo ist.
 *
 * Wichtig für die Berechtigung (`has_active_sync`): `active`/`past_due` gelten bis
 * `current_period_end`, `canceled` bis `current_period_end`, `paused` nie.
 *
 * - Gekündigt zum Periodenende bleibt bei Stripe `active` mit `cancel_at_period_end`. Hier
 *   wird es `canceled` mit dem Enddatum: Die bezahlte Zeit bleibt, und die App zeigt
 *   „läuft bis …“ statt „verlängert sich“.
 * - Bei Stripe `canceled` ist das Abo schon beendet, auch vorzeitig (etwa nach Erstattung).
 *   Dann zählt `ended_at`, nicht das alte Periodenende – sonst liefe es nach einer
 *   Erstattung weiter.
 * - `unpaid`: alle Zahlungsversuche gescheitert. Stripe schreibt das Periodenende trotzdem
 *   fort; als `past_due` gäbe es Sync ohne Ende. Deshalb `canceled` zum aktuellen Periodenende.
 * - `incomplete`: die erste Zahlung steht noch aus. Noch keine Berechtigung.
 * - Unbekannter Status: nicht raten, `paused` berechtigt nie. Der Rohwert bleibt in
 *   `provider_status`.
 */
export function subscriptionState(
  sub: StripeSubscription,
  allowedPriceIds: ReadonlySet<string>,
  now = new Date(),
): SubscriptionState | null {
  const item = sub.items?.data?.find((i) => i.price?.id !== undefined && allowedPriceIds.has(i.price.id));
  if (item === undefined) return null;

  const periodEnd = iso(item.current_period_end ?? sub.current_period_end);
  const scheduledEnd = iso(sub.cancel_at) ?? periodEnd;
  const endedAt = iso(sub.ended_at) ?? iso(sub.canceled_at) ?? now.toISOString();
  const cancelling = sub.cancel_at_period_end === true || typeof sub.cancel_at === 'number';

  let status: SubscriptionStatus;
  let currentPeriodEnd: string | null;
  switch (sub.status) {
    case 'active':
    case 'trialing':
      status = cancelling ? 'canceled' : 'active';
      currentPeriodEnd = cancelling ? scheduledEnd : periodEnd;
      break;
    case 'past_due':
      status = 'past_due';
      currentPeriodEnd = periodEnd;
      break;
    case 'unpaid':
      status = 'canceled';
      currentPeriodEnd = periodEnd;
      break;
    case 'canceled':
    case 'incomplete_expired':
      status = 'canceled';
      currentPeriodEnd = endedAt;
      break;
    default:
      // paused, incomplete und alles Unbekannte
      status = 'paused';
      currentPeriodEnd = periodEnd;
  }

  const customer = sub.customer;
  const customerObject = typeof customer === 'object' && customer !== null ? customer : null;
  return {
    providerSubId: sub.id,
    providerCustomerId: idOf(customer),
    email: customerObject?.deleted === true ? null : (nonEmpty(customerObject?.email)?.toLowerCase() ?? null),
    status,
    providerStatus: cancelling && sub.status === 'active' ? 'active (cancel_at_period_end)' : sub.status,
    currentPeriodEnd,
  };
}

/**
 * Erlaubte Preise aus der Konfiguration, z. B. `"price_123, price_456"` (Monat und Jahr,
 * Sandbox und Live haben verschiedene IDs). Leer, wenn nichts Brauchbares darin steht.
 */
export function parsePriceIds(raw: string | undefined): ReadonlySet<string> {
  return new Set(
    (raw ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter((id) => /^price_[A-Za-z0-9]+$/.test(id)),
  );
}

/**
 * Nach einem Kauf ohne Konto schickt der Webhook selbst den Anmeldelink – sonst müsste der
 * Käufer von sich aus wissen, dass er sich jetzt noch anmelden soll. Nur nach dem Checkout:
 * jede Verlängerung würde sonst eine weitere Mail auslösen.
 */
export const wantsLoginLink = (ref: EventRef): boolean =>
  ref.event === 'checkout.session.completed' && ref.userId === null && ref.email !== null;
