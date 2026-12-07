// QA (office-renderer US-001 AC2): the renderer draws everything in code — no image/font files in
// the source tree, and no code path that would load one (imports, Image(), <img>, CSS url()).
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const rendererRoot = resolve(import.meta.dirname, '../../src/renderer')

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
}

const files = walk(rendererRoot)

describe('renderer has no image assets (AC2)', () => {
  it('ships only code files', () => {
    expect(files.length).toBeGreaterThan(5)
    for (const file of files) {
      expect(relative(rendererRoot, file)).toMatch(/\.(tsx?|css|html)$/)
    }
  })

  it('never imports or constructs images, nor references url() / external resources', () => {
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      const name = relative(rendererRoot, file)
      expect(text, name).not.toMatch(
        /from\s+['"][^'"]+\.(png|jpe?g|gif|webp|bmp|svg|ico|woff2?)['"]/i
      )
      expect(text, name).not.toMatch(/new\s+Image\s*\(|createImageBitmap\s*\(|<img\b/)
      expect(text, name).not.toMatch(/url\(\s*['"]?(?!data:)[^)]/i)
      expect(text, name).not.toMatch(/https?:\/\/(?!127\.0\.0\.1|localhost)[a-z0-9.-]+\.[a-z]{2,}/i)
    }
  })
})
