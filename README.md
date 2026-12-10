# BookedOut website

The BookedOut trades & home services website plus its backend, running on one Cloudflare Worker.

- `public/`: the website (homepage, welcome form, privacy, terms, images)
- `src/index.js`: the backend. It handles:
  - Stripe payments (webhook)
  - the welcome form and photo uploads
  - email alerts 
  - the private `/admin` page
- `wrangler.toml`: settings (WhatsApp number, Stripe links, pixel ID and so on)
- `schema.sql`: the database tables, for reference only; the backend creates them by itself

**Setup:** see [SETUP.md](SETUP.md).

**Local testing (optional):**
1. Run `npm install`, then `npx wrangler dev`.
2. Put test secrets in a `.dev.vars` file, which is git-ignored.
