<div align="center">
  <img src="docs/brand/pangol-logo.svg" alt="pangol" width="380" />
  <p><strong>The TypeScript backend framework you can let AI write.</strong><br/>
  Common vulnerabilities become build errors. Every risky change shows up in the PR.</p>

  <p>
    <a href="https://www.npmjs.com/package/pangol"><strong>npm: 0.3.0</strong></a> •
    <a href="LICENSE"><strong>MIT License</strong></a> •
    <strong>v0.3 AI-Native &amp; Edge</strong>
  </p>

</div>

---

**Version: `0.3.0`.** `npm install pangol` (or `npx create-pangol@latest`) includes v0.1 Core, v0.2 Production Readiness, and v0.3 AI-Native & Edge. See [current status](docs/HANDOFF.md), the [specification](docs/SPEC.md), [architecture decisions](docs/DECISIONS.md), [AI single-page docs (`llms.txt`)](llms.txt), and [proof-of-concept experiments](poc/).

## Benchmarks & Proof-of-Concept Results

### Implementation Benchmarks (`bench/`)

1 core per server, full auth + permission + param validation + load + owner check + response filtering (`GET /users/:id`), measured in [`bench/README.md`](bench/README.md):

| Runtime | Framework | `/health` | `GET /users/:id` | `POST /users` | p99 GET | RSS |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| **Bun 1.3** | **pangol** | **165,918 req/s** | **132,069 req/s** | **103,052 req/s** | 0.85 ms | 61 MB |
| Bun 1.3 | Hono | 146,352 req/s | 115,611 req/s | 102,349 req/s | 0.87 ms | 65 MB |
| Bun 1.3 | Elysia | 217,151 req/s | 163,039 req/s | 106,193 req/s | 0.72 ms | 66 MB |
| **Node 22** | **pangol** | **105,279 req/s** | **90,582 req/s** | **69,741 req/s** | 1.15 ms | 98 MB |
| Node 22 | Hono | 104,930 req/s | 86,907 req/s | 68,506 req/s | 1.76 ms | 101 MB |

*Note: `pangol` includes 3 security headers on every response and raw URL strict path validation.*

### Early PoC Validation (`poc/`)

| PoC | Question | Result |
| :--- | :--- | :--- |
| **rpc** | Typed client without slowing the IDE? | At 2,000 routes: route autocomplete **0.53 s** vs 49.8 s for Hono RPC (**~94× faster**) |
| **strict** | Can strict parsing close known framework CVEs cheaply? | **13/13** CVE regression tests, ~24M fuzz inputs; overhead within noise on Node, up to 5.1% on Bun |
| **ai** | Can AI learn it from one page of docs? | 3 Claude models, **100%** of hidden tests; 1.4–3.3× less code than Hono |
| **review** | Does the security diff catch vulnerable PRs? | **24/26** simulated vulnerable PRs blocked or flagged, 0 false 🔴 |

## Quick Start

```bash
npx create-pangol@latest
# or install in an existing project
npm install pangol@beta
```

## Why Pangol?

* **Secure by construction:** Every route must declare `auth`, input/output schemas, and an `owner` rule when acting on `:id` params—missing any of these fails `pangol check` and app startup.
* **Reviewable in seconds:** Inspect security-relevant PR changes with `pangol diff main..HEAD` (auth downgrades, owner changes, newly exposed fields).
* **Fast & Portable:** Compiles schemas ahead-of-time with zero runtime dependencies. Runs on Node, Bun, Cloudflare Workers (`pangol/workers`), any `fetch` runtime, or inside Express (`pangol/express`), with OpenAPI 3.1, typed client (`pangol/client`), TanStack Query helpers (`pangol/query`), OpenTelemetry (`pangol/otel`), and opt-in MCP (`pangol/mcp`).

### Example Route & CLI Checks

```ts
// src/routes/posts/[id].patch.ts
import { route, t } from 'pangol'
import { Post } from '../../models.js'

export default route({
  auth: 'user',
  params: t.object({ id: t.id() }),
  load: (c) => db.posts.get(c.params.id),
  owner: (c, post) => post.authorId === c.user.id,
  body: Post.pick('title', 'body').partial(),
  response: Post.public(),
  handler: (c) => db.posts.update(c.resource.id, c.body),
})
```

Run `pangol check` and `pangol diff` to catch missing checks and audit pull requests:

```bash
$ pangol check
✖ src/routes/posts/[id].patch.ts
  PATCH /posts/:id acts on a specific record (:id) but has no `owner` rule.

$ pangol diff main..HEAD
🔴 1 need review · 🟡 1 to look at · ✓ 1 new route(s) · ℹ 0 info
```

## Repository Layout & Links

* **Packages & Examples:** `packages/pangol`, `packages/create-pangol`, `examples/`
* **Docs:** [Technical Specification (Thai)](docs/SPEC.md), [Handoff Status (Thai)](docs/HANDOFF.md), [Architecture Decisions](docs/DECISIONS.md)
* **Community:** [Contributing](CONTRIBUTING.md), [Security Policy](SECURITY.md), [MIT License](LICENSE)
