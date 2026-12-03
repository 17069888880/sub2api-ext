// Cloudflare Turnstile loader (explicit rendering). The script is loaded once, from an external URL only.
const SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
let loading = null;

export function loadTurnstile() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (loading) return loading;
  loading = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = SRC;
    s.async = true;
    s.defer = true;
    s.addEventListener('load', () => {
      if (window.turnstile) resolve(window.turnstile);
      else { loading = null; s.remove(); reject(new Error('turnstile missing')); }
    });
    s.addEventListener('error', () => { loading = null; s.remove(); reject(new Error('turnstile load failed')); });
    document.head.appendChild(s);
  });
  return loading;
}
