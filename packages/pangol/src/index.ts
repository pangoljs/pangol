/**
 * pangol — v0.1 work starts here. See docs/SPEC.md for what goes in this package
 * (route, t, t.model, t.money, load/owner, compiler, adapters, check, manifest, diff).
 */
export const version = '0.3.0' // kept equal to package.json by test/smoke.test.ts
export { t, Schema, Model } from './schema.js'
export type { AnySchema, DbColumnMeta, DbModelMeta, FileOptions, FileValue, Infer, ObjectOutput, PaginationOptions, Shape, SseEvent } from './schema.js'
export { detectMime, matchesAllowedMime, peekStream } from './core/magic.js'
export { verifyWebhookHmac } from './core/webhook.js'
export type { VerifyWebhookOptions } from './core/webhook.js'
export { REDACTED, redactErrorText, redactForLog, redactHeaders } from './core/redact.js'
export { createMemoryRateLimitStore } from './runtime/ratelimit.js'
export type { RateLimitStore } from './runtime/ratelimit.js'
export { createMemoryIdempotencyStore } from './runtime/idempotency.js'
export type { IdempotencyRecord, IdempotencyStore } from './runtime/idempotency.js'
export { money } from './money.js'
export type { Rounding } from './money.js'
export { defineAuth, issueAgentToken, verifyAgentToken } from './auth.js'
export type { AuthDefinition, AuthRequest, CredentialSource, IssueAgentTokenOptions, Register, RegisteredUser, User } from './auth.js'
export { route } from './route.js'
export { defineConfig } from './config.js'
export type { PangolConfig, Runtime, TrustProxy } from './config.js'
export { defineServices, startServer } from './services.js'
export type { RunningServer, ServicesDefinition, StartServerOptions, StoppableServer } from './services.js'
export { pangolExpress } from './express.js'
export type { ExpressMiddleware, ExpressNext, ExpressRequest } from './express.js'
export { createApp } from './runtime/app.js'
export type { App, AppOptions, RequestInfo, RouteKey } from './runtime/app.js'
export type { Auth, Created, FailStatus, Failure, IdempotencyOption, McpOption, NoContent, RouteDefinition, SseStream } from './route.js'
