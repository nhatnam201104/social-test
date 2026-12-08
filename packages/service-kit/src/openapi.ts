import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

/** OpenAPI 3.1 documents are described with the JSON Schema 2020-12 dialect. */
export const OPENAPI_VERSION = '3.1.0';
export const OPENAPI_ROUTE_PATH = '/openapi.json';
const JSON_SCHEMA_DIALECT = 'draft-2020-12';

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** A single request/response schema declared as a Zod v4 schema (JSON-friendly subset). */
export interface OpenApiResponseDefinition {
  description: string;
  /** Response body schema. Omit for 204/`no content` responses. */
  schema?: z.ZodType;
}

export interface OpenApiOperationDefinition {
  method: HttpMethod;
  /** Full request path, e.g. `/api/v1/auth/login`. */
  path: string;
  summary: string;
  description?: string;
  tags?: string[];
  /** Request body schema (serialized with `io: 'input'` so defaults are not required). */
  requestBody?: { required?: boolean; schema: z.ZodType };
  /** Path parameters schema (an object whose keys are the path parameter names). */
  params?: z.ZodType;
  /** Query string schema. */
  query?: z.ZodType;
  /** Response keyed by status code (`'200'`, `'400'`, …). */
  responses: Record<string, OpenApiResponseDefinition>;
  /** Marks the operation as requiring `bearerAuth` in the generated document. */
  authenticated?: boolean;
}

export interface OpenApiInfoOptions {
  title: string;
  version: string;
  description?: string;
  servers?: { url: string; description?: string }[];
}

type JsonSchema = Record<string, unknown>;

export const ERROR_ENVELOPE_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message'],
      properties: {
        code: {
          type: 'string',
          enum: [
            'BAD_REQUEST',
            'VALIDATION_ERROR',
            'UNAUTHORIZED',
            'FORBIDDEN',
            'NOT_FOUND',
            'CONFLICT',
            'RATE_LIMITED',
            'INTERNAL_ERROR',
            'SERVICE_UNAVAILABLE',
          ],
        },
        message: { type: 'string' },
        details: {
          type: 'array',
          items: {
            type: 'object',
            required: ['message'],
            properties: { field: { type: 'string' }, message: { type: 'string' } },
          },
        },
        requestId: { type: 'string' },
      },
    },
  },
};

export const HEALTH_PAYLOAD_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['service', 'status', 'timestamp'],
  properties: {
    service: { type: 'string' },
    status: { type: 'string', enum: ['ok', 'degraded'] },
    timestamp: { type: 'string', format: 'date-time' },
    checks: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        required: ['status', 'latencyMs'],
        properties: {
          status: { type: 'string', enum: ['up', 'down'] },
          latencyMs: { type: 'number' },
          error: { type: 'string' },
        },
      },
    },
  },
};

/**
 * Convert a Zod v4 schema into a JSON Schema 2020-12 fragment suitable for OpenAPI 3.1.
 *
 * `$schema` is stripped because the dialect is declared once at the document level, and
 * `io: 'input' | 'output'` selects whether Zod defaults are required (request vs response).
 */
export function toJsonSchema(schema: z.ZodType, io: 'input' | 'output' = 'output'): JsonSchema {
  const generated = z.toJSONSchema(schema, { target: JSON_SCHEMA_DIALECT, io }) as JsonSchema;
  const { $schema: _dialect, ...rest } = generated;
  return rest;
}

function errorRef(): JsonSchema {
  return { $ref: '#/components/schemas/ErrorEnvelope' };
}

/**
 * Collects operations from every route module and renders a single OpenAPI 3.1 document.
 *
 * Zod v4's native `z.toJSONSchema()` is used instead of `zod-to-json-schema` /
 * `@fastify/swagger`, so the published contract is generated from exactly the schemas the
 * service validates with (single source of truth, no extra dependency).
 */
export class OpenApiRegistry {
  readonly #info: OpenApiInfoOptions;
  readonly #operations: OpenApiOperationDefinition[] = [];

  constructor(info: OpenApiInfoOptions) {
    this.#info = info;
  }

  add(operation: OpenApiOperationDefinition): this {
    if (!operation.path.startsWith('/')) {
      throw new Error(`OpenAPI path must start with "/": ${operation.path}`);
    }
    this.#operations.push(operation);
    return this;
  }

  addAll(operations: readonly OpenApiOperationDefinition[]): this {
    for (const operation of operations) {
      this.add(operation);
    }
    return this;
  }

  get size(): number {
    return this.#operations.length;
  }

  /** Render the OpenAPI 3.1 document (a fresh object on every call). */
  toDocument(): Record<string, unknown> {
    const paths: Record<string, Record<string, unknown>> = {};

    for (const operation of this.#operations) {
      const pathItem = paths[operation.path] ?? {};
      pathItem[operation.method] = this.#renderOperation(operation);
      paths[operation.path] = pathItem;
    }

    return {
      openapi: OPENAPI_VERSION,
      info: {
        title: this.#info.title,
        version: this.#info.version,
        ...(this.#info.description ? { description: this.#info.description } : {}),
      },
      ...(this.#info.servers && this.#info.servers.length > 0 ? { servers: this.#info.servers } : {}),
      tags: [...new Set(this.#operations.flatMap((operation) => operation.tags ?? []))].map((name) => ({
        name,
      })),
      paths,
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
            description: 'Access token issued by auth-user-service (`scope=access`).',
          },
        },
        schemas: {
          ErrorEnvelope: ERROR_ENVELOPE_SCHEMA,
          HealthPayload: HEALTH_PAYLOAD_SCHEMA,
        },
      },
    };
  }

  #renderOperation(operation: OpenApiOperationDefinition): Record<string, unknown> {
    const parameters: Record<string, unknown>[] = [];

    if (operation.params) {
      const schema = toJsonSchema(operation.params, 'input');
      const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
      const required = new Set((schema.required ?? []) as string[]);
      for (const [name, propertySchema] of Object.entries(properties)) {
        parameters.push({
          name,
          in: 'path',
          required: true,
          schema: propertySchema,
          ...(required.has(name) ? {} : {}),
        });
      }
    }

    if (operation.query) {
      const schema = toJsonSchema(operation.query, 'input');
      const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
      for (const [name, propertySchema] of Object.entries(properties)) {
        parameters.push({ name, in: 'query', required: false, schema: propertySchema });
      }
    }

    const responses: Record<string, unknown> = {};
    for (const [statusCode, response] of Object.entries(operation.responses)) {
      responses[statusCode] = {
        description: response.description,
        ...(response.schema
          ? {
              content: {
                'application/json': { schema: toJsonSchema(response.schema, 'output') },
              },
            }
          : {}),
      };
    }

    const clientError = { description: 'Error envelope', content: { 'application/json': { schema: errorRef() } } };
    responses['400'] ??= clientError;
    if (operation.authenticated) {
      responses['401'] ??= { description: 'Missing or invalid access token', content: { 'application/json': { schema: errorRef() } } };
    }
    responses['500'] ??= { description: 'Unexpected server error', content: { 'application/json': { schema: errorRef() } } };

    return {
      summary: operation.summary,
      ...(operation.description ? { description: operation.description } : {}),
      ...(operation.tags && operation.tags.length > 0 ? { tags: operation.tags } : {}),
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(operation.requestBody
        ? {
            requestBody: {
              required: operation.requestBody.required ?? true,
              content: {
                'application/json': { schema: toJsonSchema(operation.requestBody.schema, 'input') },
              },
            },
          }
        : {}),
      ...(operation.authenticated ? { security: [{ bearerAuth: [] }] } : {}),
      responses,
    };
  }
}

/** Shared probe operations so every service advertises `/health` + `/ready` identically. */
export function standardHealthOperations(): OpenApiOperationDefinition[] {
  return [
    {
      method: 'get',
      path: '/health',
      summary: 'Liveness probe',
      description: 'Returns 200 while the process can serve requests. Never checks dependencies.',
      tags: ['ops'],
      responses: {
        '200': {
          description: 'Service is alive',
          schema: z.object({
            service: z.string(),
            status: z.literal('ok'),
            timestamp: z.iso.datetime({ offset: true }),
          }),
        },
      },
    },
    {
      method: 'get',
      path: '/ready',
      summary: 'Readiness probe',
      description: 'Returns 200 when every dependency check passes, 503 (degraded) otherwise.',
      tags: ['ops'],
      responses: {
        '200': {
          description: 'All dependencies are reachable',
          schema: z.object({
            service: z.string(),
            status: z.literal('ok'),
            timestamp: z.iso.datetime({ offset: true }),
          }),
        },
        '503': {
          description: 'At least one dependency is unavailable',
          schema: z.object({
            service: z.string(),
            status: z.literal('degraded'),
            timestamp: z.iso.datetime({ offset: true }),
          }),
        },
      },
    },
  ];
}

export interface OpenApiRouteOptions {
  registry: OpenApiRegistry;
}

/**
 * Register `GET /openapi.json`.
 *
 * The document is rendered per request from the current registry, so route modules registered
 * after this call are still included.
 */
export function registerOpenApiRoute(app: FastifyInstance, options: OpenApiRouteOptions): void {
  app.get(OPENAPI_ROUTE_PATH, async (_request, reply) => {
    const document = options.registry.toDocument();
    return reply
      .header('content-type', 'application/json; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(document);
  });
}
