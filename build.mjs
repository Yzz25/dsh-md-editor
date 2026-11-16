/**
 * Build the browser half into the bundle format the Web page's module loader
 * accepts: one `window.__ModuleLoader__.load({ id, factory(require) })` call
 * whose factory returns the plugin's module exports.
 *
 * React (and only React) stays external: the browser module table provides it,
 * and a second copy in this bundle would break hooks.
 */
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { nodeResolve } from '@rollup/plugin-node-resolve'
import commonjs from '@rollup/plugin-commonjs'
import { rollup } from 'rollup'

const here = new URL('.', import.meta.url)
const pkg = JSON.parse(await readFile(new URL('package.json', here), 'utf8'))
const styles = await readFile(new URL('styles.css', here), 'utf8')

/** Serve the stylesheet to the client modules as one string. */
const virtualStyles = {
  name: 'dsh-styles',
  resolveId(id) {
    return id === 'virtual:styles' ? '\0virtual:styles' : null
  },
  load(id) {
    return id === '\0virtual:styles' ? `export default ${JSON.stringify(styles)}` : null
  },
}

const bundle = await rollup({
  input: fileURLToPath(new URL('src/client/index.js', here)),
  external: (id) => id === 'react' || id === 'react-dom' || id.startsWith('react/') || id.startsWith('react-dom/'),
  plugins: [
    virtualStyles,
    nodeResolve({ browser: true, exportConditions: ['browser', 'import', 'default'] }),
    commonjs(),
  ],
  onwarn(warning, warn) {
    if (warning.code === 'CIRCULAR_DEPENDENCY' || warning.code === 'THIS_IS_UNDEFINED') return
    warn(warning)
  },
})

const { output } = await bundle.generate({ format: 'cjs', exports: 'named', generatedCode: 'es2015' })
await bundle.close()
const code = output
  .filter((chunk) => chunk.type === 'chunk')
  .map((chunk) => chunk.code)
  .join('\n')

if (/^\s*import\s/m.test(code)) {
  throw new Error('the generated bundle still contains an ESM import statement')
}

const wrapped = `window.__ModuleLoader__.load({id:${JSON.stringify(pkg.name)},factory:(require)=>{const module={exports:{}};const exports=module.exports;\n${code}\nreturn module.exports}})\n`
await writeFile(new URL('client.js', here), wrapped)
process.stdout.write(`built client.js: ${(wrapped.length / 1024).toFixed(1)} KiB\n`)
