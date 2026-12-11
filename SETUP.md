# Getting BookedOut live with payments and the backend

About an hour, start to finish. Do it all in **Stripe test mode** first, test it, then switch to live (step 9).

**What you end up with**
- Someone pays on Stripe, then lands on your welcome form.
- Their details and photos are saved.
- You get an email for every sale, every welcome form, every failed payment and every cancellation.
- Everything is listed on your private admin page.

**Never paste a secret key into a chat, an email or any file in this repo.** Secrets only go in Cloudflare's **Secret** boxes (steps 5 and 6).

---

## 1. Put the code on GitHub

1. On github.com, click **New repository**.
2. Name it `bookedout-site`, set it to **Private**, and leave every box unticked (no README).
3. Then do one of these:
   - Tell Claude the repository name, and Claude pushes the code for you.
   - Or, on the empty repository page, click **uploading an existing file**, drag in everything from this folder **except** `node_modules`, and click **Commit changes**.

## 2. Connect it to Cloudflare

1. In Cloudflare, go to **Workers & Pages → Create → Import a repository**.
2. Connect GitHub and pick `bookedout-site`.
3. Set the project name to **bookedout-site**. It must match `name` in `wrangler.toml`.
4. Leave **Build command** empty and **Deploy command** as `npx wrangler deploy`.
5. Click **Deploy**.

The first deploy creates the database (`bookedout-db`) and the photo storage (`bookedout-files`) for you. When it finishes, you get a link like `bookedout-site.<you>.workers.dev`. That's your site.

If the deploy says R2 isn't enabled, go to **R2** in the sidebar, click **Enable**, then retry the deploy. You'll need a card on file, but the first 10GB are free.

**Using the old Pages project you uploaded?** Move your web address over to this Worker (step 8), then delete the Pages project.

## 3. Let the site take payments (cart page)

The plan buttons open your cart page (`/checkout`). There, people pick a plan and add-ons (own web address £10/month, 8 social media posts £40/month, business card & leaflet design £50 one-off), then pay on Stripe's secure page. You don't need to make products or Payment Links in Stripe: the prices live in `CART_PLANS` and `CART_ADDONS` in `src/index.js`.

1. In Stripe, go to **Developers → API keys → Create restricted key**. Name it `BookedOut website`.
2. Set **Checkout Sessions** to **Write**. Leave everything else as None. (If a test payment later shows an error about permissions, also set **Products** and **Prices** to Write.)
3. Copy the key (it starts `rk_test_` in test mode).
4. In Cloudflare, open the Worker → **Settings → Variables and Secrets → Add**, set **Type: Secret**, name `STRIPE_SECRET_KEY`, paste it, and click **Deploy**.
5. In Stripe, go to **Settings → Billing → Customer portal** and turn it on, so customers can cancel or update their card themselves.

After paying, people land on the welcome form automatically, prefilled with their details. The admin page shows exactly what they bought (e.g. "Starter + Your own web address + Logo design") and their monthly amount.

Until the key is added, the cart page shows a message asking people to WhatsApp you (or sends them to an old Payment Link if you've put one in `wrangler.toml`).

## 4. Put your settings in `wrangler.toml`

1. On GitHub, open `wrangler.toml` and click the pencil icon.
2. Fill in the values between the quotes:
   - `WHATSAPP`
   - `META_PIXEL_ID`
   - `GA4_ID` (optional)
   - `COMPANY_LINE`
   - `GO_LIVE_ANSWER`
3. Click **Commit changes**.

Cloudflare redeploys by itself in about a minute.

Anything you leave empty is safe:
- Empty plan links scroll people to the pricing section.
- An empty company line shows as a highlighted reminder.

## 5. Connect the Stripe webhook

This is how Stripe tells the site about sales.

1. In Stripe, go to **Developers → Webhooks → Add endpoint**.
2. Set **Endpoint URL** to `https://YOUR-SITE/api/stripe-webhook`.
3. Select these events:
   - `checkout.session.completed`
   - `invoice.paid`
   - `invoice.payment_failed`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
4. Save, then click **Reveal** under **Signing secret** and copy it. It starts `whsec_`.
5. In Cloudflare, open the Worker and go to **Settings → Variables and Secrets → Add**.
6. Set **Type: Secret**, name `STRIPE_WEBHOOK_SECRET`, paste the value, and click **Deploy**.


## 6. Switch on your admin page

1. In the same Cloudflare screen, add a **Secret** named `ADMIN_PASSWORD`. Use at least 12 characters and make it long and random.
2. Go to `https://YOUR-SITE/admin` and sign in with username `admin` and that password.

The admin page shows:
- every customer, their plan and status (active, payment failed, cancelling, cancelled)
- their welcome form answers
- their photos (click a photo to open it full size)

## 7. Email alerts (needs your own domain on Cloudflare)

1. In Cloudflare, open your domain and go to **Email → Email Routing**.
2. Turn it on and add your inbox as a destination address, then click the link in the verification email.
3. In `wrangler.toml`:
   - Set `EMAIL_FROM` to any address on your domain, e.g. `alerts@yourdomain.co.uk`.
   - Set `EMAIL_TO` to your verified inbox.
   - Remove the `#` from the two `[[send_email]]` lines at the bottom.
4. Commit.

Until this is done, nothing breaks: you just check the admin page instead of getting emails.

## 8. Your web address

1. Open the Worker and go to **Settings → Domains & Routes → Add → Custom domain**.
2. Enter e.g. `bookedout.co.uk` (the domain must be on your Cloudflare account).
3. Update the webhook URL (step 5) to the new address.

**Optional, a stronger admin login:**
1. In Cloudflare, go to **Zero Trust → Access → Applications** and add a self-hosted app for `yourdomain/admin` that allows only your email.
2. Copy its **Application Audience (AUD) tag** into `ACCESS_AUD` in `wrangler.toml`.
3. Put your team domain in `ACCESS_TEAM_DOMAIN`, e.g. `yourteam.cloudflareaccess.com`.

## 9. Test, then go live

1. **Test in Stripe test mode:**
   1. Open your site, click **Choose Starter**, tick an add-on and click **Continue to payment**.
   2. Pay with card `4242 4242 4242 4242`, any future date and any CVC.
   3. Check that you land on the welcome form, prefilled with your name.
   4. Fill it in and add a couple of photos.
   5. Check that the admin page shows the sale and the form, with the photos.
   6. If email is set up, check that two emails arrived.
2. **Switch Stripe to live:**
   1. Make a live-mode restricted key (step 3) and replace the `STRIPE_SECRET_KEY` secret with it.
   2. Add a live-mode webhook (step 5).
   3. Replace the `STRIPE_WEBHOOK_SECRET` secret with the live one.

---

## Changing the website later

The website files are in `public/`. `index.html` is the homepage. The `{{WHATSAPP}}`-style markers in it are filled from `wrangler.toml` automatically, so leave them in place. Edit and commit, and Cloudflare redeploys.

## Costs

- Workers, D1 and R2 free tiers cover this comfortably to start.
- Email Routing to your own verified inbox is free.
- If you outgrow the free tier, Workers Paid is $5/month.
- Stripe takes its normal card fees.

## Adding a client website (e.g. cozyandcool.bookedoutuk.com)

1. Put the client's site files in a new folder `public/_sites/<name>/` (the folder name becomes the address: lowercase letters, numbers and dashes). `index.html` must be in that folder.
2. Add `public/_sites/<name>/_site.json`:
   `{"name": "Business Ltd", "email": "enquiries@example.co.uk", "meta_pixel": ""}`
   - `email`: where their quote forms are emailed (must be verified in Email Routing, step 7).
   - `meta_pixel`: their Meta pixel ID (numbers only) once you've made one. Leave empty until then. When it's filled in, the site shows a cookie message and, if the visitor accepts, sends PageView, Contact (call/WhatsApp/email tap) and Lead (quote form) events.
   This repo is public, so never put passwords in this file.
3. Upload to GitHub. Cloudflare redeploys in about a minute.
4. In Cloudflare: Workers & Pages → your Worker → Settings → Domains & Routes → Add → Custom domain → `<name>.bookedoutuk.com`.
5. Client results page at `<name>.bookedoutuk.com/dashboard`: in your Worker → Settings → Variables and Secrets, add a secret called `CLIENT_PASSWORDS` with one entry per client, e.g.
   `{"cozyandcool":"a-long-random-password"}`
   For the next client, edit the secret and add another entry: `{"cozyandcool":"...","nextclient":"..."}`. Each password must be at least 10 characters. Any username works.

### Running their ads
- Put these URL parameters on every Meta ad (Ad → Destination → URL parameters): `utm_source=meta&utm_medium=paid`
- Google ads are recognised automatically (auto-tagging adds gclid).
- Taps and quote forms from those visits are counted as "From your ads" in /admin and on the client's results page.

What happens automatically:
- Any form on the site is saved and shows up in /admin and on their results page, and is emailed to you and the client. The visitor then sees the form's own "thanks" page.
- Every tap on a call, WhatsApp or email link is counted, with where the visitor came from (Meta ads, Google ads, social, Google search, direct).
- Files starting with `_` (like `_site.json`) are never shown to visitors.
