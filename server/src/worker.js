// Cloudflare Workers entry point. Static files (the website, booking page and admin) are served
// by Workers Static Assets; everything under /api/ is handled here. Cron runs every 15 minutes.
import { handleApi, handleScheduled } from './app.js';

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'strict-transport-security': 'max-age=31536000',
};

function withHeaders(response, extra = {}) {
  const r = new Response(response.body, response);
  for (const [k, v] of Object.entries({ ...SECURITY_HEADERS, ...extra })) if (!r.headers.has(k)) r.headers.set(k, v);
  return r;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      return withHeaders(await handleApi(request, env, env.DB));
    }
    const res = await env.ASSETS.fetch(request);
    // The admin and the manage page must never be cached or indexed
    if (url.pathname.startsWith('/admin') || url.pathname.startsWith('/manage')) {
      return withHeaders(res, { 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' });
    }
    return withHeaders(res);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(handleScheduled(env, env.DB));
  },
};
