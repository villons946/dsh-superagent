import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))

const result = await build({
  absWorkingDir: here,
  entryPoints: ['src/index.ts'],
  outdir: 'lib',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: false,
  metafile: true,
  write: true,
  // 只有宿主能提供的包才 external；其余全部内联。
  external: ['@deepseek-ai/dsh-session'],
  logLevel: 'info',
})

const deps = [...new Set(Object.keys(result.metafile.inputs).filter(s => s.includes('node_modules/')).map(s => s.split('node_modules/').at(-1).split('/lib/')[0]))].sort()
if (deps.join(',') !== '@deepseek-ai/cosmokit,@deepseek-ai/schemastery') throw new Error('Review bundled licenses before release: '+deps.join(', '))
