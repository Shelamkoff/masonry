import { cp, mkdir, rm } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const staged = process.argv[2] === '--output'
const dist = staged ? pathToFileURL(resolve(process.argv[3]) + sep) : new URL('../dist/', import.meta.url)
// An explicit output must be new. Only the standard dist can be cleared.
if (!staged) await rm(dist, { recursive: true, force: true })
await mkdir(dist)
await cp(new URL('../src/', import.meta.url), new URL('src/', dist), { recursive: true })
await cp(new URL('../styles/', import.meta.url), new URL('styles/', dist), { recursive: true })
