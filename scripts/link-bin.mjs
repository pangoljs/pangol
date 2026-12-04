import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

// Ensure pangol CLI binary is accessible in workspace .bin directories
// after packages/pangol is compiled, resolving pnpm cold-install linking issues.
const target = resolve('packages/pangol/dist/cli/main.js')
if (existsSync(target)) {
  try {
    chmodSync(target, 0o755)
  } catch {}
  const dirs = ['.', ...(existsSync('examples') ? readdirSync('examples').map((d) => `examples/${d}`) : [])]
  for (const dir of dirs) {
    const binDir = resolve(dir, 'node_modules/.bin')
    const binPath = resolve(binDir, 'pangol')
    try {
      mkdirSync(binDir, { recursive: true })
      if (process.platform === 'win32') {
        writeFileSync(`${binPath}.cmd`, `@echo off\r\nnode "${target}" %*\r\n`)
        writeFileSync(`${binPath}.ps1`, `node "${target}" @args\r\n`)
      } else {
        try {
          if (lstatSync(binPath)) unlinkSync(binPath)
        } catch {}
        symlinkSync(target, binPath)
      }
    } catch {}
  }
}
