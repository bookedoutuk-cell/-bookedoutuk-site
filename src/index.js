// BookedOut website + backend (Cloudflare Worker with static assets)
//
//   /                      homepage, with settings from wrangler.toml [vars] filled in
//   /welcome               onboarding form (after Stripe payment)
//   /api/config            public settings the welcome page needs
//   /api/session           looks up a Stripe checkout so the welcome form is prefilled
//   /api/onboarding        saves the welcome form (D1) and photos (R2), emails you
//   /api/stripe-webhook    records payments, failed payments, cancellations, emails you
//   /admin                 your private list of customers (behind Cloudflare Access)
//   /admin/file/<key>      a customer photo from R2 (behind Cloudflare Access)
//   everything else        static files in /public

import { EmailMessage } from 'cloudflare:email';

const PLANS = { 14900: 'Website', 19900: 'Starter', 29900: 'Growth', 34900: 'Complete' };
const MAX_PHOTOS = 15;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const TEXT_FIELDS = ['business_name', 'trade', 'contact_name', 'phone', 'whatsapp', 'email', 'areas', 'hours',
  'services', 'about', 'offer', 'accreditations', 'reviews_link', 'current_site', 'subdomain'];
const REQUIRED = ['business_name', 'trade', 'contact_name', 'phone', 'email'];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path === '/') return homepage(request, env);
      if (path === '/api/config') return json({ whatsapp: digits(env.WHATSAPP) });
      if (path === '/api/session') return session(url, env);
      if (path === '/api/onboarding') return onboarding(request, env, ctx);
      if (path === '/api/stripe-webhook') return stripeWebhook(request, env, ctx);
      if (path === '/admin' || path.startsWith('/admin/')) return admin(request, env, url);
      if (path.startsWith('/api/')) return json({ error: 'Not found' }, 404);
      return env.ASSETS.fetch(request);
    } catch (err) {
      console.error(err && err.stack || err);
      return json({ error: 'Something went wrong. Please try again, or message us on WhatsApp.' }, 500);
    }
  },
};

// ---------------------------------------------------------------- homepage

async function homepage(request, env) {
  const res = await env.ASSETS.fetch(new Request(new URL('/', request.url), request));
  if (!res.ok || !(res.headers.get('content-type') || '').includes('text/html')) return res;
  let html = await res.text();
  const vals = {
    WHATSAPP: digits(env.WHATSAPP),
    META_PIXEL_ID: digits(env.META_PIXEL_ID),
    GA4_ID: (env.GA4_ID || '').replace(/[^A-Z0-9-]/gi, ''),
    STRIPE_WEBSITE: stripeLink(env.STRIPE_WEBSITE),
    STRIPE_STARTER: stripeLink(env.STRIPE_STARTER),
    STRIPE_GROWTH: stripeLink(env.STRIPE_GROWTH),
    STRIPE_COMPLETE: stripeLink(env.STRIPE_COMPLETE),
    COMPANY_LINE: env.COMPANY_LINE ? esc(env.COMPANY_LINE) : '<mark>[Company name, number and registered address]</mark>',
    GO_LIVE_ANSWER: env.GO_LIVE_ANSWER ? esc(env.GO_LIVE_ANSWER) : '<mark>Usually within a week of you sending your photos. [Confirm the timescale]</mark>',
  };
  html = html.replace(/\{\{([A-Z0-9_]+)\}\}/g, (m, k) => (k in vals ? vals[k] : m));
  const headers = new Headers(res.headers);
  headers.delete('content-length');
  headers.delete('etag');
  headers.set('cache-control', 'public, max-age=300');
  return new Response(html, { status: 200, headers });
}

function stripeLink(v) {
  return /^https:\/\/(buy\.stripe\.com|checkout\.stripe\.com)\//.test(v || '') ? esc(v) : '#pricing';
}

// ---------------------------------------------------------------- Stripe checkout lookup

async function session(url, env) {
  const id = url.searchParams.get('session_id') || '';
  if (!/^cs_(test|live)_[A-Za-z0-9]{10,}$/.test(id)) return json({ error: 'Bad session' }, 400);
  await ensureSchema(env);
  // the webhook usually lands first, so try our own record before asking Stripe
  const row = await env.DB.prepare('SELECT name, email, phone, business_name, plan, created_at FROM customers WHERE checkout_session = ?').bind(id).first();
  if (row) {
    if (Date.now() - Date.parse(row.created_at + 'Z') > 3 * 864e5) return json({ error: 'Expired' }, 410);
    return json({ name: row.name, email: row.email, phone: row.phone, business_name: row.business_name, plan: row.plan });
  }
  if (!env.STRIPE_SECRET_KEY) return json({ error: 'Not found' }, 404);
  const r = await fetch('https://api.stripe.com/v1/checkout/sessions/' + id, {
    headers: { Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY },
  });
  if (!r.ok) return json({ error: 'Not found' }, 404);
  const s = await r.json();
  if (s.status !== 'complete' || Date.now() / 1000 - s.created > 3 * 86400) return json({ error: 'Not found' }, 404);
  const c = fromCheckout(s);
  return json({ name: c.name, email: c.email, phone: c.phone, business_name: c.business_name, plan: c.plan });
}

function fromCheckout(s) {
  const d = s.customer_details || {};
  const field = (want) => {
    const f = (s.custom_fields || []).find((x) => want.test(x.key + ' ' + ((x.label && x.label.custom) || '')));
    return f ? ((f.text && f.text.value) || (f.numeric && f.numeric.value) || (f.dropdown && f.dropdown.value) || '') : '';
  };
  return {
    name: d.name || '',
    email: d.email || '',
    phone: d.phone || field(/phone|mobile/i),
    business_name: field(/business|company/i),
    plan: PLANS[s.amount_total] || (s.amount_total != null ? '£' + (s.amount_total / 100).toFixed(2) : ''),
  };
}

// ---------------------------------------------------------------- onboarding form

async function onboarding(request, env, ctx) {
  if (request.method !== 'POST') return json({ error: 'Use POST' }, 405);
  const len = Number(request.headers.get('content-length') || 0);
  if (len > (MAX_PHOTOS + 2) * MAX_PHOTO_BYTES) return json({ error: 'Too much in one go. Send fewer photos and the rest on WhatsApp.' }, 413);
  let form;
  try { form = await request.formData(); } catch { return json({ error: 'Could not read the form. Please try again.' }, 400); }
  if ((form.get('website_url') || '').toString().trim()) return json({ ok: true }); // bot honeypot

  const data = {};
  for (const k of TEXT_FIELDS) data[k] = clean(form.get(k), k === 'services' || k === 'about' ? 3000 : 400);
  const missing = REQUIRED.filter((k) => !data[k]);
  if (missing.length) return json({ error: 'Please fill in: ' + missing.join(', ').replace(/_/g, ' ') }, 400);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) return json({ error: 'That email address doesn’t look right.' }, 400);
  const sid = clean(form.get('session_id'), 200);
  const sessionId = /^cs_(test|live)_[A-Za-z0-9]+$/.test(sid) ? sid : null;

  await ensureSchema(env);
  const id = crypto.randomUUID();
  const files = [];
  const uploads = [...form.getAll('photos').map((f) => ['photo', f]), ...form.getAll('logo').map((f) => ['logo', f])];
  for (const [kind, f] of uploads) {
    if (!f || typeof f === 'string' || !f.size) continue;
    if (kind === 'photo' && files.filter((x) => x.kind === 'photo').length >= MAX_PHOTOS) break;
    if (f.size > MAX_PHOTO_BYTES || !/^image\//.test(f.type)) continue;
    const ext = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif', 'image/gif': 'gif' })[f.type] || 'img';
    const key = `onboarding/${id}/${kind}-${files.length + 1}.${ext}`;
    await env.FILES.put(key, f.stream(), { httpMetadata: { contentType: f.type }, customMetadata: { original: (f.name || '').slice(0, 200) } });
    files.push({ kind, key, name: (f.name || '').slice(0, 200), size: f.size });
  }

  const customer = sessionId ? await env.DB.prepare('SELECT id, plan FROM customers WHERE checkout_session = ?').bind(sessionId).first() : null;
  await env.DB.prepare('INSERT INTO onboarding (id, checkout_session, customer_id, business_name, email, data, files) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, sessionId, customer ? customer.id : null, data.business_name, data.email, JSON.stringify(data), JSON.stringify(files)).run();

  const origin = new URL(request.url).origin;
  ctx.waitUntil(notify(env, `New onboarding: ${data.business_name}${customer ? ' (' + customer.plan + ')' : ''}`, [
    `${data.contact_name} from ${data.business_name} (${data.trade}) sent their details.`,
    `Phone: ${data.phone}   Email: ${data.email}`,
    `Photos: ${files.filter((x) => x.kind === 'photo').length}${files.some((x) => x.kind === 'logo') ? ' + logo' : ''}`,
    customer ? `Plan: ${customer.plan}` : (sessionId ? 'Payment not matched yet (the Stripe webhook may still be on its way).' : 'No payment linked to this form.'),
    '', `See everything: ${origin}/admin#${id}`,
  ].join('\n')));
  return json({ ok: true, id });
}

// ---------------------------------------------------------------- Stripe webhook

async function stripeWebhook(request, env, ctx) {
  if (request.method !== 'POST') return json({ error: 'Use POST' }, 405);
  if (!env.STRIPE_WEBHOOK_SECRET) return json({ error: 'Webhook secret not set' }, 500);
  const body = await request.text();
  if (!(await verifyStripe(body, request.headers.get('stripe-signature') || '', env.STRIPE_WEBHOOK_SECRET))) {
    return json({ error: 'Bad signature' }, 400);
  }
  const event = JSON.parse(body);
  await ensureSchema(env);
  const fresh = await env.DB.prepare('INSERT OR IGNORE INTO stripe_events (id, type) VALUES (?, ?)').bind(event.id, event.type).run();
  if (!fresh.meta.changes) return json({ received: true, duplicate: true });

  const o = event.data.object;
  const origin = new URL(request.url).origin;
  let mail = null;

  if (event.type === 'checkout.session.completed') {
    const c = fromCheckout(o);
    const customerId = o.customer || null;
    const existing = customerId ? await env.DB.prepare('SELECT id FROM customers WHERE stripe_customer = ?').bind(customerId).first() : null;
    const id = existing ? existing.id : crypto.randomUUID();
    if (existing) {
      await env.DB.prepare(`UPDATE customers SET checkout_session=?, name=?, email=?, phone=?, business_name=COALESCE(NULLIF(?, ''), business_name), plan=?, amount=?,
        subscription=COALESCE(?, subscription), status='active', updated_at=CURRENT_TIMESTAMP WHERE id=?`)
        .bind(o.id, c.name, c.email, c.phone, c.business_name, c.plan, o.amount_total, o.subscription || null, id).run();
    } else {
      await env.DB.prepare(`INSERT INTO customers (id, checkout_session, stripe_customer, subscription, name, email, phone, business_name, plan, amount, mode, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`)
        .bind(id, o.id, customerId, o.subscription || null, c.name, c.email, c.phone, c.business_name, c.plan, o.amount_total, o.mode).run();
    }
    await env.DB.prepare('UPDATE onboarding SET customer_id = ? WHERE checkout_session = ? AND customer_id IS NULL').bind(id, o.id).run();
    mail = [`New sale: ${c.plan} — ${c.business_name || c.name}`, [
      `${c.name || 'Someone'} just paid ${money(o.amount_total)} for ${c.plan}${o.mode === 'subscription' ? ' (monthly)' : ''}.`,
      `Business: ${c.business_name || '—'}`, `Phone: ${c.phone || '—'}   Email: ${c.email || '—'}`,
      '', 'They’ve been sent to the welcome form. You’ll get another email when they fill it in.',
      `Customers: ${origin}/admin`,
    ].join('\n')];
  } else if (event.type === 'invoice.payment_failed') {
    const row = await setStatus(env, o.customer, 'payment failed');
    mail = [`Payment failed: ${row ? row.business_name || row.name : o.customer_email || o.customer}`, [
      `A monthly payment of ${money(o.amount_due)} failed.`, `Customer: ${row ? (row.business_name || '') + ' ' + (row.phone || '') : o.customer_email || ''}`,
      'Stripe will retry automatically. It’s worth a quick WhatsApp to let them know.', `Customers: ${origin}/admin`,
    ].join('\n')];
  } else if (event.type === 'invoice.paid' && o.billing_reason !== 'subscription_create') {
    await setStatus(env, o.customer, 'active');
  } else if (event.type === 'customer.subscription.deleted') {
    const row = await setStatus(env, o.customer, 'cancelled');
    mail = [`Cancelled: ${row ? row.business_name || row.name : o.customer}`, [
      `${row ? row.business_name || row.name : 'A customer'} has cancelled their ${row ? row.plan : ''} plan.`,
      'Pause their ads and switch their website to the free version, as the terms say.', `Customers: ${origin}/admin`,
    ].join('\n')];
  } else if (event.type === 'customer.subscription.updated' && o.cancel_at_period_end) {
    const row = await setStatus(env, o.customer, 'cancelling');
    mail = [`Cancelling at period end: ${row ? row.business_name || row.name : o.customer}`, 'They’ve asked to cancel. Their plan runs until the end of the month they’ve paid for.'];
  }
  if (mail) ctx.waitUntil(notify(env, mail[0], mail[1]));
  return json({ received: true });
}

async function setStatus(env, stripeCustomer, status) {
  if (!stripeCustomer) return null;
  await env.DB.prepare('UPDATE customers SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE stripe_customer = ?').bind(status, stripeCustomer).run();
  return env.DB.prepare('SELECT name, business_name, phone, plan FROM customers WHERE stripe_customer = ?').bind(stripeCustomer).first();
}

async function verifyStripe(body, header, secret, toleranceSec = 300) {
  const parts = Object.create(null);
  const sigs = [];
  for (const p of header.split(',')) {
    const [k, v] = p.split('=');
    if (k === 'v1') sigs.push(v); else parts[k] = v;
  }
  const t = Number(parts.t);
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - t) > toleranceSec) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${body}`)));
  const expected = [...mac].map((b) => b.toString(16).padStart(2, '0')).join('');
  return sigs.some((s) => timingSafeEqual(s, expected));
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// ---------------------------------------------------------------- admin

async function admin(request, env, url) {
  const who = await accessUser(request, env);
  if (!who) {
    const headers = env.ADMIN_PASSWORD ? { 'www-authenticate': 'Basic realm="BookedOut admin", charset="UTF-8"' } : {};
    return new Response('Not allowed. See SETUP.md, step 6, to switch on the admin login.', { status: 401, headers });
  }
  await ensureSchema(env);

  if (url.pathname.startsWith('/admin/file/')) {
    const key = decodeURIComponent(url.pathname.slice('/admin/file/'.length));
    if (!/^onboarding\/[0-9a-f-]{36}\/[a-z]+-\d+\.[a-z]+$/.test(key)) return new Response('Bad key', { status: 400 });
    const obj = await env.FILES.get(key);
    if (!obj) return new Response('Not found', { status: 404 });
    const h = new Headers();
    obj.writeHttpMetadata(h);
    h.set('cache-control', 'private, max-age=3600');
    if (url.searchParams.has('download')) h.set('content-disposition', `attachment; filename="${key.split('/').pop()}"`);
    return new Response(obj.body, { headers: h });
  }
  if (url.pathname !== '/admin' && url.pathname !== '/admin/') return new Response('Not found', { status: 404 });

  const customers = (await env.DB.prepare('SELECT * FROM customers ORDER BY created_at DESC LIMIT 500').all()).results;
  const forms = (await env.DB.prepare('SELECT * FROM onboarding ORDER BY created_at DESC LIMIT 500').all()).results;
  const byCustomer = {};
  for (const f of forms) if (f.customer_id) (byCustomer[f.customer_id] = byCustomer[f.customer_id] || []).push(f);
  const unmatched = forms.filter((f) => !f.customer_id);
  const count = (s) => customers.filter((c) => c.status === s).length;
  const monthly = customers.filter((c) => c.mode === 'subscription' && c.status === 'active').reduce((a, c) => a + (c.amount || 0), 0);

  const formHtml = (f) => {
    const d = JSON.parse(f.data || '{}');
    const files = JSON.parse(f.files || '[]');
    const rows = TEXT_FIELDS.filter((k) => d[k]).map((k) => `<tr><th>${esc(k.replace(/_/g, ' '))}</th><td>${esc(d[k]).replace(/\n/g, '<br>')}</td></tr>`).join('');
    const pics = files.map((x) => `<a href="/admin/file/${encodeURIComponent(x.key)}" target="_blank"><img src="/admin/file/${encodeURIComponent(x.key)}" alt="${esc(x.kind)}" loading="lazy"></a>`).join('');
    return `<details class="form" id="${esc(f.id)}"><summary>Welcome form · ${esc(f.created_at)} UTC · ${files.length} file${files.length === 1 ? '' : 's'}</summary><table>${rows}</table><div class="pics">${pics}</div></details>`;
  };
  const card = (c) => `<article class="card">
    <div class="top"><h2>${esc(c.business_name || c.name || c.email || 'Unknown')}</h2><span class="st st-${esc((c.status || '').replace(/\s/g, '-'))}">${esc(c.status || '')}</span></div>
    <p><b>${esc(c.plan || '')}</b> · ${money(c.amount)}${c.mode === 'subscription' ? '/mo' : ' one-off'} · since ${esc((c.created_at || '').slice(0, 10))}</p>
    <p>${esc(c.name || '')} · <a href="tel:${esc(c.phone || '')}">${esc(c.phone || '')}</a> · <a href="mailto:${esc(c.email || '')}">${esc(c.email || '')}</a>${c.phone ? ` · <a href="https://wa.me/${digits(ukPhone(c.phone))}" target="_blank">WhatsApp</a>` : ''}</p>
    ${c.stripe_customer ? `<p class="small"><a href="https://dashboard.stripe.com/${c.checkout_session && c.checkout_session.startsWith('cs_test') ? 'test/' : ''}customers/${esc(c.stripe_customer)}" target="_blank">Open in Stripe</a></p>` : ''}
    ${(byCustomer[c.id] || []).map(formHtml).join('') || '<p class="small warn">Hasn’t filled in the welcome form yet.</p>'}
  </article>`;

  const html = `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>BookedOut admin</title><style>
body{margin:0;background:#F7F5EF;color:#15171A;font:15px/1.5 Inter,Arial,sans-serif}main{max-width:980px;margin:0 auto;padding:20px 16px 60px}
h1{font-size:28px;margin:6px 0 2px}.who{color:#5A5E66;font-size:13px;margin:0 0 16px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin-bottom:20px}.stats div{background:#fff;border-radius:14px;padding:12px 14px}.stats b{display:block;font-size:24px}
.card{background:#fff;border-radius:16px;padding:16px 18px;margin:0 0 12px}.card p{margin:4px 0}.top{display:flex;justify-content:space-between;gap:10px;align-items:center}.top h2{margin:0;font-size:19px}
.st{font-size:12px;font-weight:800;padding:3px 10px;border-radius:999px;background:#E5E7EB;text-transform:uppercase}.st-active{background:#DCFCE7;color:#15803D}.st-payment-failed,.st-cancelled{background:#FEE2E2;color:#991B1B}.st-cancelling{background:#FEF3C7;color:#92400E}
.small{font-size:13px;color:#5A5E66}.warn{color:#B45309}details.form{margin-top:10px;border-top:1px solid #EEE;padding-top:8px}summary{cursor:pointer;font-weight:700}
table{border-collapse:collapse;width:100%;margin:8px 0}th{text-align:left;vertical-align:top;width:160px;color:#5A5E66;font-weight:600;padding:4px 8px 4px 0;text-transform:capitalize}td{padding:4px 0}
.pics{display:grid;grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:8px}.pics img{width:100%;aspect-ratio:1;object-fit:cover;border-radius:10px;display:block}h3{margin:26px 0 10px}a{color:#1D4ED8}
</style></head><body><main>
<h1>BookedOut customers</h1><p class="who">Signed in as ${esc(who)}</p>
<div class="stats"><div><b>${count('active')}</b>Active</div><div><b>${money(monthly)}</b>Monthly income</div><div><b>${count('payment failed')}</b>Payment failed</div><div><b>${count('cancelling') + count('cancelled')}</b>Cancelling / cancelled</div><div><b>${customers.filter((c) => !byCustomer[c.id]).length}</b>Waiting on welcome form</div></div>
${customers.map(card).join('') || '<p>No customers yet. Sales show up here as soon as Stripe tells us.</p>'}
${unmatched.length ? `<h3>Welcome forms not linked to a payment</h3>${unmatched.map((f) => `<article class="card"><div class="top"><h2>${esc(f.business_name || '')}</h2></div><p>${esc(f.email || '')}</p>${formHtml(f)}</article>`).join('')}` : ''}
</main></body></html>`;
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
}

// Checks the Cloudflare Access login token. Fails closed if Access isn't set up.
async function accessUser(request, env) {
  if (env.DEV_ADMIN === '1' && new URL(request.url).hostname === 'localhost') return 'local dev';
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return passwordUser(request, env);
  try {
    const [h, p, s] = token.split('.');
    const header = JSON.parse(b64urlText(h));
    const payload = JSON.parse(b64urlText(p));
    const team = env.ACCESS_TEAM_DOMAIN.replace(/^https?:\/\//, '').replace(/\/$/, '');
    if (payload.iss !== 'https://' + team) return null;
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(env.ACCESS_AUD) || payload.exp * 1000 < Date.now()) return null;
    const certs = await (await fetch(`https://${team}/cdn-cgi/access/certs`, { cf: { cacheTtl: 3600 } })).json();
    const jwk = (certs.keys || []).find((k) => k.kid === header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(s), new TextEncoder().encode(h + '.' + p));
    return ok ? payload.email || 'admin' : null;
  } catch (e) {
    console.error('access check failed', e);
    return null;
  }
}

// Simple fallback until Cloudflare Access is set up: username "admin", password = ADMIN_PASSWORD secret.
function passwordUser(request, env) {
  if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 12) return null;
  const m = /^Basic (.+)$/.exec(request.headers.get('authorization') || '');
  if (!m) return null;
  let decoded = '';
  try { decoded = atob(m[1]); } catch { return null; }
  const i = decoded.indexOf(':');
  return decoded.slice(0, i) === 'admin' && timingSafeEqual(decoded.slice(i + 1), env.ADMIN_PASSWORD) ? 'admin (password)' : null;
}

// ---------------------------------------------------------------- email

async function notify(env, subject, text) {
  if (!env.EMAIL || !env.EMAIL_FROM || !env.EMAIL_TO) { console.log('[email skipped]', subject); return; }
  try {
    const raw = [
      `From: BookedOut <${env.EMAIL_FROM}>`, `To: ${env.EMAIL_TO}`, `Subject: =?UTF-8?B?${b64(subject)}?=`,
      `Message-ID: <${crypto.randomUUID()}@${env.EMAIL_FROM.split('@')[1]}>`, `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64(text).replace(/.{76}/g, '$&\r\n'),
    ].join('\r\n');
    await env.EMAIL.send(new EmailMessage(env.EMAIL_FROM, env.EMAIL_TO, raw));
  } catch (e) {
    console.error('email failed', e);
  }
}

// ---------------------------------------------------------------- database

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS customers (id TEXT PRIMARY KEY, checkout_session TEXT UNIQUE, stripe_customer TEXT, subscription TEXT,
      name TEXT, email TEXT, phone TEXT, business_name TEXT, plan TEXT, amount INTEGER, mode TEXT, status TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS customers_stripe ON customers(stripe_customer)'),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS onboarding (id TEXT PRIMARY KEY, checkout_session TEXT, customer_id TEXT, business_name TEXT, email TEXT,
      data TEXT, files TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS onboarding_session ON onboarding(checkout_session)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS stripe_events (id TEXT PRIMARY KEY, type TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)'),
  ]);
  schemaReady = true;
}

// ---------------------------------------------------------------- helpers

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
function clean(v, max) { return (v == null ? '' : String(v)).replace(/\r\n/g, '\n').trim().slice(0, max); }
function digits(v) { return String(v || '').replace(/\D/g, ''); }
function ukPhone(p) { const d = digits(p); return d.startsWith('0') ? '44' + d.slice(1) : d; }
function money(p) { return p == null ? '—' : '£' + (p / 100).toFixed(p % 100 ? 2 : 0); }
function b64(s) { return btoa(String.fromCharCode(...new TextEncoder().encode(s))); }
function b64urlBytes(s) { const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)); return Uint8Array.from(b, (c) => c.charCodeAt(0)); }
function b64urlText(s) { return new TextDecoder().decode(b64urlBytes(s)); }
