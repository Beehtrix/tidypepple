-- LemonSqueezy stellt den Betrieb am 31.03.2027 ein; neue Abos kommen über Stripe Managed
-- Payments (supabase/functions/stripe-webhook). Der Webhook setzt `provider` immer selbst,
-- der Standardwert soll trotzdem nicht auf einen Anbieter zeigen, den es nicht mehr gibt.
-- Bestehende Zeilen mit 'lemonsqueezy' bleiben, wie sie sind: sie laufen über
-- `current_period_end` von allein aus.
alter table public.subscriptions alter column provider set default 'stripe';

comment on function public.apply_subscription_event(text, uuid, text, text, text, text, text, timestamptz, timestamptz) is
  'Schreibt ein Abo-Event des Zahlungsanbieters, ausser es ist aelter als der gespeicherte Stand. Liefert, ob geschrieben wurde.';
