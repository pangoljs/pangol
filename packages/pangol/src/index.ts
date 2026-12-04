/**
 * pangol — v0.1 work starts here. See docs/SPEC.md for what goes in this package
 * (route, t, t.model, t.money, load/owner, compiler, adapters, check, manifest, diff).
 */
export const version = '0.1.0-beta.0' // kept equal to package.json by test/smoke.test.ts
export { t, Schema, Model } from './schema.js'
export type { AnySchema, FileOptions, FileValue, Infer, ObjectOutput, Shape } from './schema.js'
export { money } from './money.js'
export type { Rounding } from './money.js'
export { defineAuth } from './auth.js'
export type { AuthDefinition, AuthRequest, CredentialSource, Register, RegisteredUser, User } from './auth.js'
export { route } from './route.js'
export { defineConfig } from './config.js'
export type { PangolConfig, Runtime, TrustProxy } from './config.js'
export { defineServices, startServer } from './services.js'
export type { RunningServer, ServicesDefinition, StartServerOptions, StoppableServer } from './services.js'
export { pangolExpress } from './express.js'
export type { ExpressMiddleware, ExpressNext, ExpressRequest } from './express.js'
export { createApp } from './runtime/app.js'
export type { App, AppOptions, RequestInfo, RouteKey } from './runtime/app.js'
export type { Auth, RouteDefinition, Created, NoContent, Failure, FailStatus } from './route.js'
