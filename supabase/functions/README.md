Edge functions

Only needed for selling sync as a subscription (see [docs/billing.md](../../docs/billing.md)).
A self-hosted installation with `require_subscription = false` doesn't need them.

## stripe-webhook

Receives Stripe events (Managed Payments) and maintains `public.subscriptions`. The
entitlement itself is evaluated by `private.has_active_sync()` – the webhook only writes
state, it decides nothing.

```bash
supabase secrets set STRIPE_WEBHOOK_SECRET=whsec_...          # signing secret of the endpoint
supabase secrets set STRIPE_SECRET_KEY=rk_...                 # restricted key, read-only
supabase secrets set STRIPE_PRICE_IDS=price_...[,price_...]   # required
supabase secrets set APP_URL=https://<your-app-address>
supabase secrets set STRIPE_ALLOW_TEST_MODE=true              # only while testing in a sandbox
supabase functions deploy stripe-webhook --no-verify-jwt
```

Register the function's URL as a webhook endpoint in Stripe and subscribe to these events:
`checkout.session.completed`, `customer.subscription.created`,
`customer.subscription.updated`, `customer.subscription.deleted`,
`customer.subscription.paused`, `customer.subscription.resumed`.

For every relevant event the function fetches the subscription fresh from the Stripe API
(`GET /v1/subscriptions/:id?expand[]=customer`). Stripe delivers events in no fixed order,
and `checkout.session.completed` carries no subscription state at all; with the fresh fetch,
every write reflects the current state. That is what `STRIPE_SECRET_KEY` is for – a
restricted key with *Read* on Subscriptions and Customers is enough.

Only subscriptions with a price in `STRIPE_PRICE_IDS` count – the webhook sees every
subscription in the Stripe account. Without `STRIPE_PRICE_IDS` (or another secret), the
webhook responds with 500 so Stripe retries once it is set.

Events with `livemode: false` (sandbox) are acknowledged with 200 but not written unless
`STRIPE_ALLOW_TEST_MODE=true`.

`--no-verify-jwt` is required because Stripe doesn't send a Supabase token. Authentication
happens via the `Stripe-Signature` header (HMAC-SHA256 over timestamp and body, at most
5 minutes old) – it is the only security boundary.

**Monitoring:** a `GET` on the function URL responds with 200 if all secrets are set and the
database is reachable, otherwise with 503 (reason in the log). Set up an HTTP monitor for it
(e.g. in Uptime Kuma), interval about 5 minutes. A `GET` changes nothing and needs no
signature.

Purchases are assigned via `client_reference_id` (set by the app on the payment link) if
the buyer was signed in, otherwise via the email address from the checkout. In the second
case, the webhook sends a sign-in link to that address after `checkout.session.completed`
(only if `APP_URL` is set).

The testable logic (signature, event parsing, status mapping) lives in `_shared/stripe.ts`
and is covered by `tests/unit/stripe.test.ts`.
