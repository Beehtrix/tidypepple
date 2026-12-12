import { describe, expect, it } from 'vitest';
import {
  parseEvent,
  parsePriceIds,
  subscriptionState,
  verifySignature,
  wantsLoginLink,
  SIGNATURE_TOLERANCE_S,
  type StripeSubscription,
} from '../../supabase/functions/_shared/stripe';

/**
 * Die Webhook-Logik ist ohne Stripe prüfbar: Body und Secret sind bekannt, der erwartete
 * HMAC ist berechenbar.
 */

const SECRET = 'whsec_test_geheimnis';
const NOW = 1_800_000_000;

const hmac = async (message: string, secret = SECRET): Promise<string> => {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, '0')).join('');
};

const header = async (body: string, t = NOW, secret = SECRET): Promise<string> =>
  `t=${t},v1=${await hmac(`${t}.${body}`, secret)}`;

describe('verifySignature', () => {
  const body = JSON.stringify({ type: 'customer.subscription.updated' });

  it('akzeptiert eine gültige Signatur', async () => {
    expect(await verifySignature(body, await header(body), SECRET, NOW)).toBe(true);
  });

  it('lehnt einen manipulierten Body und ein falsches Secret ab', async () => {
    expect(await verifySignature(body + ' ', await header(body), SECRET, NOW)).toBe(false);
    expect(await verifySignature(body, await header(body, NOW, 'whsec_falsch'), SECRET, NOW)).toBe(false);
  });

  it('lehnt alte und zu weit in der Zukunft liegende Zeitstempel ab', async () => {
    // Sonst ließe sich ein mitgeschnittener Request später wieder einspielen.
    const old = NOW - SIGNATURE_TOLERANCE_S - 1;
    expect(await verifySignature(body, await header(body, old), SECRET, NOW)).toBe(false);
    const future = NOW + SIGNATURE_TOLERANCE_S + 1;
    expect(await verifySignature(body, await header(body, future), SECRET, NOW)).toBe(false);
    expect(await verifySignature(body, await header(body, NOW - 60), SECRET, NOW)).toBe(true);
  });

  it('akzeptiert eine von mehreren v1-Signaturen (Secret-Rotation)', async () => {
    const valid = await hmac(`${NOW}.${body}`);
    const h = `t=${NOW},v1=${'0'.repeat(64)},v1=${valid},v0=abc`;
    expect(await verifySignature(body, h, SECRET, NOW)).toBe(true);
  });

  it('lehnt fehlende, leere und unsinnige Header ab', async () => {
    expect(await verifySignature(body, null, SECRET, NOW)).toBe(false);
    expect(await verifySignature(body, '', SECRET, NOW)).toBe(false);
    expect(await verifySignature(body, 'kaputt', SECRET, NOW)).toBe(false);
    expect(await verifySignature(body, `t=${NOW}`, SECRET, NOW)).toBe(false);
    expect(await verifySignature(body, `v1=${await hmac(`${NOW}.${body}`)}`, SECRET, NOW)).toBe(false);
    // Ohne Secret gilt nichts als gültig.
    expect(await verifySignature(body, await header(body), '', NOW)).toBe(false);
  });
});

describe('parseEvent', () => {
  const session = (over: Record<string, unknown> = {}, event: Record<string, unknown> = {}) => ({
    id: 'evt_1',
    type: 'checkout.session.completed',
    created: NOW,
    livemode: true,
    data: {
      object: {
        object: 'checkout.session',
        mode: 'subscription',
        subscription: 'sub_123',
        client_reference_id: 'user-1',
        customer_details: { email: 'Kunde@Example.org' },
        ...over,
      },
    },
    ...event,
  });
  const subEvent = (type = 'customer.subscription.updated', over: Record<string, unknown> = {}) => ({
    id: 'evt_2',
    type,
    created: NOW,
    livemode: true,
    data: { object: { object: 'subscription', id: 'sub_123', status: 'active', ...over } },
  });

  it('liest Konto und E-Mail aus dem abgeschlossenen Checkout', () => {
    expect(parseEvent(session())).toEqual({
      event: 'checkout.session.completed',
      subscriptionId: 'sub_123',
      userId: 'user-1',
      email: 'kunde@example.org',
      eventAt: new Date(NOW * 1000).toISOString(),
    });
  });

  it('ordnet einen Kauf ohne Konto über die E-Mail zu', () => {
    expect(parseEvent(session({ client_reference_id: null }))).toMatchObject({ userId: null, email: 'kunde@example.org' });
    expect(parseEvent(session({ client_reference_id: '  ' }))).toMatchObject({ userId: null });
  });

  it('ignoriert Checkouts ohne Abo', () => {
    expect(parseEvent(session({ mode: 'payment', subscription: null }))).toBeNull();
    expect(parseEvent(session({ subscription: null }))).toBeNull();
  });

  it('nimmt Abo-Events nur mit einem Abo-Objekt', () => {
    expect(parseEvent(subEvent())).toMatchObject({ subscriptionId: 'sub_123', userId: null, email: null });
    expect(parseEvent(subEvent('customer.subscription.deleted'))).not.toBeNull();
    // Eine Rechnung unter einem Abo-Event-Namen darf keine Rechnungs-ID als Abo-ID schreiben.
    expect(parseEvent(subEvent('customer.subscription.updated', { object: 'invoice', id: 'in_1' }))).toBeNull();
  });

  it('ignoriert Events, die das Abo nicht betreffen', () => {
    expect(parseEvent(subEvent('invoice.paid'))).toBeNull();
    expect(parseEvent(subEvent('customer.created'))).toBeNull();
    expect(parseEvent({})).toBeNull();
  });

  it('ignoriert Testmodus-Events, solange sie nicht ausdrücklich erlaubt sind', () => {
    expect(parseEvent(session({}, { livemode: false }))).toBeNull();
    expect(parseEvent(session({}, { livemode: undefined }))).toBeNull();
    expect(parseEvent(session({}, { livemode: false }), { allowTestMode: true })).not.toBeNull();
  });
});

describe('subscriptionState', () => {
  const PRICES = new Set(['price_sync']);
  const now = new Date('2026-12-12T12:00:00Z');
  const END = Date.parse('2027-01-12T12:00:00Z') / 1000;
  const sub = (over: Partial<StripeSubscription> = {}): StripeSubscription => ({
    id: 'sub_123',
    status: 'active',
    customer: { id: 'cus_1', email: 'Kunde@Example.org' },
    cancel_at_period_end: false,
    cancel_at: null,
    items: { data: [{ price: { id: 'price_sync' }, current_period_end: END }] },
    ...over,
  });
  const state = (over: Partial<StripeSubscription> = {}) => subscriptionState(sub(over), PRICES, now);

  it('bildet ein laufendes Abo vollständig ab', () => {
    expect(state()).toEqual({
      providerSubId: 'sub_123',
      providerCustomerId: 'cus_1',
      email: 'kunde@example.org',
      status: 'active',
      providerStatus: 'active',
      currentPeriodEnd: '2027-01-12T12:00:00.000Z',
    });
    expect(state({ status: 'trialing' })?.status).toBe('active');
    expect(state({ status: 'past_due' })?.status).toBe('past_due');
  });

  it('macht aus einer Kündigung zum Periodenende „gekündigt, läuft bis …“', () => {
    expect(state({ cancel_at_period_end: true })).toMatchObject({
      status: 'canceled',
      providerStatus: 'active (cancel_at_period_end)',
      currentPeriodEnd: '2027-01-12T12:00:00.000Z',
    });
    const at = Date.parse('2026-12-31T00:00:00Z') / 1000;
    expect(state({ cancel_at: at })).toMatchObject({ status: 'canceled', currentPeriodEnd: '2026-12-31T00:00:00.000Z' });
  });

  it('beendet ein von Stripe beendetes Abo zum Ende, nicht zum alten Periodenende', () => {
    // Etwa nach einer Erstattung mit sofortiger Kündigung: sonst liefe Sync bis Januar weiter.
    const ended = Date.parse('2026-12-10T00:00:00Z') / 1000;
    expect(state({ status: 'canceled', ended_at: ended })).toMatchObject({
      status: 'canceled',
      currentPeriodEnd: '2026-12-10T00:00:00.000Z',
    });
    expect(state({ status: 'incomplete_expired' })).toMatchObject({ currentPeriodEnd: now.toISOString() });
  });

  it('gibt ohne Zahlung keine dauerhafte Berechtigung', () => {
    // unpaid: Stripe schreibt das Periodenende fort; als past_due gäbe es Sync ohne Ende.
    expect(state({ status: 'unpaid' })).toMatchObject({ status: 'canceled', currentPeriodEnd: '2027-01-12T12:00:00.000Z' });
    expect(state({ status: 'incomplete' })?.status).toBe('paused');
    expect(state({ status: 'paused' })?.status).toBe('paused');
    expect(state({ status: 'irgendwas_neues' })).toMatchObject({ status: 'paused', providerStatus: 'irgendwas_neues' });
  });

  it('liest das Periodenende auch aus älteren API-Versionen am Abo selbst', () => {
    expect(state({ items: { data: [{ price: { id: 'price_sync' } }] }, current_period_end: END })?.currentPeriodEnd).toBe(
      '2027-01-12T12:00:00.000Z',
    );
  });

  it('ignoriert Abos mit fremden Preisen', () => {
    expect(state({ items: { data: [{ price: { id: 'price_andere_app' }, current_period_end: END }] } })).toBeNull();
    expect(state({ items: { data: [] } })).toBeNull();
    expect(subscriptionState(sub(), new Set(), now)).toBeNull();
  });

  it('kommt mit nicht aufgelöstem oder gelöschtem Kunden zurecht', () => {
    expect(state({ customer: 'cus_9' })).toMatchObject({ providerCustomerId: 'cus_9', email: null });
    expect(state({ customer: { id: 'cus_9', deleted: true } })).toMatchObject({ providerCustomerId: 'cus_9', email: null });
    expect(state({ customer: null })).toMatchObject({ providerCustomerId: null, email: null });
  });
});

describe('parsePriceIds', () => {
  it('liest eine Komma-Liste und verwirft Unbrauchbares', () => {
    expect([...parsePriceIds(' price_1Abc, price_2 ,,prod_x, 123')]).toEqual(['price_1Abc', 'price_2']);
    expect(parsePriceIds(undefined).size).toBe(0);
    expect(parsePriceIds('').size).toBe(0);
  });
});

describe('wantsLoginLink', () => {
  const ref = (event: string, userId: string | null, email: string | null = 'kunde@example.org') => ({
    event,
    subscriptionId: 'sub_1',
    userId,
    email,
    eventAt: '2026-12-12T10:00:00Z',
  });

  it('schickt nach einem Kauf ohne Konto einen Anmeldelink', () => {
    expect(wantsLoginLink(ref('checkout.session.completed', null))).toBe(true);
  });

  it('schickt nichts mit Konto, ohne E-Mail oder bei Abo-Änderungen', () => {
    expect(wantsLoginLink(ref('checkout.session.completed', 'user-1'))).toBe(false);
    expect(wantsLoginLink(ref('checkout.session.completed', null, null))).toBe(false);
    expect(wantsLoginLink(ref('customer.subscription.updated', null))).toBe(false);
  });
});
