import { defineMiddleware } from 'astro:middleware';
import { SECURITY_HEADERS } from '~/lib/security-headers';

// Adds the security headers public/_headers cannot give to Worker responses
// (see ~/lib/security-headers). A header the route already set is kept.
export const onRequest = defineMiddleware(async (_context, next) => {
  const response = await next();
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!response.headers.has(name)) response.headers.set(name, value);
  }
  return response;
});
