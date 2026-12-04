import { defineConfig } from 'tsdown'

export default defineConfig({
  fixedExtension: true,
  entry: ['src-ts/**/*.ts', '!src-ts/socket/table.ts'],
  root: 'src-ts',
  unbundle: true,
  platform: 'node',
  target: 'node24',
  format: ['cjs'],
  clean: true,
  dts: false,
  minify: true,
  treeshake: true,
  outDir: 'assets',
  deps: { neverBundle: ['electron'] },
})
