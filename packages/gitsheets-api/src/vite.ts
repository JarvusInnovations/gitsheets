// gitsheets-api/vite: mount the API in Vite's dev and preview servers.
// See specs/api/http.md § Exports and § Where the repository comes from.

import type { Plugin, PreviewServer, ViteDevServer } from 'vite';

import { LOCAL_AUTHORIZE_NOTICE, localAuthorize } from './auth.js';
import { localBackend } from './backend/local.js';
import { createNodeHandler, type NodeHandler } from './node.js';
import type { Authorize, BeforeWrite, LocalBackendOptions } from './types.js';

export interface GitsheetsApiViteOptions extends LocalBackendOptions {
  /** Where the API is mounted; default `/api/gitsheets`. */
  prefix?: string;
  /**
   * Default: `localAuthorize` (one trusted person, from this machine only),
   * and the server's log says so when it starts.
   */
  authorize?: Authorize;
  /** The host's checks on what a write, submit, accept or reject touches (specs/api/http.md § beforeWrite). */
  beforeWrite?: BeforeWrite;
  /**
   * The plugin's `exposeErrors`: a 5xx problem's `detail` carries the
   * error's own message. Default: on in the dev server, off in the preview
   * server.
   */
  exposeErrors?: boolean;
}

/**
 * A Vite plugin that mounts `createNodeHandler`'s handler under the prefix,
 * ahead of Vite's own middleware, over a `localBackend` built from its
 * options. The repository binds by the usual rules (an option, then
 * `GIT_DIR` / `GITSHEETS_BRANCH` / `GITSHEETS_SUBMODULE`, then `gitsheets.*`
 * git config, then discovery from Vite's working directory).
 */
export function gitsheetsApiVite(opts: GitsheetsApiViteOptions = {}): Plugin {
  const { prefix = '/api/gitsheets', authorize, beforeWrite, exposeErrors, ...binding } = opts;

  const mount = async (server: ViteDevServer | PreviewServer, dev: boolean): Promise<void> => {
    const handler: NodeHandler = await createNodeHandler({
      prefix,
      backend: localBackend(binding),
      authorize: authorize ?? localAuthorize,
      ...(beforeWrite !== undefined ? { beforeWrite } : {}),
      exposeErrors: exposeErrors ?? dev,
    });
    server.middlewares.use(handler);
    if (authorize === undefined) server.config.logger.info(LOCAL_AUTHORIZE_NOTICE, { timestamp: true });
    server.httpServer?.once('close', () => void handler.close());
  };

  return {
    name: 'gitsheets-api',
    // Registered directly (not in a returned post hook), so the API answers
    // before Vite's own middleware (its SPA fallback included).
    configureServer: (server) => mount(server, true),
    configurePreviewServer: (server) => mount(server, false),
  };
}
