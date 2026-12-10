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

## 3. Make the four Stripe Payment Links

In Stripe, go to **Product catalogue → Add product** and create these four:

| Product | Price |
|---|---|
| Website | £149, one-off |
| Starter | £199, recurring monthly |
| Growth | £299, recurring monthly |
| Complete | £349, recurring monthly |

The backend works out which plan someone bought from the amount. Keep these exact prices; if you change one, change `PLANS` in `src/index.js` too.

Then, for each product, click **Create payment link** and set:

- **Collect customers' phone numbers:** on.
- **Add custom field:** type **Text**, label `Business name`.
- **After payment:** choose **Don't show confirmation page**, then redirect to the URL below. Paste it exactly, including the curly brackets:

  ```
  https://YOUR-SITE/welcome?session_id={CHECKOUT_SESSION_ID}
  ```

Also go to **Settings → Billing → Customer portal** and turn it on, so customers can cancel or update their card themselves.

## 4. Put your settings in `wrangler.toml`

1. On GitHub, open `wrangler.toml` and click the pencil icon.
2. Fill in the values between the quotes:
   - `WHATSAPP`
   - `META_PIXEL_ID`
   - `GA4_ID` (optional)
   - the four `STRIPE_` links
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

**Optional, for faster form prefill:**
1. In Stripe, go to **Developers → API keys → Create restricted key**.
2. Give it **Checkout Sessions: Read** and nothing else.
3. Add it in Cloudflare as a **Secret** named `STRIPE_SECRET_KEY`.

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
3. Update the redirect URL in all four Payment Links (step 3) and the webhook URL (step 5) to the new address.

**Optional, a stronger admin login:**
1. In Cloudflare, go to **Zero Trust → Access → Applications** and add a self-hosted app for `yourdomain/admin` that allows only your email.
2. Copy its **Application Audience (AUD) tag** into `ACCESS_AUD` in `wrangler.toml`.
3. Put your team domain in `ACCESS_TEAM_DOMAIN`, e.g. `yourteam.cloudflareaccess.com`.

## 9. Test, then go live

1. **Test in Stripe test mode:**
   1. Open your site and click **Choose Growth**.
   2. Pay with card `4242 4242 4242 4242`, any future date and any CVC.
   3. Check that you land on the welcome form, prefilled with your name.
   4. Fill it in and add a couple of photos.
   5. Check that the admin page shows the sale and the form, with the photos.
   6. If email is set up, check that two emails arrived.
2. **Switch Stripe to live:**
   1. Remake the four Payment Links in live mode.
   2. Paste the live links into `wrangler.toml`.
   3. Add a live-mode webhook (step 5).
   4. Replace the `STRIPE_WEBHOOK_SECRET` secret with the live one.

---

## Changing the website later

The website files are in `public/`. `index.html` is the homepage. The `{{WHATSAPP}}`-style markers in it are filled from `wrangler.toml` automatically, so leave them in place. Edit and commit, and Cloudflare redeploys.

## Costs

- Workers, D1 and R2 free tiers cover this comfortably to start.
- Email Routing to your own verified inbox is free.
- If you outgrow the free tier, Workers Paid is $5/month.
- Stripe takes its normal card fees.
