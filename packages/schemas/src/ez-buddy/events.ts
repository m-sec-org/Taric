import type { JsonObject } from "../types.js";

/** 与 EZ-Buddy P0-A `DomainEvent` 7 字段完全一致：消费者按 sequence 水位 + idempotencyKey 幂等推进。 */
export type EbDomainEvent = { tenantId: string; domain: string; entityId: string; revision: number; sequence: number; idempotencyKey: string; payload: JsonObject };
export type EbDomainEventPageRequest = { engagementId: string; afterSequence: number; limit?: number };
export type EbDomainEventPageResult = { events: EbDomainEvent[]; nextAfterSequence: number };
