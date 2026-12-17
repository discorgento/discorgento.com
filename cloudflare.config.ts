import { bindings, defineConfig } from 'cf/config';

// Source of truth for both Workers. `--mode staging` selects the staging one;
// every other mode is production. The adapter supplies the entrypoint.
export default defineConfig(({ mode }) => ({
  worker: {
    name: mode === 'staging' ? 'staging' : 'discorgento',
    compatibilityDate: '2026-09-09',
    compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
    assets: {
      notFoundHandling: '404-page',
      htmlHandling: 'auto-trailing-slash',
    },
    env: {
      ASSETS: bindings.assets(),
    },
    observability: {
      enabled: true,
    },
  },
}));
