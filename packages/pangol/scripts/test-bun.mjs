import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const vitest = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url))
const res = spawnSync('bun', ['--bun', vitest, 'run'], {
  stdio: 'inherit',
  env: { ...process.env, PANGOL_TEST_RUNTIME: 'bun' },
})
process.exit(res.status ?? 1)
