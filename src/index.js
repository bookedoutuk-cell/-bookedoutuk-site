// BookedOut website + backend (Cloudflare Worker with static assets)
//
//   /                      homepage, with settings from wrangler.toml [vars] filled in
//   /welcome               onboarding form (after Stripe payment)
//   /api/config            public settings the welcome page needs
//   /api/session           looks up a Stripe checkout so the welcome form is prefilled
//   /api/onboarding        saves the welcome form (D1) and photos (R2), emails you
//   /api/stripe-webhook    records payments, failed payments, cancellations, emails you
//   /checkout              cart: plan + add-ons, then Stripe Checkout (needs the STRIPE_SECRET_KEY secret)
//   /api/checkout          creates the Stripe Checkout session from the cart
//   /admin                 your private list of customers (behind Cloudflare Access)
//   /admin/file/<key>      a customer photo from R2 (behind Cloudflare Access)
//   everything else        static files in /public
//
//   <client>.bookedoutuk.com   a client's website, served from /public/_sites/<client>/
//                              (quote forms saved + emailed, call/WhatsApp/email taps counted)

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
      const site = siteFor(url.hostname, env);
      if (site) return clientSite(request, env, ctx, site, url);
      if (path.startsWith('/_sites/') || path === '/_sites') return new Response('Not found', { status: 404 });
      if (path === '/') return homepage(request, env);
      if (path === '/checkout' || path === '/checkout/') return cartPage(url, env);
      if (path === '/api/checkout') return createCheckout(request, env, url);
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
    // plan buttons open the cart; it falls back to the old Payment Links if no Stripe key is set
    STRIPE_WEBSITE: '/checkout?plan=website',
    STRIPE_STARTER: '/checkout?plan=starter',
    STRIPE_GROWTH: '/checkout?plan=growth',
    STRIPE_COMPLETE: '/checkout?plan=complete',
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

// ---------------------------------------------------------------- client websites

// coolandcozy.bookedoutuk.com -> "coolandcozy". www and the bare domain are BookedOut's own site.
function siteFor(hostname, env) {
  const base = (env.SITES_DOMAIN || 'bookedoutuk.com').toLowerCase();
  const host = hostname.toLowerCase();
  if (env.DEV_SITE && host === 'localhost') return env.DEV_SITE;
  if (!host.endsWith('.' + base)) return null;
  const sub = host.slice(0, -(base.length + 1));
  if (!/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(sub) || sub === 'www') return null;
  return sub;
}

async function siteConfig(env, site, url) {
  try {
    const r = await env.ASSETS.fetch(new Request(new URL(`/_sites/${site}/_site.json`, url)));
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

async function clientSite(request, env, ctx, site, url) {
  const path = url.pathname;
  const prefix = '/_sites/' + site;
  if (path === '/api/tap') return request.method === 'POST' ? tap(request, env, site) : new Response(null, { status: 405 });
  if (request.method === 'POST') return lead(request, env, ctx, site, url);
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
  const cfg = (await siteConfig(env, site, url)) || {};
  if (path === '/dashboard' || path === '/dashboard/') return clientDashboard(request, env, site, cfg, url);
  if (path.startsWith('/api/') || path.startsWith('/_') || path.includes('..')) return notFoundPage(env, prefix, url, cfg);

  const res = await env.ASSETS.fetch(new Request(new URL(prefix + path + url.search, url), request));
  if (res.status >= 300 && res.status < 400) {
    // the asset server tidies /privacy.html -> /privacy; keep the client's address clean
    const loc = new URL(res.headers.get('location') || '/', url);
    const h = new Headers(res.headers);
    h.set('location', (loc.pathname.startsWith(prefix) ? loc.pathname.slice(prefix.length) || '/' : loc.pathname) + loc.search);
    return new Response(null, { status: res.status, headers: h });
  }
  if (res.status === 404) return notFoundPage(env, prefix, url, cfg);
  return withTracker(res, cfg);
}

async function notFoundPage(env, prefix, url, cfg) {
  const home = await env.ASSETS.fetch(new Request(new URL(prefix + '/', url)));
  if (!home.ok) return new Response('This website isn’t set up yet.', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  const nf = await env.ASSETS.fetch(new Request(new URL(prefix + '/404', url)));
  if (!nf.ok) return new Response('Page not found', { status: 404 });
  return withTracker(new Response(nf.body, { status: 404, headers: nf.headers }), cfg);
}

// Adds a small script to every client page:
//  - works out where the visitor came from (Meta ads, Google ads, social, Google, direct) and remembers it for the visit
//  - counts taps on call, WhatsApp and email links, and adds the source to quote forms
//  - if the client has a Meta pixel in _site.json: asks for cookie consent, then loads the pixel and
//    sends Contact (on a tap) and Lead (after a quote form) events, so their ads can optimise for enquiries
function trackerHtml(cfg) {
  const pixel = digits(cfg && cfg.meta_pixel);
  return `<script>(function(){
var P='${pixel}',s;
try{s=sessionStorage.getItem('bo_src')}catch(_){}
if(!s){var q=new URLSearchParams(location.search),u=(q.get('utm_source')||'').toLowerCase(),m=(q.get('utm_medium')||'').toLowerCase(),r='';
try{r=document.referrer?new URL(document.referrer).hostname:''}catch(_){}
var paid=/paid|cpc|ppc|ads?$|sponsored/.test(m),meta=/facebook|instagram|meta|^fb$|^ig$/.test(u);
if(meta&&paid)s='meta-ads';else if(q.get('gclid')||(u==='google'&&paid))s='google-ads';
else if(meta||q.get('fbclid')||/facebook\\.com|instagram\\.com/.test(r))s='social';
else if(/google\\./.test(r))s='google';else if(u)s=u.replace(/[^a-z0-9-]/g,'').slice(0,30);
else if(r&&r!==location.hostname)s='other-site';else s='direct';
try{sessionStorage.setItem('bo_src',s)}catch(_){}}
var ok=false;try{ok=localStorage.getItem('bo_consent')==='yes'}catch(_){}
function fb(){if(window.fbq||!P)return;!function(f,b,e,v,n,t,x){n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;x=b.getElementsByTagName(e)[0];x.parentNode.insertBefore(t,x)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');fbq('init',P);fbq('track','PageView');if(/[?&]sent=1/.test(location.search))fbq('track','Lead')}
if(P&&ok)fb();
if(P&&!ok){var d=null;try{d=localStorage.getItem('bo_consent')}catch(_){}
if(d!=='no'){var b=document.createElement('div');b.setAttribute('role','dialog');b.setAttribute('aria-label','Cookies');
b.style.cssText='position:fixed;left:12px;right:12px;bottom:12px;z-index:2147483000;max-width:560px;margin:0 auto;background:#15171A;color:#fff;border-radius:14px;padding:14px 16px;font:14px/1.45 Arial,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.3);display:flex;flex-wrap:wrap;gap:10px;align-items:center';
b.innerHTML='<span style="flex:1 1 240px">We use a cookie to see which of our adverts bring enquiries. <a href="/privacy.html" style="color:#fff">Privacy</a></span><button data-c="no" style="background:transparent;color:#fff;border:1.5px solid #fff;border-radius:999px;padding:9px 16px;font:inherit;cursor:pointer">No thanks</button><button data-c="yes" style="background:#fff;color:#15171A;border:0;border-radius:999px;padding:10px 18px;font:inherit;font-weight:700;cursor:pointer">Accept</button>';
b.addEventListener('click',function(e){var c=e.target.getAttribute&&e.target.getAttribute('data-c');if(!c)return;try{localStorage.setItem('bo_consent',c)}catch(_){}b.remove();if(c==='yes'){ok=true;fb()}});
document.body.appendChild(b)}}
function k(h){h=h||'';if(/^tel:/i.test(h))return'call';if(/wa\\.me\\/|whatsapp\\.com/i.test(h))return'whatsapp';if(/^mailto:/i.test(h))return'email';return''}
document.addEventListener('click',function(e){var a=e.target&&e.target.closest&&e.target.closest('a[href]');if(!a)return;var t=k(a.getAttribute('href'));if(!t)return;
try{var d=JSON.stringify({k:t,p:location.pathname,s:s});if(!(navigator.sendBeacon&&navigator.sendBeacon('/api/tap',new Blob([d],{type:'text/plain'}))))fetch('/api/tap',{method:'POST',body:d,keepalive:true})}catch(_){}
if(window.fbq)fbq('track','Contact',{content_name:t})},true);
document.addEventListener('submit',function(e){var f=e.target;if(!f||!f.querySelector||f.querySelector('[name=bo_src]'))return;var i=document.createElement('input');i.type='hidden';i.name='bo_src';i.value=s;f.appendChild(i)},true);
})();</script>`;
}
function withTracker(res, cfg) {
  if (!(res.headers.get('content-type') || '').includes('text/html')) return res;
  const html = trackerHtml(cfg);
  return new HTMLRewriter().on('body', { element(el) { el.append(html, { html: true }); } }).transform(res);
}

const SOURCE_NAMES = { 'meta-ads': 'Facebook/Instagram ads', 'google-ads': 'Google ads', social: 'Facebook/Instagram (not an ad)', google: 'Google search', direct: 'Typed in / saved link', 'other-site': 'Another website', unknown: 'Unknown' };

// Results page for a client: <client>.bookedoutuk.com/dashboard
// Login: any username, password from the CLIENT_PASSWORDS secret, e.g. {"cozyandcool":"a-long-password"}.
async function clientDashboard(request, env, site, cfg, url) {
  let pw = '';
  try { pw = (JSON.parse(env.CLIENT_PASSWORDS || '{}') || {})[site] || ''; } catch { pw = ''; }
  const m = /^Basic (.+)$/.exec(request.headers.get('authorization') || '');
  let given = '';
  if (m) { try { const d = atob(m[1]); given = d.slice(d.indexOf(':') + 1); } catch { given = ''; } }
  const head = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex' };
  if (pw.length < 10) return new Response('Your results page isn’t switched on yet. Ask BookedOut for your login.', { status: 401, headers: { ...head, 'content-type': 'text/plain; charset=utf-8' } });
  if (!given || !timingSafeEqual(given, pw)) return new Response('Please log in.', { status: 401, headers: { ...head, 'www-authenticate': 'Basic realm="Your results", charset="UTF-8"' } });

  await ensureSchema(env);
  const months = [...Array(12)].map((_, i) => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7); });
  const month = months.includes(url.searchParams.get('m')) ? url.searchParams.get('m') : months[0];
  const range = [month + '-01', new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 1)).toISOString().slice(0, 10)];
  const taps = (await env.DB.prepare('SELECT kind, src, substr(created_at, 1, 10) AS day FROM taps WHERE site = ? AND created_at >= ? AND created_at < ?').bind(site, ...range).all()).results;
  const leads = (await env.DB.prepare('SELECT * FROM leads WHERE site = ? AND created_at >= ? AND created_at < ? ORDER BY created_at DESC').bind(site, ...range).all()).results;
  const all = [...taps.map((t) => ({ kind: t.kind, src: t.src, day: t.day })), ...leads.map((l) => ({ kind: 'form', src: l.src, day: (l.created_at || '').slice(0, 10) }))];
  const n = (kind) => all.filter((x) => x.kind === kind).length;
  const ads = all.filter((x) => isAd(x.src)).length;
  const days = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0)).getUTCDate();
  const perDay = [...Array(days)].map((_, i) => all.filter((x) => x.day === `${month}-${String(i + 1).padStart(2, '0')}`).length);
  const max = Math.max(1, ...perDay);
  const bySrc = Object.entries(all.reduce((a, x) => ((a[x.src || 'unknown'] = (a[x.src || 'unknown'] || 0) + 1), a), {})).sort((a, b) => b[1] - a[1]);
  const label = (mm) => new Date(mm + '-01T00:00:00Z').toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const name = cfg.name || site;
  const leadHtml = (l) => {
    const d = JSON.parse(l.data || '{}');
    const when = new Date((l.created_at || '').replace(' ', 'T') + 'Z').toLocaleString('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    return `<details><summary><b>${esc(l.name || 'No name')}</b> · ${esc(when)}${isAd(l.src) ? ' <span class="tag">From your ads</span>' : ''}</summary><table>${Object.entries(d).map(([k, v]) => `<tr><th>${esc(k.replace(/[-_]/g, ' '))}</th><td>${esc(v).replace(/\n/g, '<br>')}</td></tr>`).join('')}</table>${l.phone ? `<p><a class="btn" href="tel:${esc(l.phone)}">Call back</a> <a class="btn" href="https://wa.me/${digits(ukPhone(l.phone))}" target="_blank">WhatsApp</a></p>` : ''}</details>`;
  };
  const html = `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Your results · ${esc(name)}</title><style>
body{margin:0;background:#F7F5EF;color:#15171A;font:15px/1.5 Inter,Arial,sans-serif}main{max-width:860px;margin:0 auto;padding:20px 16px 60px}
h1{font-size:26px;margin:4px 0}.sub{color:#5A5E66;margin:0 0 14px}select{font:inherit;padding:8px 10px;border-radius:10px;border:1px solid #D6D3CB;background:#fff}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin:16px 0}.stats div{background:#fff;border-radius:14px;padding:12px 14px}.stats b{display:block;font-size:28px;line-height:1.1}.stats .big{background:#15171A;color:#fff}.stats .ads{background:#FFD43B}
.card{background:#fff;border-radius:16px;padding:16px 18px;margin:0 0 12px}h2{font-size:18px;margin:0 0 10px}
.chart{display:flex;align-items:flex-end;gap:3px;height:120px}.chart i{flex:1;background:#15171A;border-radius:3px 3px 0 0;min-height:2px}.axis{display:flex;justify-content:space-between;color:#5A5E66;font-size:12px;margin-top:4px}
.row{display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid #EEE}details{border-top:1px solid #EEE;padding:10px 0}summary{cursor:pointer}table{border-collapse:collapse;width:100%;margin:8px 0}th{text-align:left;vertical-align:top;width:150px;color:#5A5E66;font-weight:600;padding:4px 8px 4px 0;text-transform:capitalize}td{padding:4px 0}
.tag{background:#FFD43B;border-radius:999px;padding:1px 8px;font-size:12px;font-weight:700}.btn{display:inline-block;background:#15171A;color:#fff;text-decoration:none;border-radius:999px;padding:8px 14px;font-weight:700;margin-right:6px}.small{color:#5A5E66;font-size:13px}
</style></head><body><main>
<p class="small">BookedOut · your results</p>
<h1>${esc(name)}</h1>
<form class="sub" method="get">Showing <select name="m" onchange="this.form.submit()">${months.map((mm) => `<option value="${mm}"${mm === month ? ' selected' : ''}>${label(mm)}</option>`).join('')}</select></form>
<div class="stats"><div class="big"><b>${all.length}</b>Enquiries</div><div class="ads"><b>${ads}</b>From your ads</div><div><b>${n('call')}</b>Call taps</div><div><b>${n('whatsapp')}</b>WhatsApp taps</div><div><b>${n('form')}</b>Quote forms</div><div><b>${n('email')}</b>Email taps</div></div>
<div class="card"><h2>Enquiries by day</h2><div class="chart">${perDay.map((v, i) => `<i style="height:${Math.round((v / max) * 100)}%" title="${i + 1} ${label(month)}: ${v}"></i>`).join('')}</div><div class="axis"><span>1</span><span>${Math.ceil(days / 2)}</span><span>${days}</span></div></div>
<div class="card"><h2>Where they came from</h2>${bySrc.map(([k, v]) => `<div class="row"><span>${esc(SOURCE_NAMES[k] || k)}</span><b>${v}</b></div>`).join('') || '<p class="small">Nothing yet this month.</p>'}</div>
<div class="card"><h2>Quote requests</h2>${leads.map(leadHtml).join('') || '<p class="small">No quote forms yet this month.</p>'}</div>
<p class="small">A “tap” is someone pressing your call, WhatsApp or email button on your website. We can’t see whether the call connected or what was said.</p>
</main></body></html>`;
  return new Response(html, { headers: { ...head, 'content-type': 'text/html; charset=utf-8' } });
}

async function tap(request, env, site) {
  if (Number(request.headers.get('content-length') || 0) > 1024) return new Response(null, { status: 413 });
  let d = {};
  try { d = JSON.parse((await request.text()).slice(0, 1024)); } catch { return new Response(null, { status: 400 }); }
  if (!['call', 'whatsapp', 'email'].includes(d.k)) return new Response(null, { status: 400 });
  await ensureSchema(env);
  await env.DB.prepare('INSERT INTO taps (id, site, kind, page, src) VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), site, d.k, clean(d.p, 200), srcOf(d.s)).run();
  return new Response(null, { status: 204 });
}

const HONEYPOTS = ['company-website', 'bot-field', 'website_url', 'hp'];
const SKIP_FIELDS = ['form-name', 'bo_src', ...HONEYPOTS];
function srcOf(v) { return clean(v, 30).toLowerCase().replace(/[^a-z0-9-]/g, '') || 'unknown'; }
const isAd = (src) => /-ads$/.test(src || '');

// Any form on a client site posts here (whatever its action), gets saved and emailed, then shows the form's own page.
async function lead(request, env, ctx, site, url) {
  const back = (url.pathname === '/api/lead' ? '/thanks' : url.pathname) + '?sent=1';
  const go = () => Response.redirect(new URL(back, url).toString(), 303);
  if (Number(request.headers.get('content-length') || 0) > 64 * 1024) return new Response('Too large', { status: 413 });
  const type = request.headers.get('content-type') || '';
  if (!/application\/x-www-form-urlencoded|multipart\/form-data/.test(type)) return new Response('Bad request', { status: 400 });
  let form;
  try { form = await request.formData(); } catch { return new Response('Bad request', { status: 400 }); }
  if (HONEYPOTS.some((k) => clean(form.get(k), 10))) return go();   // a bot filled the hidden field

  const data = {};
  for (const [k, v] of form.entries()) {
    if (typeof v !== 'string' || SKIP_FIELDS.includes(k) || Object.keys(data).length >= 30) continue;
    const val = clean(v, 2000);
    if (val) data[clean(k, 60)] = val;
  }
  if (!Object.keys(data).length) return go();
  await ensureSchema(env);
  const id = crypto.randomUUID();
  const src = srcOf(form.get('bo_src'));
  await env.DB.prepare('INSERT INTO leads (id, site, form, name, phone, email, data, page, src) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, site, clean(form.get('form-name'), 60), data.name || '', data.phone || '', data.email || '', JSON.stringify(data), clean(url.pathname, 200), src).run();

  const cfg = (await siteConfig(env, site, url)) || {};
  const label = cfg.name || site;
  const text = `New enquiry from ${site}.${env.SITES_DOMAIN || 'bookedoutuk.com'}\n\n` +
    Object.entries(data).map(([k, v]) => `${k.replace(/[-_]/g, ' ')}: ${v}`).join('\n') +
    `\n\nCame from: ${SOURCE_NAMES[src] || src}\nSent ${new Date().toLocaleString('en-GB', { timeZone: 'Europe/London' })}`;
  ctx.waitUntil(notify(env, `New enquiry · ${label}${data.name ? ' · ' + data.name : ''}`, text, cfg.email));
  return go();
}

// ---------------------------------------------------------------- cart + checkout

// Prices in pence. Change them here (and on the website) if your prices change.
const CART_PLANS = {
  website: { name: 'Website', price: 14900, monthly: false, blurb: 'Your website, live for 12 months. No ads, no monthly fee.' },
  starter: { name: 'Starter', price: 19900, monthly: true, blurb: 'Your website free, plus 4 Meta ads to launch and 4 new ones a month.' },
  growth: { name: 'Growth', price: 29900, monthly: true, blurb: 'Starter, plus 8 new ads a month (not 4), 8 social media posts, weekly ad tweaks and your own web address.' },
  complete: { name: 'Complete', price: 34900, monthly: true, blurb: 'Growth, plus we run your Google ads too.' },
};
const CART_ADDONS = {
  domain: { name: 'Your own web address', price: 1000, monthly: true, blurb: 'e.g. yourbusiness.co.uk instead of yourbusiness.bookedoutuk.com', included: ['growth', 'complete'] },
  social: { name: '8 social media posts a month', price: 4000, monthly: true, blurb: 'We write and design them, ready to post on Facebook and Instagram.', included: ['growth', 'complete'] },
  print: { name: 'Business card & leaflet design', price: 5000, monthly: false, blurb: 'Print-ready business cards and a leaflet that match your website. One-off.', included: [] },
};
const UPSELL = {
  website: { to: 'starter', text: 'Want enquiries coming in too? With Starter your website is included free and we run your ads.' },
  starter: { to: 'growth', text: 'Growth is £100 more: 8 new ads a month instead of 4, 8 social media posts, weekly ad tweaks and your own web address.' },
  growth: { to: 'complete', text: 'Complete adds Google ads, so you’re found when people search as well as when they scroll. £50 more.' },
};
function cartLines(plan, addons) {
  const p = CART_PLANS[plan];
  if (!p) return null;
  const items = [{ key: plan, ...p }];
  for (const a of [...new Set(addons)]) {
    const x = CART_ADDONS[a];
    if (x && !x.included.includes(plan)) items.push({ key: a, ...x });
  }
  const today = items.reduce((t, i) => t + i.price, 0);
  const monthly = items.filter((i) => i.monthly).reduce((t, i) => t + i.price, 0);
  return { items, today, monthly, label: items.map((i) => i.name).join(' + ') };
}

function cartPage(url, env) {
  const plan = CART_PLANS[url.searchParams.get('plan')] ? url.searchParams.get('plan') : 'starter';
  const pre = (url.searchParams.get('add') || '').split(',');
  const wa = digits(env.WHATSAPP);
  const err = url.searchParams.get('error');
  const planCard = (k, p) => `<label class="opt"><input type="radio" name="plan" value="${k}"${k === plan ? ' checked' : ''}><span class="box"><span class="top"><b>${esc(p.name)}</b><span class="price">${money(p.price)}<small>${p.monthly ? '/month' : ' one-off'}</small></span></span><span class="blurb">${esc(p.blurb)}</span></span></label>`;
  const addonRow = (k, a) => `<label class="opt add" data-key="${k}" data-included="${a.included.join(',')}"><input type="checkbox" name="add" value="${k}"${pre.includes(k) ? ' checked' : ''}><span class="box"><span class="top"><b>${esc(a.name)}</b><span class="price"><span class="p">+${money(a.price)}<small>${a.monthly ? '/month' : ' one-off'}</small></span><span class="inc">Included</span></span></span><span class="blurb">${esc(a.blurb)}</span></span></label>`;
  const data = JSON.stringify({ plans: CART_PLANS, addons: CART_ADDONS, upsell: UPSELL }).replace(/</g, '\\u003c');
  const html = `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Your order | BookedOut</title><link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Archivo:wght@800;900&family=Inter:wght@400;600;700;800&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box}body{margin:0;background:#F7F5EF;color:#15171A;font:16px/1.5 Inter,Arial,sans-serif}a{color:inherit}
header{background:#15171A;color:#fff;padding:14px 20px;display:flex;justify-content:space-between;align-items:center}header a{text-decoration:none;font-family:Archivo,Inter,sans-serif;font-weight:900;font-size:20px}header span{font-size:14px;color:#C9C5BA}
main{max-width:1040px;margin:0 auto;padding:28px 16px 60px;display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:24px;align-items:start}
@media(max-width:860px){main{grid-template-columns:1fr}}
h1{font-family:Archivo,Inter,sans-serif;font-weight:900;font-size:clamp(30px,6vw,42px);line-height:1.05;margin:0 0 6px}h2{font-family:Archivo,Inter,sans-serif;font-weight:800;font-size:20px;margin:26px 0 10px}.sub{color:#5A5E66;margin:0}
.opt{display:block;cursor:pointer;margin:0 0 10px}.opt input{position:absolute;opacity:0;pointer-events:none}
.box{display:block;background:#fff;border:2px solid #fff;border-radius:18px;padding:16px 18px;transition:border-color .15s}.opt input:checked+.box{border-color:#15171A;box-shadow:0 0 0 1px #15171A}.opt input:focus-visible+.box{outline:3px solid #FF7A1A;outline-offset:2px}
.top{display:flex;justify-content:space-between;gap:12px;align-items:baseline}.top b{font-size:17px}.price{font-weight:800;white-space:nowrap}.price small{font-weight:600;color:#5A5E66;font-size:13px}.blurb{display:block;color:#5A5E66;font-size:14px;margin-top:4px}
.add .box{padding-left:52px;position:relative}.add .box:before{content:"";position:absolute;left:18px;top:18px;width:22px;height:22px;border-radius:7px;border:2px solid #C9C5BA;background:#fff}.add input:checked+.box:before{background:#15171A;border-color:#15171A}.add input:checked+.box:after{content:"";position:absolute;left:25px;top:22px;width:7px;height:12px;border:solid #fff;border-width:0 3px 3px 0;transform:rotate(45deg)}
.inc{display:none;background:#DCFCE7;color:#15803D;border-radius:999px;padding:2px 10px;font-size:13px}.add.is-inc{cursor:default}.add.is-inc .p{display:none}.add.is-inc .inc{display:inline}.add.is-inc .box:before{background:#15803D;border-color:#15803D}.add.is-inc .box:after{content:"";position:absolute;left:25px;top:22px;width:7px;height:12px;border:solid #fff;border-width:0 3px 3px 0;transform:rotate(45deg)}
.nudge{background:#FFD43B;border-radius:18px;padding:16px 18px;margin:16px 0 0;display:none}.nudge p{margin:0 0 10px;font-weight:600}.nudge button{background:#15171A;color:#fff;border:0;border-radius:999px;padding:10px 16px;font:inherit;font-weight:800;cursor:pointer}
aside{background:#fff;border-radius:22px;padding:22px;position:sticky;top:16px}aside h2{margin-top:0}.line{display:flex;justify-content:space-between;gap:10px;padding:7px 0;border-bottom:1px solid #EEE;font-size:15px}.line span:last-child{white-space:nowrap;font-weight:700}
.tot{display:flex;justify-content:space-between;align-items:baseline;margin-top:14px}.tot b{font-family:Archivo,Inter,sans-serif;font-size:30px;font-weight:900}.then{color:#5A5E66;font-size:14px;margin:2px 0 14px;min-height:21px}
.pay{width:100%;min-height:56px;border:0;border-radius:999px;background:#FF7A1A;color:#15171A;font:inherit;font-size:17px;font-weight:800;cursor:pointer}.pay:disabled{opacity:.6}
.mbar{display:none}@media(max-width:860px){aside{position:static}.mbar{display:flex;position:fixed;left:0;right:0;bottom:0;z-index:10;background:#15171A;color:#fff;padding:10px 14px calc(10px + env(safe-area-inset-bottom));gap:12px;align-items:center;justify-content:space-between}.mbar b{font-family:Archivo,Inter,sans-serif;font-size:22px;display:block;line-height:1.1}.mbar small{color:#C9C5BA;font-size:12px}.mbar button{background:#FF7A1A;color:#15171A;border:0;border-radius:999px;min-height:48px;padding:0 20px;font:inherit;font-weight:800}body{padding-bottom:84px}}
.small{color:#5A5E66;font-size:13px;margin:12px 0 0}.err{background:#FEE2E2;color:#991B1B;border-radius:12px;padding:10px 14px;margin:0 0 14px;font-size:14px}.trust{list-style:none;padding:0;margin:14px 0 0;font-size:14px;color:#3D4148}.trust li{padding:3px 0}.trust li:before{content:"✓ ";font-weight:900;color:#15803D}
</style></head><body>
<header><a href="/">BookedOut</a><span>Secure checkout with Stripe</span></header>
<form method="post" action="/api/checkout" id="cart"><main>
<div>
<h1>Your order</h1><p class="sub">Pick your plan and any extras. You can change or cancel any time.</p>
${err ? `<p class="err" role="alert">${esc(err === 'unavailable' ? 'Online payment isn’t switched on yet. Message us on WhatsApp and we’ll get you set up today.' : 'Something went wrong starting the payment. Please try again, or message us on WhatsApp.')}</p>` : ''}
<h2>Plan</h2>
${Object.entries(CART_PLANS).map(([k, p]) => planCard(k, p)).join('')}
<div class="nudge" id="nudge"><p id="nudgeText"></p><button type="button" id="nudgeBtn">Switch</button></div>
<h2>Add-ons</h2>
${Object.entries(CART_ADDONS).map(([k, a]) => addonRow(k, a)).join('')}
</div>
<aside aria-live="polite">
<h2>Summary</h2>
<div id="lines"></div>
<div class="tot"><span>Pay today</span><b id="today">£0</b></div>
<p class="then" id="then"></p>
<button class="pay" type="submit" id="pay">Continue to payment</button>
<ul class="trust"><li>No contract, cancel any time</li><li>Ad spend is paid to Meta/Google directly</li><li>Card details handled securely by Stripe</li></ul>
<p class="small">+ VAT if applicable. After paying you’ll fill in a short form about your business.${wa ? ` Questions? <a href="https://wa.me/${wa}" target="_blank" rel="noopener">WhatsApp us</a>.` : ''}</p>
</aside>
</main><div class="mbar"><span><b id="mToday">£0</b><small id="mThen"></small></span><button type="submit">Continue</button></div></form>
<script>
(function(){var D=${data},f=document.getElementById('cart');
function m(p){return '£'+(p/100).toFixed(p%100?2:0)}
function up(){var plan=f.querySelector('[name=plan]:checked').value,P=D.plans[plan],rows=[[P.name,P.price,P.monthly]],today=P.price,mon=P.monthly?P.price:0;
f.querySelectorAll('.add').forEach(function(el){var k=el.getAttribute('data-key'),a=D.addons[k],inc=a.included.indexOf(plan)>-1,cb=el.querySelector('input');
el.classList.toggle('is-inc',inc);cb.disabled=inc;if(inc){rows.push([a.name,0,a.monthly,1]);return}
if(cb.checked){rows.push([a.name,a.price,a.monthly]);today+=a.price;if(a.monthly)mon+=a.price}});
document.getElementById('lines').innerHTML=rows.map(function(r){return '<div class="line"><span>'+r[0]+'</span><span>'+(r[3]?'Included':m(r[1])+(r[2]?'/mo':''))+'</span></div>'}).join('');
document.getElementById('today').textContent=m(today);document.getElementById('mToday').textContent=m(today)+' today';document.getElementById('mThen').textContent=mon?'then '+m(mon)+'/month':'one-off';
document.getElementById('then').textContent=mon?'Then '+m(mon)+' a month. Cancel any time.':'One-off payment. No monthly fee.';
var u=D.upsell[plan],n=document.getElementById('nudge');if(u){n.style.display='block';document.getElementById('nudgeText').textContent=u.text;var b=document.getElementById('nudgeBtn');b.textContent='Switch to '+D.plans[u.to].name+' ('+m(D.plans[u.to].price)+'/month)';b.onclick=function(){f.querySelector('[name=plan][value='+u.to+']').checked=true;up()}}else n.style.display='none';
try{history.replaceState(null,'','?plan='+plan)}catch(e){}}
f.addEventListener('change',up);f.addEventListener('submit',function(){var b=document.getElementById('pay');setTimeout(function(){b.disabled=true;b.textContent='Opening secure payment…';f.querySelectorAll('[type=submit]').forEach(function(x){x.disabled=true})},0)});up();})();
</script></body></html>`;
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

async function createCheckout(request, env, url) {
  if (request.method !== 'POST') return Response.redirect(new URL('/checkout', url).toString(), 303);
  let form;
  try { form = await request.formData(); } catch { return new Response('Bad request', { status: 400 }); }
  const plan = String(form.get('plan') || '');
  const cart = cartLines(plan, form.getAll('add').map(String));
  if (!cart) return Response.redirect(new URL('/checkout', url).toString(), 303);
  const back = (q) => Response.redirect(new URL('/checkout?plan=' + plan + (q ? '&' + q : ''), url).toString(), 303);

  if (!env.STRIPE_SECRET_KEY) {
    // no key yet: use the plain Payment Link for the plan if there is one (add-ons can't be included)
    const link = env['STRIPE_' + plan.toUpperCase()];
    if (/^https:\/\/(buy|checkout)\.stripe\.com\//.test(link || '')) return Response.redirect(link, 303);
    return back('error=unavailable');
  }
  const origin = url.origin;
  const subscription = cart.monthly > 0;
  const meta = { plan, addons: cart.items.slice(1).map((i) => i.key).join(','), label: cart.label, monthly: String(cart.monthly) };
  const p = new URLSearchParams();
  p.set('mode', subscription ? 'subscription' : 'payment');
  p.set('success_url', origin + '/welcome?session_id={CHECKOUT_SESSION_ID}');
  p.set('cancel_url', origin + '/checkout?plan=' + plan + '&add=' + meta.addons);
  p.set('phone_number_collection[enabled]', 'true');
  p.set('billing_address_collection', 'auto');
  p.set('allow_promotion_codes', 'true');
  p.set('custom_fields[0][key]', 'business');
  p.set('custom_fields[0][label][type]', 'custom');
  p.set('custom_fields[0][label][custom]', 'Business name');
  p.set('custom_fields[0][type]', 'text');
  if (!subscription) p.set('customer_creation', 'always');
  cart.items.forEach((it, i) => {
    p.set(`line_items[${i}][quantity]`, '1');
    p.set(`line_items[${i}][price_data][currency]`, 'gbp');
    p.set(`line_items[${i}][price_data][unit_amount]`, String(it.price));
    p.set(`line_items[${i}][price_data][product_data][name]`, it.name === 'Website' ? 'Website (12 months)' : it.name);
    if (it.monthly) p.set(`line_items[${i}][price_data][recurring][interval]`, 'month');
  });
  for (const [k, v] of Object.entries(meta)) {
    p.set(`metadata[${k}]`, v);
    if (subscription) p.set(`subscription_data[metadata][${k}]`, v);
  }
  const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY, 'content-type': 'application/x-www-form-urlencoded' },
    body: p.toString(),
  });
  const out = await r.json().catch(() => ({}));
  if (!r.ok || !out.url) { console.error('stripe checkout failed', r.status, out.error && out.error.message); return back('error=stripe'); }
  return Response.redirect(out.url, 303);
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
    plan: (s.metadata && s.metadata.label) || PLANS[s.amount_total] || (s.amount_total != null ? '£' + (s.amount_total / 100).toFixed(2) : ''),
    // for monthly plans keep the monthly amount (today's total can include one-off items like the website or a logo)
    amount: s.metadata && s.metadata.monthly && s.mode === 'subscription' ? Number(s.metadata.monthly) : s.amount_total,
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
        .bind(o.id, c.name, c.email, c.phone, c.business_name, c.plan, c.amount, o.subscription || null, id).run();
    } else {
      await env.DB.prepare(`INSERT INTO customers (id, checkout_session, stripe_customer, subscription, name, email, phone, business_name, plan, amount, mode, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`)
        .bind(id, o.id, customerId, o.subscription || null, c.name, c.email, c.phone, c.business_name, c.plan, c.amount, o.mode).run();
    }
    await env.DB.prepare('UPDATE onboarding SET customer_id = ? WHERE checkout_session = ? AND customer_id IS NULL').bind(id, o.id).run();
    mail = [`New sale: ${c.plan} — ${c.business_name || c.name}`, [
      `${c.name || 'Someone'} just paid ${money(o.amount_total)} for ${c.plan}${o.mode === 'subscription' ? `, then ${money(c.amount)} a month` : ''}.`,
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

  const since = "date('now','start of month','-1 month')";
  const tapRows = (await env.DB.prepare(`SELECT site, kind, strftime('%Y-%m', created_at) AS m, COUNT(*) AS n FROM taps WHERE created_at >= ${since} GROUP BY site, kind, m`).all()).results;
  const leadRows = (await env.DB.prepare(`SELECT site, strftime('%Y-%m', created_at) AS m, COUNT(*) AS n FROM leads WHERE created_at >= ${since} GROUP BY site, m`).all()).results;
  const recentLeads = (await env.DB.prepare('SELECT * FROM leads ORDER BY created_at DESC LIMIT 50').all()).results;
  const adRows = (await env.DB.prepare(`SELECT site, m, COUNT(*) AS n FROM (SELECT site, strftime('%Y-%m', created_at) AS m FROM taps WHERE src LIKE '%-ads' AND created_at >= ${since} UNION ALL SELECT site, strftime('%Y-%m', created_at) AS m FROM leads WHERE src LIKE '%-ads' AND created_at >= ${since}) GROUP BY site, m`).all()).results;
  const thisM = new Date().toISOString().slice(0, 7);
  const lastM = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const sites = [...new Set([...tapRows, ...leadRows].map((r) => r.site))].sort();
  const num = (rows, site, m, kind) => rows.filter((r) => r.site === site && r.m === m && (!kind || r.kind === kind)).reduce((a, r) => a + r.n, 0);
  const domain = env.SITES_DOMAIN || 'bookedoutuk.com';
  const siteTable = sites.length ? `<table class="sites"><tr><th>Website</th><th>Month</th><th>Calls</th><th>WhatsApp</th><th>Emails</th><th>Quote forms</th><th>Total</th><th>From ads</th></tr>${sites.map((st) => [thisM, lastM].map((m, i) => {
    const c = [num(tapRows, st, m, 'call'), num(tapRows, st, m, 'whatsapp'), num(tapRows, st, m, 'email'), num(leadRows, st, m)];
    return `<tr>${i === 0 ? `<td rowspan="2"><a href="https://${esc(st)}.${esc(domain)}" target="_blank">${esc(st)}</a><br><a class="small" href="https://${esc(st)}.${esc(domain)}/dashboard" target="_blank">their results page</a></td>` : ''}<td>${i === 0 ? 'This month' : 'Last month'}</td>${c.map((x) => `<td>${x}</td>`).join('')}<td><b>${c.reduce((a, b) => a + b, 0)}</b></td><td>${num(adRows, st, m)}</td></tr>`;
  }).join('')).join('')}</table>` : '<p class="small">No taps or enquiries yet.</p>';
  const leadHtml = (l) => {
    const d = JSON.parse(l.data || '{}');
    return `<details class="form"><summary>${esc(l.site)} · ${esc(l.name || 'No name')} · ${esc(l.created_at)} UTC · ${esc(SOURCE_NAMES[l.src] || l.src || '')}</summary><table>${Object.entries(d).map(([k, v]) => `<tr><th>${esc(k.replace(/[-_]/g, ' '))}</th><td>${esc(v).replace(/\n/g, '<br>')}</td></tr>`).join('')}</table>${l.phone ? `<p><a href="tel:${esc(l.phone)}">Call</a> · <a href="https://wa.me/${digits(ukPhone(l.phone))}" target="_blank">WhatsApp</a></p>` : ''}</details>`;
  };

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
.sites th,.sites td{padding:6px 8px;border-bottom:1px solid #EEE;text-transform:none;width:auto}.sites{font-size:14px}
</style></head><body><main>
<h1>BookedOut customers</h1><p class="who">Signed in as ${esc(who)}</p>
<div class="stats"><div><b>${count('active')}</b>Active</div><div><b>${money(monthly)}</b>Monthly income</div><div><b>${count('payment failed')}</b>Payment failed</div><div><b>${count('cancelling') + count('cancelled')}</b>Cancelling / cancelled</div><div><b>${customers.filter((c) => !byCustomer[c.id]).length}</b>Waiting on welcome form</div></div>
${customers.map(card).join('') || '<p>No customers yet. Sales show up here as soon as Stripe tells us.</p>'}
<h3>Client websites · taps and enquiries</h3>
<div class="card">${siteTable}</div>
${recentLeads.length ? `<h3>Latest enquiries from client websites</h3><div class="card">${recentLeads.map(leadHtml).join('')}</div>` : ''}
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

// Sends to EMAIL_TO, and also to `also` (a client's address) if given. Every address must be verified in Email Routing.
async function notify(env, subject, text, also) {
  if (!env.EMAIL || !env.EMAIL_FROM || !env.EMAIL_TO) { console.log('[email skipped]', subject); return; }
  const to = [env.EMAIL_TO];
  if (also && /^[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}$/i.test(also) && also.toLowerCase() !== env.EMAIL_TO.toLowerCase()) to.push(also);
  for (const addr of to) {
    try {
      const raw = [
        `From: BookedOut <${env.EMAIL_FROM}>`, `To: ${addr}`, `Subject: =?UTF-8?B?${b64(subject)}?=`,
        `Message-ID: <${crypto.randomUUID()}@${env.EMAIL_FROM.split('@')[1]}>`, `Date: ${new Date().toUTCString()}`,
        'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64(text).replace(/.{76}/g, '$&\r\n'),
      ].join('\r\n');
      await env.EMAIL.send(new EmailMessage(env.EMAIL_FROM, addr, raw));
    } catch (e) {
      console.error('email failed', addr, e);
    }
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
    env.DB.prepare('CREATE TABLE IF NOT EXISTS taps (id TEXT PRIMARY KEY, site TEXT, kind TEXT, page TEXT, src TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS taps_site ON taps(site, created_at)'),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS leads (id TEXT PRIMARY KEY, site TEXT, form TEXT, name TEXT, phone TEXT, email TEXT, data TEXT, page TEXT, src TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP)`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS leads_site ON leads(site, created_at)'),
  ]);
  // tables made by an earlier version won't have the src column yet
  for (const t of ['taps', 'leads']) { try { await env.DB.prepare(`ALTER TABLE ${t} ADD COLUMN src TEXT`).run(); } catch { /* already there */ } }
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
