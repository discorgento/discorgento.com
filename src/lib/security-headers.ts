// Security headers for responses the Worker generates.
//
// public/_headers only reaches static assets: Cloudflare does not apply it to
// responses built by Worker code, which here means /podcast.xml and the server
// islands (/_server-islands/*). Those used to go out without HSTS, nosniff,
// Referrer-Policy and Permissions-Policy, while the pages around them had all
// four. src/middleware.ts adds them; test/security-headers.test.mjs keeps these
// values equal to the `/*` block of public/_headers so the two cannot drift.
//
// The CSP is not repeated here: it is the page's job (a per-document <meta>
// plus `frame-ancestors` in _headers), and these responses are an XML feed and
// HTML fragments fetched by our own scripts, not documents a visitor opens.

export const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
};
