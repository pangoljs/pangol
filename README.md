<div align="center">
  <img src="docs/brand/pangol-logo.svg" alt="pangol" width="380" />
  <p><strong>The TypeScript backend framework you can let AI write.</strong><br/>
  Common vulnerabilities become build errors. Every risky change shows up in the PR.</p>

  <p>
    <a href="https://npmjs.com"><img src="https://shields.io" alt="npm version" /></a>
    <a href="https://github.com"><img src="https://shields.io" alt="MIT License" /></a>
    <img src="https://shields.io" alt="Status: Alpha" />
  </p>
</div>

---

**Status: alpha.** `npm install pangol@alpha` (or `npx create-pangol@latest`) gives you `0.1.0-alpha`. See [what works today](docs/HANDOFF.md), the [specification](docs/SPEC.md) and [proof-of-concept experiments](poc/).

## Proof-of-Concept & Benchmark Results

| PoC | Question | Result |
| :--- | :--- | :--- |
| **rpc** | Typed client without slowing the IDE? | At 2,000 routes: route autocomplete **0.53 s** vs 49.8 s for Hono RPC (**~94× faster**) |
| **runtime** | Close to Go without being tied to Bun? | 1 core: `GET /users/:id` **44k req/s** on Bun (Hono 22k, Elysia 41k, Go `net/http` 28k); Node **1.4×** Hono. |
| **strict** | Can strict parsing close known framework CVEs cheaply? | **13/13** CVE regression tests, ~24M fuzz inputs; overhead within noise on Node, up to 5.1% on Bun |
| **ai** | Can AI learn it from one page of docs? | 3 Claude models, **100%** of hidden tests; 1.4–3.3× less code than Hono. |
| **review** | Does the security diff catch vulnerable PRs? | **24/26** simulated vulnerable PRs blocked or flagged, 0 false 🔴 |

## Quick Start

```bash
npx create-pangol@latest
# หรือติดตั้งในโปรเจกต์เดิม
npm install pangol@alpha
```

## Why Pangol?

* **Secure by construction:** บังคับประกาศ `auth`, schema และ `owner` ถ้าขาดจะเป็น build error ทันที
* **Reviewable in seconds:** ตรวจสอบความเปลี่ยนแปลงด้านความปลอดภัยด้วย `pangol diff main..HEAD`
* **Fast & Portable:** คอมไพล์เป็นฟังก์ชันตรง ทำงานได้บน Node, Bun และ `fetch` runtimes

### ตัวอย่างโค้ดและการตรวจสอบผ่าน CLI

```ts
// src/routes/posts/[id].patch.ts
import { route, t } from 'pangol'
import { Post } from '../../models'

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

ตัวอย่างการรัน `pangol check` และ `pangol diff` เพื่อดักจับช่องโหว่และตรวจสอบ Pull Request:

```bash
\$ pangol check
✖ Error [MISSING_OWNER_CHECK]: Route accepts parameter `id` ...

\$ pangol diff main..HEAD
Security Audit Summary (3 routes changed):
  ⚠ MODIFIED  PATCH /posts/[id] - Response schema expanded
  ✖ HIGH RISK DELETE /users/[id] - Auth downgraded: 'admin' ➔ 'user'
  ✓ SAFE      GET /posts
```

## Repository Layout & Links

* **Packages & Examples:** `packages/pangol`, `packages/create-pangol`, `examples/`
* **Docs:** [Technical Specification (Thai)](docs/SPEC.md), [Handoff Status (Thai)](docs/HANDOFF.md), [Architecture Decisions](docs/DECISIONS.md)
* **Community:** [Contributing](CONTRIBUTING.md), [Security Policy](SECURITY.md), [MIT License](LICENSE)
