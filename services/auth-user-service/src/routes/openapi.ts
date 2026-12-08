import type { FastifyInstance } from 'fastify';

import { standardHealthOperations, type OpenApiRegistry } from '@social/service-kit';

import { authRouteOperations } from './auth.js';
import { userRouteOperations } from './user.js';

/** Every operation this service publishes, in document order. */
export function authServiceOperations() {
  return [...standardHealthOperations(), ...authRouteOperations(), ...userRouteOperations()];
}

/**
 * Populate the shared registry with the service's own routes.
 *
 * `/health`, `/ready` and `/openapi.json` are registered by `@social/service-kit`; calling this
 * after `createServer()` keeps the document generation out of the route wiring.
 */
export function registerOpenApiDocumentation(app: FastifyInstance, registry: OpenApiRegistry): void {
  registry.addAll(authServiceOperations());
  app.log.info({ operations: registry.size }, 'openapi document registered');
}
