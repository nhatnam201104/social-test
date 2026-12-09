import { randomUUID } from 'node:crypto';

import { REQUEST_ID_PATTERN } from '@social/common';

/** Producer name as declared by `docs/contracts/events-v1.schema.json` (`producer` enum). */
export const EVENT_PRODUCER = 'social-graph-service';

/** Envelope version — `const 1` in the contract (breaking changes ship `events-v2.schema.json`). */
export const EVENT_VERSION = 1 as const;

/** The only two event names this service may publish in Phase 1. */
export const GRAPH_EVENT_TYPES = ['user.followed', 'user.unfollowed'] as const;

export type GraphEventType = (typeof GRAPH_EVENT_TYPES)[number];

/** `payload` of a `user.followed` envelope (all four fields are required by the contract). */
export interface UserFollowedPayload {
  followId: string;
  followerId: string;
  followeeId: string;
  followedAt: string;
}

/** `payload` of a `user.unfollowed` envelope (three required fields). */
export interface UserUnfollowedPayload {
  followerId: string;
  followeeId: string;
  unfollowedAt: string;
}

/**
 * Envelope v1 exactly as `docs/contracts/events-v1.schema.json` defines it.
 *
 * The seven mandatory fields are `eventId`, `eventType`, `version`, `occurredAt`, `requestId`,
 * `producer` and `payload`; `additionalProperties: false` at the root means this object must carry
 * nothing else (that is why the envelope is built field by field below, never by spreading).
 */
export interface EventEnvelope<TPayload> {
  eventId: string;
  eventType: GraphEventType;
  version: typeof EVENT_VERSION;
  occurredAt: string;
  requestId: string;
  producer: typeof EVENT_PRODUCER;
  payload: TPayload;
}

export interface BuildEnvelopeInput<TPayload> {
  eventType: GraphEventType;
  requestId: string;
  occurredAt: Date;
  payload: TPayload;
  /** Injected for deterministic tests; defaults to `randomUUID()`. */
  eventId?: string;
}

/**
 * Ensure the propagated `x-request-id` satisfies the envelope pattern.
 *
 * ADR-0002/contract §1.1 require the producer to propagate, never regenerate, the inbound request
 * id. A value that fails the pattern cannot legally appear in an envelope, so it is replaced by a
 * fresh UUID — this can only happen for requests that bypassed the gateway entirely.
 */
export function normalizeEventRequestId(requestId: string | undefined): string {
  const candidate = requestId?.trim();
  return candidate && REQUEST_ID_PATTERN.test(candidate) ? candidate : randomUUID();
}

/** Build an envelope v1 (UUID v4 `eventId`, millisecond-precision ISO-8601 `occurredAt`). */
export function buildEventEnvelope<TPayload>(
  input: BuildEnvelopeInput<TPayload>,
): EventEnvelope<TPayload> {
  return {
    eventId: input.eventId ?? randomUUID(),
    eventType: input.eventType,
    version: EVENT_VERSION,
    occurredAt: input.occurredAt.toISOString(),
    requestId: normalizeEventRequestId(input.requestId),
    producer: EVENT_PRODUCER,
    payload: input.payload,
  };
}

/** Output of the envelope builders: both a typed object and its flat stream field map. */
export interface BuiltGraphEvent<TPayload> {
  envelope: EventEnvelope<TPayload>;
  payload: TPayload;
}

/**
 * Flatten an envelope into the `XADD` field map required by contract §4:
 * seven mandatory fields, with `payload` serialized as a JSON string.
 */
export function envelopeToStreamFields(envelope: EventEnvelope<unknown>): Record<string, string> {
  return {
    eventId: envelope.eventId,
    eventType: envelope.eventType,
    version: String(envelope.version),
    occurredAt: envelope.occurredAt,
    requestId: envelope.requestId,
    producer: envelope.producer,
    payload: JSON.stringify(envelope.payload),
  };
}
