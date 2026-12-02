import { handleApi } from './api';
import type { Env } from './platform';

interface WorkerEnv extends Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
}

/** Cloudflare Workers entrypoint routing `/api/*` requests to `handleApi` and static files to `ASSETS`. */
export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/') || url.pathname === '/api') {
      return handleApi({ request, env, params: {} });
    }
    return env.ASSETS.fetch(request);
  },
};
