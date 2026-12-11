// Cozy & Cool Climate Ltd — small site script
(function () {
  // Mobile menu
  var btn = document.getElementById('menu-btn');
  var nav = document.getElementById('nav');
  if (btn && nav) {
    btn.addEventListener('click', function () {
      var open = nav.classList.toggle('open');
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      btn.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
    });
    nav.addEventListener('click', function (e) {
      if (e.target.tagName === 'A') { nav.classList.remove('open'); btn.setAttribute('aria-expanded', 'false'); }
    });
  }
})();

/* ------------------------------------------------------------------
   LIVE CHAT (tawk.to) — switched off until you have an account.
   1. Sign up free at https://www.tawk.to and create a "property".
   2. In tawk.to go to Administration > Channels > Chat Widget and copy
      the two IDs from the widget link: https://embed.tawk.to/PROPERTY_ID/WIDGET_ID
   3. Paste them below and change TAWK_ON to true.
   ------------------------------------------------------------------ */
var TAWK_ON = false;
var TAWK_PROPERTY_ID = 'PASTE_PROPERTY_ID';
var TAWK_WIDGET_ID = 'PASTE_WIDGET_ID';
if (TAWK_ON) {
  window.Tawk_API = window.Tawk_API || {};
  window.Tawk_LoadStart = new Date();
  // Keep the chat bubble clear of the mobile Call/WhatsApp bar
  window.Tawk_API.customStyle = { visibility: { mobile: { position: 'br', xOffset: 12, yOffset: 80 } } };
  var s = document.createElement('script');
  s.async = true;
  s.src = 'https://embed.tawk.to/' + TAWK_PROPERTY_ID + '/' + TAWK_WIDGET_ID;
  s.charset = 'UTF-8';
  s.setAttribute('crossorigin', '*');
  document.head.appendChild(s);
}
