# Changelog

## 0.1.0-beta.0

First beta release completing the v0.1 core feature set.

### Framework
- Typed API client (`pangol/client`): `createClient<Api>` and `ApiError` (zero server/Node dependencies; supports JSON and `FormData`/file uploads)
- Multipart & file upload schemas: `t.multipart({...})` and `t.file({ maxSize? })` integrated with the strict multipart parser, manifest, OpenAPI (`multipart/form-data`), and typed client (`Blob` / `FormData`)
- Project configuration & lifecycle: `defineConfig` (`runtime`, `port`, `hostname`, `basePath`, `cors`, `limits`, `trustProxy`), `defineServices` (`onStart`, `onShutdown`), and `startServer` with graceful SIGTERM/SIGINT shutdown (25s drain window)
- `basePath` routing support in `createApp` with canonical path startup validation
- `trustProxy` reverse-proxy client IP resolution (defaults to `false`; right-to-left `X-Forwarded-For` traversal only for configured trusted hops)
- Express adapter (`pangol/express`, `pangolExpress(app)`): mounts into Express apps and rejects already-parsed request bodies (`express.json()` ordering guard)
- Bun adapter (`pangol/bun`): registers routes on native `Bun.serve({ routes })` via `bunDispatchOf(app)` while preserving strict path/param checks and keeping `app.fetch` (Edge) unaffected

### CLI
- `pangol build`: generates `.pangol/routes.ts`, `.pangol/api.d.ts`, and `.pangol/server.ts`
- `pangol dev [port]` and `pangol serve [port]`: check, build, run, and watch `src/` (keeps the previous working server alive if a reload check fails)
- `pangol openapi`: OpenAPI 3.1.0 generation with structural OpenAPI 3.1.0 validation tests, validator-matched patterns, `x-pangol-*` extensions, `201` detection via `c.created`, and `multipart/form-data` support
- Cross-platform manifest hashing (CRLF-normalized) and Windows/POSIX CLI compatibility

### Not yet (v0.2+)
Magic-byte file type detection (`t.file({ types })`), Standard Schema adapters (Zod/Valibot/ArkType), distributed rate limiting, `scope` for list endpoints, `db pull` / `db diff`, multi-core benchmarks.

## 0.1.0-alpha.0

First public alpha. The API can still change before 0.1.0; see `docs/SPEC.md` for what is planned.

### Framework
- `route()` with full type inference (`c.params`, `c.query`, `c.body`, `c.user`, `c.resource`);
  every route declares `auth` and `response`, and record routes declare `owner` (404 when it fails)
- `t` schemas: string, id, uuid, email, int, number, bool, enum, array, object, empty, and `t.money`
  (bigint minor units inside, decimal string `"12.50"` on the wire, never a float) with `money`
  helpers that take an explicit rounding mode
- `t.model` with `pick`, `omit`, `partial` and `public`; a `.private()` field in a response is a type
  error and stops the app from starting
- `createApp({ auth, routes, cors })`: strict path and request parsing, auth (bearer or cookie, with
  cross-origin protection for cookies), CORS for listed origins only, rate limits, validation, load and
  owner, response filtering; every unsafe route definition stops the app at startup
- Adapters: `app.fetch` (any fetch runtime), `pangol/bun`, `pangol/node` (node:http, no fetch `Request`)

### CLI
- File-based routing (`src/routes/posts/[id].patch.ts`), `pangol check` (SPEC section 9),
  `pangol routes`, `pangol build` (writes `.pangol/routes.ts`)
- `pangol check --manifest` and `pangol diff main` / `a..b` / two files: security changes sorted by
  risk, Markdown for PR comments, `--fail-on high`
- `node --import pangol/register` to run a TypeScript app on Node 22.18+
