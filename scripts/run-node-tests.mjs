import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

const [directory, suffix, ...options] = process.argv.slice(2)
const tests = readdirSync(directory, { withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith(suffix))
  .map(entry => join(directory, entry.name))
  .sort()

if (!tests.length) throw new Error('No test files found in ' + directory)

const result = spawnSync(process.execPath, ['--test', ...options, ...tests], { stdio: 'inherit' })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
