export {
  DEFAULT_BODY_LIMIT_BYTES,
  createServer,
  registerGracefulShutdown,
  type CreateServerOptions,
  type GracefulShutdownHandlers,
  type ServiceServer,
} from './server.js';

export {
  REQUEST_ID_LOG_LABEL,
  createScopedLogger,
  readRequestIdHeader,
  registerRequestId,
  resolveIncomingRequestId,
  type RequestIdPluginOptions,
} from './request-id.js';

export {
  normalizeError,
  registerErrorHandler,
  type NormalizedError,
} from './error-handler.js';

export {
  registerHealthRoutes,
  type HealthRoutesOptions,
  type ReadyResponse,
} from './health-routes.js';

export {
  ERROR_ENVELOPE_SCHEMA,
  HEALTH_PAYLOAD_SCHEMA,
  OPENAPI_ROUTE_PATH,
  OPENAPI_VERSION,
  OpenApiRegistry,
  registerOpenApiRoute,
  standardHealthOperations,
  toJsonSchema,
  type HttpMethod,
  type OpenApiInfoOptions,
  type OpenApiOperationDefinition,
  type OpenApiResponseDefinition,
  type OpenApiRouteOptions,
} from './openapi.js';

export {
  createServiceConfigSchema,
  databaseUrlSchema,
  describeConfigIssues,
  jwtConfigSchema,
  loadServiceConfig,
  serviceConfigSchema,
  type JwtConfig,
  type ServiceConfig,
} from './config.js';
