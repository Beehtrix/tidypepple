# Paid sync

> **Optional.** This part only concerns a hosted service that sells sync – like
> <https://app.tidypepple.com>. A self-hosted installation needs none of it:
> `update private.settings set require_subscription = false;` enables sync for all accounts
> (see [Self-hosting](self-hosting.md#5-try-it-out)). Leave `VITE_STRIPE_CHECKOUT_URL`
> empty and don't deploy the `stripe-webhook` edge function.

## Sync as a paid feature

Offline, the app is complete and free: capture, projects, board, search, export. Only syncing
between devices and the cloud backup are paid.

This works economically because the app is local-first: **a free user never touches the
server.** They cause no costs, and the free version doesn't have to be artificially limited
to pay off.

### The gate sits on the server

The client is a static PWA – any check there would be cosmetic. Enforcement happens in
`supabase/migrations/0001_schema.sql` in two places, both using the same function
`private.has_active_sync()` (in the `private` schema, not reachable via the REST API):

- **RLS policies** on `records`, separate for reading and writing.
- **`push_records()`**, which raises SQLSTATE `TP001` without entitlement.

The check in the RPC is not a duplicate: the policy alone would let a push affect zero rows.
The client would consider it successful and empty the outbox – silent data loss.

The switch `private.settings.require_subscription` (`0002_sync_settings.sql`) sits in the
same function and therefore applies everywhere at once, including attachments and API
tokens.

### After expiry: pull yes, push no

Anyone who stops paying still has access to **all** their data and can populate a new
device; only uploading is blocked. Everything stays local anyway, and the outbox fills up
instead of discarding changes – after subscribing again, everything is sent.

A cancelled subscription stays entitled until the end of the period. At Stripe, a
subscription cancelled at period end stays `active` with `cancel_at_period_end`; the webhook
stores it as `canceled` with the end date. What counts is `current_period_end`, not the
status. `past_due` stays entitled too – an expired card shouldn't cut off sync
immediately.

### Billing

Merchant of record: **Stripe Managed Payments** handles EU VAT, OSS reporting, invoices,
fraud and disputes; customers see the purchase as “Sold through Link”. Until December 2026
this was LemonSqueezy, which stops processing on 31 March 2027 (see
[Moving off LemonSqueezy](#moving-off-lemonsqueezy)). `subscriptions.provider` keeps the
switch open: another provider only needs its own webhook and checkout link. Setup: see
[Setup: Stripe Managed Payments](#setup-stripe-managed-payments) below.

**Manual unlock** for refunds, test accounts or friends:
`update public.profiles set plan = 'premium' where id = '<user-id>';` – takes effect
immediately, without touching the payment provider.

### Legal

Once money flows and you sell to consumers in the EU, you need a legal notice (Impressum),
privacy policy, terms and a cancellation policy. In Germany, the buy button must explicitly
state the obligation to pay (§ 312j BGB) – which is why the German label is
“Zahlungspflichtig bestellen”. The merchant of record takes care of VAT and invoices, **not**
of these obligations. This is not legal advice; please have it checked professionally.

## Setup: Stripe Managed Payments

Managed Payments is Stripe's **merchant of record** service for digital products: Stripe
(through Link) formally sells to your customers and handles EU VAT, OSS reporting,
invoices, fraud and disputes. Customers manage their subscription at <https://app.link.com>.
Eligibility: business based in a supported country (all EU countries are) and an eligible
product tax code (SaaS is).

### 1. Activate Managed Payments and create the product

1. Create or sign in to a Stripe account and activate Managed Payments under
   *Settings → Managed Payments*.
2. *Product catalog → Create product*: a **recurring** price for each term (monthly and/or
   yearly). Choose a **product tax code eligible for Managed Payments** (labelled
   accordingly, e.g. *Software as a service*). Each price has its own ID `price_…` – you'll
   need it shortly.
3. Under *Settings → Checkout*, add links to your terms and privacy policy.

To try things out, use a **sandbox** (top left in the Dashboard). Test purchases work with
the card number `4242 4242 4242 4242`, any CVC and any future expiry date.

### 2. Create the payment link

*Payment Links → New*: choose the price, make sure **Enable Managed Payments** is on (this
cannot be changed later on the link). Under *After payment*, choose *Don't show
confirmation page* and redirect to `https://<your-app-address>/?checkout=done`. Then in
`.env`:

```bash
VITE_STRIPE_CHECKOUT_URL=https://buy.stripe.com/<payment-link-id>
```

Buying is possible **before** signing in (“pay first, sign in later”):

- **Not signed in:** the app opens the bare payment link. The subscription is then tied to
  the email address from the checkout; the webhook sends a sign-in link to that address,
  and whoever signs in with it is entitled immediately (`has_active_sync`, matched via the
  confirmed email).
- **Signed in:** the app appends `client_reference_id=<user-id>` and
  `prefilled_email=<email>`. The subscription is then tied directly to the account,
  regardless of the address.

Matching by email is safe because sign-in works via magic link: an account with that address
proves its owner controls the mailbox. If a buyer signs in with a different address, they see
the purchase prompt with a hint to sign in with the address from the order.

The hosted payment page is used deliberately instead of an embedded checkout: the embed loads
third-party script and opens an iframe, which would require loosening the Content Security
Policy. This way it stays untouched.

After the redirect to `/?checkout=done`, the PWA re-checks the subscription status up to
three times, 5 seconds apart (`src/billing/checkoutReturn.ts`), because the webhook may
arrive a bit later. The same happens when you return to the tab manually shortly after
clicking “Buy”.

**Android app for direct download** (hosted version only, separate non-public repository,
platform `android`): it buys through the same payment link. The wrapper opens it in a Custom
Tab, and the redirect to `/?checkout=done` brings the app back to the front via App Link.
Subscription management (Link) is linked there as well. Only a future app from Google Play
(platform `twa`) sells via Play.

### 3. Set up the webhook

Create a **restricted API key** under *Developers → API keys → Create restricted key* with
*Read* on **Subscriptions** and **Customers**, nothing else. The function uses it to fetch
the current state of a subscription for every event.

Then create the endpoint under *Developers → Webhooks → Add endpoint*:

- **URL**: `https://<project>.supabase.co/functions/v1/stripe-webhook`
- **Events**: `checkout.session.completed`, `customer.subscription.created`,
  `customer.subscription.updated`, `customer.subscription.deleted`,
  `customer.subscription.paused`, `customer.subscription.resumed`

After saving, reveal the endpoint's **signing secret** (`whsec_…`). Then deploy the edge
function (the Supabase CLI doesn't need to be installed; `npx` fetches it on demand, run
`npx supabase login` once beforehand):

```bash
npx supabase link --project-ref <project-ref>
npx supabase secrets set STRIPE_WEBHOOK_SECRET=whsec_...
npx supabase secrets set STRIPE_SECRET_KEY=rk_...
npx supabase secrets set STRIPE_PRICE_IDS=price_...[,price_...]
npx supabase secrets set APP_URL=https://<your-app-address>
npx supabase secrets set STRIPE_ALLOW_TEST_MODE=true   # only while testing in a sandbox
npx supabase functions deploy stripe-webhook --no-verify-jwt
```

`STRIPE_PRICE_IDS` are the IDs of the sync subscription's prices, comma-separated – sandbox
and live have different IDs. A webhook receives the subscriptions of the *entire* Stripe
account; without this list, any other subscription, such as one for a second product, would
unlock sync. If the value is missing, the webhook rejects every event with 500 (Stripe
retries for up to three days); subscriptions with other prices are acknowledged with 200
and logged as “Ignoriert (kein Sync-Abo)”.

Without `STRIPE_ALLOW_TEST_MODE=true`, the webhook only acknowledges sandbox events
(`livemode: false`) and writes nothing – a free test purchase shouldn't grant entitlement in
production.

`APP_URL` is the target of the sign-in link the webhook sends after a purchase without an
account. It must be allowed as a redirect URL in Supabase under *Authentication → URL
Configuration*. If it is missing, no email goes out – but the buyer can still sign in with
the order email themselves. For real customers, configure your own SMTP server in Supabase;
the built-in sending is heavily throttled.

`--no-verify-jwt` is required because Stripe doesn't send a Supabase token. Authentication
happens via the `Stripe-Signature` header – it is the **only** security boundary of this
function.

### 4. Verify the flow

First check whether the function runs and is configured (no signature, changes nothing):

```bash
curl -i https://<project>.supabase.co/functions/v1/stripe-webhook   # 200 OK
```

503 means: a secret is missing or the database is unreachable; the reason is in the log.

Then make a test purchase, and afterwards:

```sql
select user_id, email, provider, status, provider_status, current_period_end from public.subscriptions;
select private.has_active_sync('<user-id>');
```

Buy once without signing in (row with `user_id = null` and the order email; the sign-in link
arrives by email) and once signed in (row with `user_id`).

Tap *Refresh status* in the app – the indicator must switch from “Read only” to “In sync”,
and pending changes are sent. Cancel the test subscription in the Dashboard “at period end”:
the row must show `status = canceled`, `provider_status = active (cancel_at_period_end)` and
the end date.

If nothing arrives: `npx supabase functions logs stripe-webhook`, and in Stripe under the
endpoint's *Event deliveries*. The most common causes are a mismatched signing secret
(response 401 – note that sandbox and live endpoints have different secrets), a sandbox
purchase without `STRIPE_ALLOW_TEST_MODE=true` (response 200 “Ignoriert”, no row), a missing
price in `STRIPE_PRICE_IDS` (200 “Ignoriert (kein Sync-Abo)”), a wrong or under-privileged
`STRIPE_SECRET_KEY` (500 “Stripe nicht erreichbar”, Stripe status in the log) and a missing
`APP_URL` (subscription is written, but no sign-in email is sent).

### 5. Before going live

Sandbox and live mode are separate worlds: products, prices, payment links, API keys and
webhook endpoints don't carry over.

1. **Complete account activation** in live mode: business and payout details.
2. **Create product, price and payment link in live mode** as in steps 1–2 and append the
   live price ID to `STRIPE_PRICE_IDS`.
3. **Swap the checkout URL**: set `VITE_STRIPE_CHECKOUT_URL` to the live payment link, then
   `npm run build` and deploy – the value is baked into the bundle.
4. **Create a live restricted key and a live webhook endpoint** as in step 3 and set
   `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` to the live values. A function holds one
   secret pair, so after this, sandbox events fail with 401 – that's intended.
5. **Disable test mode and remove test subscriptions.**

   ```bash
   npx supabase secrets unset STRIPE_ALLOW_TEST_MODE
   ```

   ```sql
   select provider_sub_id, user_id, email, status, current_period_end from public.subscriptions;
   delete from public.subscriptions where provider_sub_id in ('<test-sub-id>', ...);
   ```

6. **Configure your own SMTP server** in Supabase (*Authentication → Emails*) if you haven't
   already.
7. **Run a real purchase** as in step 4 and refund it afterwards in the Dashboard. After a
   refund, cancel the subscription immediately: the webhook then ends entitlement at
   `ended_at`.

## Moving off LemonSqueezy

LemonSqueezy stopped taking new stores on 16 November 2026 and stops processing
transactions, including renewals, on **31 March 2027**. Existing subscriptions keep their
row in `public.subscriptions` (`provider = 'lemonsqueezy'`) and stay entitled until their
`current_period_end`, even without the old webhook.

With only a handful of subscribers, moving subscriptions is not worth the Migration Hub:

1. Set up Stripe as above (sandbox first, then live) and deploy the new build.
2. Ask LemonSqueezy subscribers to cancel at `app.lemonsqueezy.com/my-orders` and subscribe
   again in the app. While the old `lemonsqueezy-webhook` function is still deployed, the
   cancellation arrives and the row keeps running until the end of the paid period. Or
   unlock them by hand (`profiles.plan = 'premium'`) until they have resubscribed.
3. Once no LemonSqueezy subscription is active, delete the webhook in LemonSqueezy and the
   old function: `npx supabase functions delete lemonsqueezy-webhook`, then
   `npx supabase secrets unset LEMONSQUEEZY_SIGNING_SECRET LEMONSQUEEZY_VARIANT_IDS LEMONSQUEEZY_ALLOW_TEST_MODE`.
4. Export orders and subscriptions from LemonSqueezy before 31 March 2027 for your records.

With many subscribers, use the Migration Hub at `app.lemonsqueezy.com/migration` instead:
it copies products and moves card subscriptions to Managed Payments with 14 days' notice.
The migrated Stripe subscriptions carry no `client_reference_id`, so the webhook assigns
them via the customer's email – the same path as “pay first, sign in later”.
