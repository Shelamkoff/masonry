import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, resolve } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium, firefox, webkit } from 'playwright'

const browsers = { chromium, firefox, webkit }
const names = (process.env.MASONRY_BROWSERS ?? 'chromium,firefox,webkit').split(',')
const root = fileURLToPath(new URL('../', import.meta.url))
// A workspace may hoist these modules outside the demo server root. Serve
// only the fixture imports in Playwright. Normal npm installs use the server.
const linkedModules = new Map()
for (const [name, files] of [
  ['@shelamkoff/event-bus', ['dist/index.js', 'dist/src/EventBus.js']],
  ['@shelamkoff/infinite-scroll', ['dist/src/index.js', 'dist/src/InfiniteScroll.js']],
]) {
  const manifest = import.meta.resolve(name + '/package.json')
  const base = '/node_modules/' + name + '/'
  if (manifest === new URL('..' + base + 'package.json', import.meta.url).href) continue
  for (const file of files) {
    linkedModules.set(base + file, fileURLToPath(new URL(file, manifest)))
  }
}

// Use a real same-origin HTTP response for the font gate, not Playwright's
// request interception. The browser sees exactly the normal fixture and
// modules, while only the synthetic font stays pending until release.
const syntheticFont = Buffer.from('AAEAAAAKAIAAAwAgT1MvMkUARr8AAAEoAAAAYGNtYXAAdQBbAAABlAAAADxnbHlmO307ewAAAdgAAAA0aGVhZDNBsy4AAACsAAAANmhoZWEImgWuAAAA5AAAACRobXR4DqYAZAAAAYgAAAAMbG9jYQAaACcAAAHQAAAACG1heHAABQAGAAABCAAAACBuYW1lyTXftAAAAgwAAAHXcG9zdAApAAMAAAPkAAAAKAABAAAAAQAAe7Rh6F8PPPUAAwPoAAAAAOdZt8kAAAAA51m3yQAyAAAFRgK8AAAAAwACAAAAAAAAAAEAAAMg/zgAAAXcADIAlgVGAAEAAAAAAAAAAAAAAAAAAAADAAEAAAADAAQAAQAAAAAAAgAAAAAAAAAAAAAAAAAAAAAAAwTiAZAABQAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAPz8/PwAAACAAQQMg/zgAAAMgAMgAAAAAAAAAAAAAAAAAAAAgAAAF3AAyBdwAMgLuAAAAAAACAAAAAwAAABQAAwABAAAAFAAEACgAAAAGAAQAAQACACAAQf//AAAAIABB////4v/AAAEAAAAAAAAAAAANABoAGgABADIAAAVGArwAAwAAMyERITIFFPrsArwAAAEAMgAABUYCvAADAAAzIREhMgUU+uwCvAAAAAAKAH4AAQAAAAAAAQAYAAAAAQAAAAAAAgAHABgAAQAAAAAAAwAWAB8AAQAAAAAABAAgADUAAQAAAAAABgAeAFUAAwABBAkAAQAwAHMAAwABBAkAAgAOAKMAAwABBAkAAwAsALEAAwABBAkABABAAN0AAwABBAkABgA8AR1BdWRpdCBTeW50aGV0aWMgR2VvbWV0cnlSZWd1bGFyQXVkaXRTeW50aGV0aWNHZW9tZXRyeUF1ZGl0IFN5bnRoZXRpYyBHZW9tZXRyeSBSZWd1bGFyQXVkaXRTeW50aGV0aWNHZW9tZXRyeS1SZWd1bGFyAEEAdQBkAGkAdAAgAFMAeQBuAHQAaABlAHQAaQBjACAARwBlAG8AbQBlAHQAcgB5AFIAZQBnAHUAbABhAHIAQQB1AGQAaQB0AFMAeQBuAHQAaABlAHQAaQBjAEcAZQBvAG0AZQB0AHIAeQBBAHUAZABpAHQAIABTAHkAbgB0AGgAZQB0AGkAYwAgAEcAZQBvAG0AZQB0AHIAeQAgAFIAZQBnAHUAbABhAHIAQQB1AGQAaQB0AFMAeQBuAHQAaABlAHQAaQBjAEcAZQBvAG0AZQB0AHIAeQAtAFIAZQBnAHUAbABhAHIAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAwAAACQAAw==', 'base64')
async function createFontFixture(font, { holdImage = false } = {}) {
  const paths = [
    '/browser-tests/fixture.html', '/browser-tests/fixture.js', '/styles/masonry.css',
    '/src/index.js', '/src/Masonry.js', '/src/LayoutEngine.js', '/src/ContentLoader.js', '/src/utils.js',
    '/node_modules/@shelamkoff/event-bus/dist/index.js', '/node_modules/@shelamkoff/event-bus/dist/src/EventBus.js',
    '/node_modules/@shelamkoff/infinite-scroll/dist/src/index.js', '/node_modules/@shelamkoff/infinite-scroll/dist/src/InfiniteScroll.js',
  ]
  const content = new Map(await Promise.all(paths.map(async path => [path, {
    body: await readFile(linkedModules.get(path) ?? resolve(root, `.${path}`)),
    type: path.endsWith('.html') ? 'text/html' : path.endsWith('.css') ? 'text/css' : 'text/javascript',
  }])))
  let requested, release
  const fontRequested = new Promise(resolve => { requested = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const responseState = { requested: 0, released: false, headersSent: false, ended: false, disconnected: false }
  let imageRequest, releaseImage
  const imageRequested = new Promise(resolve => { imageRequest = resolve })
  const imageGate = new Promise(resolve => { releaseImage = resolve })
  const server = createServer((request, response) => {
    if (holdImage && request.url === '/audit-image.svg') {
      imageRequest()
      void imageGate.then(() => {
        if (response.destroyed) return
        const image = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"/>'
        response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Content-Length': Buffer.byteLength(image), 'Cache-Control': 'no-store' })
        response.end(image)
      })
      return
    }
    if (request.url === '/audit-synthetic.ttf') {
      responseState.requested++
      response.on('close', () => { if (!response.writableEnded) responseState.disconnected = true })
      requested()
      void gate.then(() => {
        if (response.destroyed) return
        response.writeHead(200, { 'Content-Type': 'font/ttf', 'Content-Length': font.length, 'Cache-Control': 'no-store' })
        responseState.headersSent = response.headersSent
        response.end(font, () => { responseState.ended = true })
      })
      return
    }
    const route = content.get(request.url)
    response.writeHead(route ? 200 : 404, { 'Content-Type': route?.type ?? 'text/plain', 'Cache-Control': 'no-store' })
    response.end(route?.body ?? 'Not found')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: `http://127.0.0.1:${server.address().port}/browser-tests/fixture.html`,
    fontRequested, responseState,
    imageRequested, releaseImage,
    release() { responseState.released = true; release() },
    async close() {
      release()
      releaseImage()
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    },
  }
}

let server
let url

before(async () => {
  server = spawn(process.execPath, ['scripts/dev-server.mjs', '/browser-tests/fixture.html'], {
    cwd: root,
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  url = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Browser fixture server did not start: ${output}`)), 10_000)
    server.on('error', reject)
    server.stderr.on('data', data => { output += data })
    server.once('exit', code => { clearTimeout(timeout); reject(new Error(`Fixture server exited ${code}: ${output}`)) })
    server.stdout.on('data', data => {
      output += data
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+\/browser-tests\/fixture\.html/)
      if (match) { clearTimeout(timeout); resolve(match[0]) }
    })
  })
})

after(async () => {
  if (server && server.exitCode === null) {
    const exited = once(server, 'exit')
    server.kill('SIGTERM')
    await exited
  }
})

for (const name of names) {
  if (!browsers[name]) throw new Error(`Unknown browser: ${name}`)
  describe(name, () => {
    let browser
    let launchOptions

    before(async () => {
      const options = { headless: true }
      if (name === 'chromium' && process.env.MASONRY_CHROMIUM_EXECUTABLE) {
        options.executablePath = process.env.MASONRY_CHROMIUM_EXECUTABLE
        options.args = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
      }
      if (name === 'firefox' && process.env.MASONRY_FIREFOX_DISABLE_SANDBOX === '1') {
        options.env = { ...process.env, MOZ_DISABLE_CONTENT_SANDBOX: '1' }
      }
      if (name === 'webkit' && process.env.MASONRY_WEBKIT_EXECUTABLE) {
        options.executablePath = process.env.MASONRY_WEBKIT_EXECUTABLE
        const bin = dirname(options.executablePath)
        options.env = {
          ...process.env,
          WEBKIT_EXEC_PATH: bin,
          WEBKIT_INJECTED_BUNDLE_PATH: resolve(bin, '../lib'),
          WEBKIT_INSPECTOR_RESOURCES_PATH: resolve(bin, '../share'),
          LD_LIBRARY_PATH: process.env.MASONRY_WEBKIT_LIBRARY_PATH ?? process.env.LD_LIBRARY_PATH ?? '',
        }
      }
      launchOptions = options
      browser = await browsers[name].launch(options)
      console.log(`Browser under test: ${name} ${browser.version()}`)
    })
    after(async () => { await browser?.close() })

    async function check(run, instance = browser, fixtureUrl = url) {
      const page = await instance.newPage({ viewport: { width: 1100, height: 800 } })
      const errors = []
      page.on('pageerror', error => errors.push(error.message))
      try {
        for (const [pathname, path] of linkedModules) {
          await page.route(new URL(pathname, fixtureUrl).href, route =>
            route.fulfill({ path, contentType: 'text/javascript; charset=utf-8' }))
        }
        await page.goto(fixtureUrl)
        await page.waitForFunction(() => typeof globalThis.Masonry === 'function')
        await run(page)
        assert.deepEqual(errors, [], 'Browser must not raise uncaught errors')
        assert.deepEqual(await page.evaluate(() => globalThis.policyViolations), [])
      } finally {
        await page.close()
      }
    }

    test('explicit null numeric options reject before native host changes, and valid defaults remain usable', async () => {
      await check(async page => {
        const result = await page.evaluate(async () => {
          const fields = ['gap', 'transitionDuration', 'fadeInDuration', 'infiniteScrollThreshold', 'contentLoadTimeout']
          const invalid = []
          for (const field of ['columnWidth', ...fields]) {
            const host = document.createElement('section')
            host.style.cssText = 'width:320px;height:7px;position:static'
            host.className = 'existing-host'
            const child = host.appendChild(document.createElement('article'))
            document.body.append(host)
            const original = host.style.cssText
            let grid, error
            try { grid = new Masonry(host, { columnWidth: 100, [field]: null }) }
            catch (reason) { error = { name: reason.name, message: reason.message } }
            invalid.push({ field, error, untouched: host.style.cssText === original && host.className === 'existing-host' &&
              host.children.length === 1 && child.parentElement === host })
            grid?.destroy()
            host.remove()
          }
          const valid = []
          for (const value of [undefined, 0, 10]) {
            const host = document.createElement('section')
            host.style.width = '320px'
            document.body.append(host)
            const options = { columnWidth: 100, layoutMode: null, autoColSpan: null, transitionEasing: null }
            const reads = fields.map(() => 0)
            for (const [index, field] of fields.entries()) {
              Object.defineProperty(options, field, { get() { reads[index]++; return value } })
            }
            const grid = new Masonry(host, options)
            try {
              await grid.append(['a', 'b', 'c'].map(id => ({ id, element: document.createElement('article'), height: 20, colSpan: 1 })))
              const first = host.children[0].getBoundingClientRect()
              const second = host.children[1].getBoundingClientRect()
              valid.push({ value: value ?? 'omitted', reads, count: grid.getColumnCount(), distance: second.left - first.left })
            } finally { grid.destroy(); host.remove() }
          }
          return { invalid, valid }
        })
        for (const item of result.invalid) {
          assert.equal(item.error?.name, 'RangeError', item.field)
          assert.match(item.error.message, new RegExp(item.field))
          assert.equal(item.untouched, true, item.field)
        }
        for (const item of result.valid) {
          assert.deepEqual(item.reads, [1, 1, 1, 1, 1])
          assert.equal(item.count, item.value === 'omitted' ? 2 : 3)
          const expected = item.value === 'omitted' ? 168 : item.value === 0 ? 320 / 3 : 110
          assert.ok(Math.abs(item.distance - expected) < 0.05, JSON.stringify(item))
        }
      })
    })

    test('string selectors stay in the global document; element references target the iframe', async () => {
      await check(async page => {
        const result = await page.evaluate(async () => {
          const parentHost = document.body.appendChild(document.createElement('section'))
          parentHost.className = 'matching-grid'
          const frame = document.body.appendChild(document.createElement('iframe'))
          const owner = frame.contentDocument
          const frameHost = owner.body.appendChild(owner.createElement('section'))
          frameHost.className = 'matching-grid'
          const parentGrid = new Masonry('.matching-grid', { columnWidth: 100 })
          const frameGrid = new Masonry(owner.querySelector('.matching-grid'), { columnWidth: 100 })
          try {
            const first = document.createElement('article')
            const second = document.createElement('article')
            await parentGrid.append([{ id: 'one', element: first, height: 20, colSpan: 1 }])
            await frameGrid.append([{ id: 'two', element: second, height: 20, colSpan: 1 }])
            return [parentHost.contains(first), frameHost.contains(second), second.ownerDocument === owner]
          } finally {
            frameGrid.destroy()
            parentGrid.destroy()
            frame.remove()
            parentHost.remove()
          }
        })
        assert.deepEqual(result, [true, true, true])
      })
    })

    test('owns layout, cards and teardown in an iframe container', async () => {
      await check(async page => {
        const observation = await page.evaluate(async () => {
          const frame = document.createElement('iframe')
          document.body.append(frame)
          const owner = frame.contentDocument
          const view = frame.contentWindow
          const container = owner.createElement('section')
          container.style.cssText = 'width: 460px; height: 7px; position: static'
          owner.body.append(container)
          const first = owner.createElement('article')
          const second = owner.createElement('article')
          first.textContent = 'First'
          second.textContent = 'Second'
          let grid
          try {
            grid = new Masonry(container, { columnWidth: 200, gap: 12 })
            await grid.append([
              { id: 'first', element: first, height: 30, colSpan: 1 },
              { id: 'second', element: second, height: 45, colSpan: 1 },
            ])
            const laidOut = {
              columns: grid.getColumnCount(),
              ids: grid.getItems().map(item => item.id),
              wrappersInOwnerRealm: [...container.children].every(node => node instanceof view.HTMLElement),
              height: container.style.height,
              mounted: container.classList.contains('masonry-container'),
            }
            grid.destroy()
            return {
              ...laidOut,
              originalCards: container.children[0] === first && container.children[1] === second,
              restoredHeight: container.style.height,
              restoredPosition: container.style.position,
              removedContainerClass: !container.classList.contains('masonry-container'),
            }
          } finally {
            grid?.destroy()
            frame.remove()
          }
        })
        assert.deepEqual(observation, {
          columns: 2,
          ids: ['first', 'second'],
          wrappersInOwnerRealm: true,
          height: '45px',
          mounted: true,
          originalCards: true,
          restoredHeight: '7px',
          restoredPosition: 'static',
          removedContainerClass: true,
        })
      })
    })



    test('same-instance nested items reject before reparenting in light and shadow DOM', async () => {
      await check(async page => {
        const results = await page.evaluate(async () => {
          const rows = []
          for (const mode of ['light', 'open', 'closed']) {
            for (const order of ['host-first', 'child-first', 'existing-host']) {
              const container = document.body.appendChild(document.createElement('section'))
              container.style.width = '320px'
              const source = document.body.appendChild(document.createElement('section'))
              const host = source.appendChild(document.createElement('article'))
              const root = mode === 'light' ? host : host.attachShadow({ mode })
              const child = root.appendChild(document.createElement('article'))
              const grid = new Masonry(container, { columnWidth: 100, gap: 0, autoColSpan: false })
              const data = (id, element) => ({ id, element, height: 20, colSpan: 1 })
              const outer = data('host', host), inner = data('child', child)
              try {
                if (order === 'existing-host') await grid.append([outer])
                const before = host.parentNode
                const batch = order === 'existing-host' ? [inner] :
                  order === 'host-first' ? [outer, inner] : [inner, outer]
                let error, synchronous = false
                try {
                  let operation
                  try { operation = grid.append(batch) }
                  catch (cause) { synchronous = true; throw cause }
                  await operation
                } catch (cause) { error = [cause.name, cause.message] }
                const retained = grid.getItems().map(item => item.id)
                const original = host.parentNode === before && child.parentNode === root
                // A disjoint card can still be appended after the rejection.
                const next = document.createElement('article')
                await grid.append([data('next', next)])
                rows.push({ mode, order, error, synchronous, original, retained,
                  wrappers: container.querySelectorAll(':scope > .masonry-item').length,
                  ids: grid.getItems().map(item => item.id) })
              } finally { grid.destroy(); source.remove(); container.remove() }
            }
          }
          return rows
        })
        for (const row of results) {
          const retained = row.order === 'existing-host' ? ['host'] : []
          assert.deepEqual(row, { mode: row.mode, order: row.order,
            error: ['TypeError', 'Masonry items cannot contain nested item elements'], synchronous: true,
            original: true, retained, wrappers: retained.length + 1, ids: [...retained, 'next'] },
          row.mode + ' / ' + row.order)
        }
      })
    })


    test('a custom element reaction cannot nest the next item and have the batch move it anyway', async () => {
      await check(async page => {
        const rows = await page.evaluate(async () => {
          customElements.define('grid-preflight-card', class extends HTMLElement {
            connectedCallback() {
              if (this.parentElement?.classList.contains('masonry-item')) this.gridConnections = (this.gridConnections ?? 0) + 1
              this.onConnect?.()
            }
            disconnectedCallback() { this.onDisconnect?.() }
          })
          const rows = []
          const data = (id, element) => ({ id, element, height: 20, colSpan: 1 })
          for (const mode of ['light', 'open', 'closed']) for (const direction of ['later-child', 'later-host', 'existing-host']) {
            const container = document.body.appendChild(document.createElement('section'))
            container.style.cssText = 'width:320px;height:7px;position:static'
            const source = document.body.appendChild(document.createElement('section'))
            const grid = new Masonry(container, { columnWidth: 100, gap: 0, autoColSpan: false })
            const make = () => source.appendChild(document.createElement('grid-preflight-card'))
            const trigger = make(), later = make()
            const existing = direction === 'existing-host' ? make() : null
            const host = direction === 'later-host' ? later : existing ?? trigger
            const root = mode === 'light' ? host : host.attachShadow({ mode })
            let fired = false
            try {
              if (existing) await grid.append([data('existing', existing)])
              const react = () => {
                if (fired) return
                fired = true
                root.appendChild(direction === 'later-host' ? trigger : later)
              }
              if (direction === 'later-host') trigger.onConnect = react
              else trigger.onDisconnect = react
              let error
              try { await grid.append([data('trigger', trigger), data('later', later)]) }
              catch (cause) { error = [cause.name, cause.message] }
              const ids = grid.getItems().map(item => item.id)
              const directLaterConnections = later.gridConnections ?? 0
              const nested = (direction === 'later-host' ? trigger : later).parentNode === root
              const triggerRestored = direction === 'later-host' ? trigger.parentNode === root : trigger.parentNode === source
              const laterUnmoved = direction === 'later-host' ? later.parentNode === source : later.parentNode === root
              const wrappers = container.querySelectorAll(':scope > .masonry-item').length
              // The host's placement remains intact. Retry with intentionally
              // disjoint cards after the rejected batch releases its reservations.
              trigger.onConnect = trigger.onDisconnect = undefined
              source.append(trigger, later)
              const retry = error !== undefined
              if (retry) await grid.append([data('trigger', trigger), data('later', later)])
              rows.push({ mode, direction, fired, error, ids, directLaterConnections,
                nested, triggerRestored, laterUnmoved, wrappers, retry,
                final: grid.getItems().map(item => item.id) })
            } finally { grid.destroy(); source.remove(); container.remove() }
          }
          return rows
        })
        for (const row of rows) {
          const retained = row.direction === 'existing-host' ? ['existing'] : []
          assert.deepEqual(row, { mode: row.mode, direction: row.direction, fired: true,
            error: ['TypeError', 'Masonry items cannot contain nested item elements'],
            ids: retained, directLaterConnections: 0, nested: true, triggerRestored: true,
            laterUnmoved: true, wrappers: retained.length, retry: true,
            final: [...retained, 'trigger', 'later'] }, row.mode + ' / ' + row.direction)
        }
      })
    })

    test('container shadow-host ancestors reject without disconnecting the caller element', async () => {
      await check(async page => {
        const rows = await page.evaluate(async () => {
          customElements.define('grid-ancestor-owner', class extends HTMLElement {
            connectedCallback() { this.connections = (this.connections ?? 0) + 1 }
            disconnectedCallback() { this.disconnections = (this.disconnections ?? 0) + 1 }
          })
          const rows = []
          for (const mode of ['light', 'open', 'closed']) {
            const host = document.body.appendChild(document.createElement('grid-ancestor-owner'))
            const root = mode === 'light' ? host : host.attachShadow({ mode })
            const container = root.appendChild(document.createElement('section'))
            container.style.width = '320px'
            const grid = new Masonry(container, { columnWidth: 100, gap: 0, autoColSpan: false })
            try {
              let error, synchronous = false
              try {
                let operation
                try { operation = grid.append([{ id: 'ancestor', element: host, height: 20, colSpan: 1 }]) }
                catch (cause) { synchronous = true; throw cause }
                await operation
              } catch (cause) { error = [cause.name, cause.message] }
              rows.push({ mode, error, synchronous, connected: host.isConnected, connections: host.connections,
                disconnections: host.disconnections ?? 0, original: container.parentNode === root,
                count: grid.getItems().length, wrappers: container.children.length })
            } finally { grid.destroy(); host.remove() }
          }
          return rows
        })
        for (const row of rows) assert.deepEqual(row, { mode: row.mode,
          error: ['TypeError', 'Masonry items cannot be the container or its ancestors'], synchronous: true,
          connected: true, connections: 1, disconnections: 0, original: true, count: 0, wrappers: 0 })
      })
    })

    test('independent grids may still own their own light and shadow nested items', async () => {
      await check(async page => {
        const rows = await page.evaluate(async () => {
          const rows = []
          for (const mode of ['light', 'open', 'closed']) {
            const container = document.body.appendChild(document.createElement('section'))
            container.style.width = '320px'
            const host = document.createElement('article')
            const root = mode === 'light' ? host : host.attachShadow({ mode })
            const innerContainer = root.appendChild(document.createElement('section'))
            innerContainer.style.width = '100px'
            const card = document.createElement('article')
            const outer = new Masonry(container, { columnWidth: 100, gap: 0, autoColSpan: false })
            let inner
            try {
              await outer.append([{ id: 'outer', element: host, height: 40, colSpan: 1 }])
              inner = new Masonry(innerContainer, { columnWidth: 100, gap: 0, autoColSpan: false })
              await inner.append([{ id: 'inner', element: card, height: 20, colSpan: 1 }])
              rows.push({ mode, outer: outer.getItems().map(item => item.id),
                inner: inner.getItems().map(item => item.id), preserved: innerContainer.parentNode === root,
                mounted: card.parentNode?.parentNode === innerContainer })
            } finally { inner?.destroy(); outer.destroy(); container.remove() }
          }
          return rows
        })
        assert.deepEqual(rows, ['light', 'open', 'closed'].map(mode => ({
          mode, outer: ['outer'], inner: ['inner'], preserved: true, mounted: true,
        })))
      })
    })

    test('all layout modes keep mixed-height cards inside the grid without overlap', async () => {
      await check(async page => {
        const failures = await page.evaluate(async () => {
          const failures = []
          for (const layoutMode of ['masonry', 'row', 'column']) {
            for (const width of [320, 620, 1010]) {
              const container = document.createElement('section')
              container.style.width = `${width}px`
              document.body.appendChild(container)
              const grid = new Masonry(container, { columnWidth: 200, gap: 10, layoutMode })
              await grid.append(Array.from({ length: 30 }, (_, index) => {
                const element = document.createElement('article')
                element.style.height = `${30 + (index * 47) % 140}px`
                return { id: String(index), element, colSpan: index % 5 === 0 ? 2 : 1 }
              }))
              const bounds = container.getBoundingClientRect()
              const boxes = [...container.children].map(element => element.getBoundingClientRect())
              for (let i = 0; i < boxes.length; i += 1) {
                const box = boxes[i]
                if (box.left < bounds.left - 0.1 || box.right > bounds.right + 0.1 || box.bottom > bounds.bottom + 0.1) {
                  failures.push(`${layoutMode}/${width}: outside bounds at ${i}`)
                }
                for (let j = i + 1; j < boxes.length; j += 1) {
                  const other = boxes[j]
                  if (Math.min(box.right, other.right) - Math.max(box.left, other.left) > 0.1
                    && Math.min(box.bottom, other.bottom) - Math.max(box.top, other.top) > 0.1) {
                    failures.push(`${layoutMode}/${width}: overlap ${i}/${j}`)
                  }
                }
              }
              grid.destroy()
              container.remove()
            }
          }
          return failures
        })
        assert.deepEqual(failures, [])
      })
    })

    test('fractional gaps retain every column that fits without crossing the minimum width', async () => {
      await check(async page => {
        const failures = await page.evaluate(async () => {
          const failures = []
          for (const layoutMode of ['masonry', 'row', 'column']) {
            for (const [width, expectedColumns] of [[301, 6], [300.9, 5]]) {
              const container = document.createElement('section')
              container.style.width = `${width}px`
              document.body.appendChild(container)
              const grid = new Masonry(container, { columnWidth: 50, gap: 0.2, layoutMode })
              try {
                await grid.append(Array.from({ length: 6 }, (_, index) => {
                  const element = document.createElement('article')
                  element.style.height = '20px'
                  return { id: String(index), element, height: 20, colSpan: 1 }
                }))
                if (grid.getColumnCount() !== expectedColumns) {
                  failures.push(`${layoutMode}/${width}: expected ${expectedColumns} columns, got ${grid.getColumnCount()}`)
                }
                const bounds = container.getBoundingClientRect()
                for (const wrapper of container.children) {
                  const box = wrapper.getBoundingClientRect()
                  if (box.width < 49.99 || box.right > bounds.right + 0.03
                    || box.bottom > bounds.bottom + 0.03) {
                    failures.push(`${layoutMode}/${width}: invalid item bounds`)
                  }
                }
              } finally {
                grid.destroy()
                container.remove()
              }
            }
          }
          return failures
        })
        assert.deepEqual(failures, [])
      })
    })

    async function checkFractionalResize({ allowMissingObservation }) {
      await check(async page => {
        const result = await page.evaluate(async () => {
          const container = document.createElement('section')
          container.style.width = '200px'
          document.body.appendChild(container)
          const grid = new Masonry(container, {
            columnWidth: 200, gap: 0, autoColSpan: false, transitionDuration: 0, fadeInDuration: 0,
          })
          const first = document.createElement('article')
          const second = document.createElement('article')
          first.style.height = '10.2px'
          second.style.height = '20.4px'
          let layouts = 0
          grid.on('layout:complete', () => layouts++)
          const snapshot = () => {
            const a = first.parentElement.getBoundingClientRect()
            const b = second.parentElement.getBoundingClientRect()
            return { firstHeight: a.height, secondHeight: b.height, offset: b.top - a.top,
              extent: container.getBoundingClientRect().height, roundedHeight: first.parentElement.offsetHeight,
              layouts }
          }
          const observed = { borderBox: [], contentBox: [] }
          const observers = Object.keys(observed).map(box => new ResizeObserver(entries => {
            for (const entry of entries) observed[box].push({
              height: entry.contentRect.height,
              borderBox: entry.borderBoxSize?.[0]?.blockSize,
              cssHeight: getComputedStyle(entry.target).height,
            })
          }))
          const waitUntil = async predicate => {
            const deadline = performance.now() + 3000
            while (!predicate() && performance.now() < deadline) {
              await new Promise(resolve => setTimeout(resolve, 50))
            }
          }
          const hasObservation = () => observed.borderBox.length + observed.contentBox.length > 0
          const takeObservations = () => ({
            borderBox: observed.borderBox.splice(0),
            contentBox: observed.contentBox.splice(0),
          })
          try {
            await grid.append([{ id: 'a', element: first }, { id: 'b', element: second }])
            observers[0].observe(first.parentElement, { box: 'border-box' })
            observers[1].observe(first.parentElement, { box: 'content-box' })
            // Establish that both independent native observers are functioning.
            await waitUntil(() => observed.borderBox.length > 0 && observed.contentBox.length > 0)
            await new Promise(resolve => setTimeout(resolve, 220))
            const initial = snapshot()
            const initialObservations = takeObservations()
            first.style.height = '10.4px'
            await waitUntil(() => layouts > initial.layouts && hasObservation())
            const updated = snapshot()
            const resizeObservations = takeObservations()

            // The documented recovery must work synchronously at the changed fraction.
            grid.layout()
            const manual = snapshot()

            // A visible subpixel box can also have zero offsetHeight.
            first.style.height = '.2px'
            grid.layout()
            const tiny = snapshot()

            // A later integer-height change remains observable and must relayout automatically.
            first.style.height = '14px'
            await waitUntil(() => layouts > tiny.layouts && hasObservation())
            return { initial, updated, manual, tiny, integer: snapshot(),
              initialObservations, resizeObservations, integerObservations: takeObservations() }
          } finally {
            for (const observer of observers) observer.disconnect()
            grid.destroy()
            container.remove()
          }
        })
        console.log('Fractional resize observations:', JSON.stringify(result.resizeObservations))
        assert.ok(result.initialObservations.borderBox.length > 0, JSON.stringify(result))
        assert.ok(result.initialObservations.contentBox.length > 0, JSON.stringify(result))
        assert.equal(result.initial.roundedHeight, result.updated.roundedHeight)
        assert.ok(result.updated.firstHeight > result.initial.firstHeight, JSON.stringify(result))
        assert.equal(result.manual.firstHeight, result.updated.firstHeight)
        assert.ok(result.manual.layouts > result.updated.layouts, JSON.stringify(result))
        assert.equal(result.tiny.roundedHeight, 0)
        assert.ok(result.tiny.firstHeight > 0, JSON.stringify(result))
        const assertGeometry = frame => {
          assert.ok(Math.abs(frame.offset - frame.firstHeight) < 0.04, JSON.stringify(result))
          assert.ok(Math.abs(frame.extent - frame.firstHeight - frame.secondHeight) < 0.04, JSON.stringify(result))
        }
        for (const frame of [result.initial, result.manual, result.tiny, result.integer]) assertGeometry(frame)
        const delivered = result.resizeObservations.borderBox.length > 0 ||
          result.resizeObservations.contentBox.length > 0
        if (!allowMissingObservation || delivered) {
          assert.ok(delivered, JSON.stringify(result))
          assert.ok(result.updated.layouts > result.initial.layouts, JSON.stringify(result))
          assertGeometry(result.updated)
        } else {
          // WebKit 27.2 can omit both native notifications for a fractional-only change.
          // If the engine starts delivering either notification, the strict assertions above apply.
          console.log('WebKit fractional-only notification limitation observed:', JSON.stringify(result))
          if (result.updated.layouts > result.initial.layouts) assertGeometry(result.updated)
        }
        assert.equal(result.integer.roundedHeight, 14)
        assert.ok(result.integer.layouts > result.tiny.layouts, JSON.stringify(result))
        assert.ok(result.integerObservations.borderBox.length > 0 ||
          result.integerObservations.contentBox.length > 0, JSON.stringify(result))
      })
    }

    if (name === 'webkit') {
      test('fractional measured card heights: WebKit notification limitation and synchronous layout recovery', () =>
        checkFractionalResize({ allowMissingObservation: true }))
    } else {
      test('fractional measured card heights avoid overlap and trigger relayout without integer changes', () =>
        checkFractionalResize({ allowMissingObservation: false }))
    }

    test('fractional border-box measurement respects scale, padding, scrollbars and hidden boxes', async () => {
      await check(async page => {
        const results = await page.evaluate(async () => {
          const results = []
          for (const boxSizing of ['content-box', 'border-box']) {
            const container = document.createElement('section')
            container.style.cssText = 'width:200px;transform:scale(1.25,1.5);transform-origin:top left'
            document.body.appendChild(container)
            const grid = new Masonry(container, {
              columnWidth: 200, gap: 0, autoColSpan: false, transitionDuration: 0, fadeInDuration: 0,
            })
            const first = document.createElement('article')
            const second = document.createElement('article')
            first.style.cssText = 'width:400px;height:10.2px'
            second.style.cssText = 'width:400px;height:20.4px'
            try {
              await grid.append([{ id: 'a', element: first }, { id: 'b', element: second }])
              const a = first.parentElement, b = second.parentElement
              for (const wrapper of [a, b]) {
                wrapper.style.boxSizing = boxSizing
                wrapper.style.padding = '.3px 0 .4px'
                wrapper.style.border = 'solid black'
                wrapper.style.borderWidth = '1px 0'
                wrapper.style.overflowX = 'scroll'
                wrapper.style.overflowY = 'hidden'
              }
              grid.layout()
              const aBox = a.getBoundingClientRect(), bBox = b.getBoundingClientRect()
              const initial = {
                firstHeight: aBox.height / 1.5, secondHeight: bBox.height / 1.5,
                offset: (bBox.top - aBox.top) / 1.5,
                extent: container.getBoundingClientRect().height / 1.5,
                scrollbar: a.offsetHeight - a.clientHeight - 2,
              }
              // A box with an explicit CSS height but no rendered geometry still measures zero.
              a.style.height = '10.2px'
              a.style.display = 'none'
              grid.layout()
              const hidden = {
                firstHeight: a.getBoundingClientRect().height,
                offset: (b.getBoundingClientRect().top - container.getBoundingClientRect().top) / 1.5,
                extent: container.getBoundingClientRect().height / 1.5,
              }
              results.push({ boxSizing, initial, hidden })
            } finally {
              grid.destroy()
              container.remove()
            }
          }
          return results
        })
        for (const result of results) {
          const { initial, hidden } = result
          assert.ok(Math.abs(initial.offset - initial.firstHeight) < 0.05, JSON.stringify(result))
          assert.ok(Math.abs(initial.extent - initial.firstHeight - initial.secondHeight) < 0.05, JSON.stringify(result))
          assert.equal(hidden.firstHeight, 0)
          assert.ok(Math.abs(hidden.offset) < 0.05, JSON.stringify(result))
          assert.ok(Math.abs(hidden.extent - initial.secondHeight) < 0.05, JSON.stringify(result))
        }
      })
    })

    test('container resize remeasures wrapped text and recalculates columns', async () => {
      await check(async page => {
        await page.evaluate(async () => {
          const container = document.createElement('section')
          container.id = 'grid'
          container.style.width = '620px'
          document.body.appendChild(container)
          globalThis.grid = new Masonry(container, { columnWidth: 200, gap: 10, autoColSpan: false })
          await grid.append(Array.from({ length: 12 }, (_, index) => {
            const element = document.createElement('article')
            element.textContent = 'Measured text content which wraps onto multiple lines. '.repeat(index % 3 + 1)
            return { id: String(index), element }
          }))
          container.style.width = '310px'
        })
        await page.waitForFunction(() => grid.getColumnCount() === 1)
        await page.waitForFunction(() => {
          const items = [...document.querySelector('#grid').children]
          return items.every((element, index) => index === 0
            || element.getBoundingClientRect().top >= items[index - 1].getBoundingClientRect().bottom + 9.9)
        })
        await page.evaluate(() => grid.destroy())
      })
    })

    test('changes to the content and border boxes both trigger layout', async () => {
      await check(async page => {
        await page.evaluate(async () => {
          const container = document.createElement('section')
          container.id = 'grid'
          container.style.cssText = 'width:620px;box-sizing:border-box'
          document.body.appendChild(container)
          globalThis.grid = new Masonry(container, { columnWidth: 200, gap: 10, transitionDuration: 0 })
          await grid.append(Array.from({ length: 3 }, (_, index) => {
            const element = document.createElement('article')
            element.style.height = '30px'
            return { id: String(index), element, height: 30, colSpan: 1 }
          }))
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        })
        assert.equal(await page.evaluate(() => grid.getColumnCount()), 3)

        await page.evaluate(() => { document.querySelector('#grid').style.paddingInline = '50px' })
        await page.waitForFunction(
          () => document.querySelector('#grid > .masonry-item').style.width === '255px',
          null,
          { timeout: 3_000 },
        )
        assert.equal(await page.evaluate(() => grid.getColumnCount()), 2)
        assert.equal(await page.locator('#grid').evaluate(container => container.offsetWidth), 620)

        // The usable width stays 520px. Moving the padding edge must still reposition the cards.
        await page.evaluate(() => {
          document.querySelector('#grid').style.cssText = 'width:520px;box-sizing:content-box;padding-inline:20px'
        })
        await page.waitForFunction(() => {
          const container = document.querySelector('#grid')
          return container.firstElementChild.getBoundingClientRect().left - container.getBoundingClientRect().left === 20
        }, null, { timeout: 3_000 })
        await page.evaluate(() => grid.destroy())
      })
    })

    test('media completing after the timeout causes an automatic relayout', async () => {
      await check(async page => {
        let release
        const imageReady = new Promise(resolve => { release = resolve })
        await page.route('**/delayed-image.svg', async route => {
          await imageReady
          await route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="150"><rect width="200" height="150" fill="navy"/></svg>' })
        })
        await page.evaluate(async () => {
          const container = document.createElement('section')
          container.style.width = '200px'
          document.body.appendChild(container)
          globalThis.grid = new Masonry(container, { columnWidth: 200, gap: 10, contentLoadTimeout: 20 })
          const image = document.createElement('img')
          image.style.display = 'block'
          image.style.width = '100%'
          image.src = '/delayed-image.svg'
          const following = document.createElement('article')
          following.id = 'following'
          following.style.height = '30px'
          await grid.append([{ id: 'image', element: image, colSpan: 1 }, { id: 'following', element: following, colSpan: 1 }])
        })
        release()
        await page.waitForFunction(() => {
          const first = grid.getItems()[0].element.parentElement.getBoundingClientRect()
          const second = document.querySelector('#following').parentElement.getBoundingClientRect()
          return first.height >= 150 && second.top >= first.bottom + 9.9
        })
        await page.evaluate(() => grid.destroy())
      })
    })

    for (const order of ['before', 'after']) test(`a replacement image (${order} listener) during initial load keeps append and its queue pending until current media is ready`, async () => {
      await check(async page => {
        let releaseOld, releaseNew
        const oldReady = new Promise(resolve => { releaseOld = resolve })
        const newReady = new Promise(resolve => { releaseNew = resolve })
        const svg = (width, height) => `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="navy"/></svg>`
        await page.route('**/initial-image.svg', async route => {
          await oldReady
          await route.fulfill({ contentType: 'image/svg+xml', body: svg(100, 50) })
        })
        await page.route('**/replacement-image.svg', async route => {
          await newReady
          await route.fulfill({ contentType: 'image/svg+xml', body: svg(200, 300) })
        })
        try {
          await page.evaluate(order => {
            const host = document.createElement('section')
            host.style.width = '200px'
            document.body.append(host)
            const grid = new Masonry(host, { columnWidth: 200, gap: 10, contentLoadTimeout: 5000, transitionDuration: 0, fadeInDuration: 0 })
            const image = document.createElement('img')
            image.style.cssText = 'display:block;width:100%;height:auto'
            const replace = () => { image.src = '/replacement-image.svg' }
            if (order === 'before') image.addEventListener('load', replace, { once: true })
            image.src = '/initial-image.svg'
            const next = document.createElement('article')
            next.style.height = '20px'
            const events = []
            const first = grid.append([{ id: 'image', element: image }]).then(() => { events.push(['first', image.complete, image.naturalWidth]) })
            const second = grid.append([{ id: 'next', element: next, height: 20, colSpan: 1 }]).then(() => { events.push(['second']) })
            globalThis.revisionGrid = { host, grid, image, next, events, first, second, replace }
          }, order)
          await page.waitForFunction(() => revisionGrid.host.contains(revisionGrid.image))
          if (order === 'after') await page.evaluate(() => revisionGrid.image.addEventListener('load', revisionGrid.replace, { once: true }))
          const newRequested = page.waitForRequest('**/replacement-image.svg', { timeout: 5000 })
          releaseOld()
          await newRequested
          const waiting = await page.evaluate(async () => {
            await new Promise(resolve => setTimeout(resolve, 0))
            const { grid, events, image } = revisionGrid
            return { ids: grid.getItems().map(item => item.id), events, complete: image.complete }
          })
          assert.deepEqual(waiting, { ids: [], events: [], complete: false })
          releaseNew()
          const committed = await page.evaluate(async () => {
            const { grid, host, image, next, events, first, second } = revisionGrid
            await Promise.all([first, second])
            const a = image.parentElement.getBoundingClientRect(), b = next.parentElement.getBoundingClientRect()
            return { ids: grid.getItems().map(item => item.id), events, mediaHeight: a.height,
              gap: b.top - a.bottom, extent: host.getBoundingClientRect().height }
          })
          assert.deepEqual(committed, { ids: ['image', 'next'], events: [['first', true, 200], ['second']],
            mediaHeight: 300, gap: 10, extent: 330 })
        } finally {
          releaseOld(); releaseNew()
          await page.evaluate(async () => {
            const state = globalThis.revisionGrid
            if (!state) return
            state.grid.destroy()
            await Promise.allSettled([state.first, state.second])
          })
        }
      })
    })

    test('late intrinsic image width updates auto spans even with a fixed displayed height', async () => {
      await check(async page => {
        let release
        const imageReady = new Promise(resolve => { release = resolve })
        await page.route('**/wide-image.svg', async route => {
          await imageReady
          await route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="100"><rect width="600" height="100" fill="navy"/></svg>' })
        })
        await page.evaluate(async () => {
          const container = document.createElement('section')
          container.style.width = '600px'
          document.body.appendChild(container)
          globalThis.grid = new Masonry(container, { columnWidth: 200, gap: 0, contentLoadTimeout: 0 })
          const image = document.createElement('img')
          image.style.cssText = 'display:block;width:100%;height:100px'
          image.src = '/wide-image.svg'
          await grid.append([{ id: 'image', element: image, height: 100 }])
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        })
        assert.equal(await page.evaluate(() => grid.getItems()[0].colSpan), 1)
        release()
        await page.waitForFunction(() => grid.getItems()[0].colSpan === 3)
        assert.equal(await page.evaluate(() => grid.getItems()[0].element.parentElement.style.width), '600px')
        await page.evaluate(() => grid.destroy())
      })
    })

    for (const explicit of [false, true]) test(`late nested media ${explicit ? 'preserves an explicit' : 'updates an automatic'} outer span`, async () => {
      await check(async page => {
        await page.evaluate(async explicit => {
          const container = document.createElement('section')
          container.style.width = '600px'
          document.body.append(container)
          const host = document.createElement('article')
          host.style.cssText = 'height:100px;overflow:hidden'
          const nestedContainer = document.createElement('div')
          nestedContainer.style.cssText = 'width:100%;height:50px'
          host.append(nestedContainer)
          const outer = new Masonry(container, { columnWidth: 200, gap: 0, contentLoadTimeout: 0, transitionDuration: 0, fadeInDuration: 0 })
          await outer.append([{ id: 'outer', element: host, height: 100, ...(explicit ? { colSpan: 1 } : {}) }])
          const inner = new Masonry(nestedContainer, { columnWidth: 100, gap: 0, autoColSpan: false, transitionDuration: 0, fadeInDuration: 0 })
          const image = document.createElement('img')
          image.style.cssText = 'display:block;width:100%;height:20px'
          await inner.append([{ id: 'inner', element: image, height: 20, colSpan: 1 }])
          const clicks = []
          outer.on('item:click', ({ item }) => clicks.push(item.id))
          inner.on('item:click', ({ item }) => clicks.push(item.id))
          image.click()
          globalThis.mediaGrid = { outer, inner, image, host, container, clicks }
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        }, explicit)
        const read = () => page.evaluate(() => {
          const { outer, inner, host, image, clicks } = mediaGrid
          return { outer: outer.getItems()[0].colSpan, inner: inner.getItems()[0].colSpan,
            width: host.parentElement.getBoundingClientRect().width, height: host.parentElement.getBoundingClientRect().height,
            naturalWidth: image.naturalWidth, clicks }
        })
        try {
          assert.deepEqual(await read(), { outer: 1, inner: 1, width: 200, height: 100, naturalWidth: 0, clicks: ['inner'] })
          await page.evaluate(async () => {
            const { image } = mediaGrid
            const loaded = new Promise((resolve, reject) => {
              image.addEventListener('load', resolve, { once: true })
              image.addEventListener('error', reject, { once: true })
            })
            image.src = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="20"><rect width="600" height="20" fill="navy"/></svg>')
            await loaded
          })
          if (explicit) await page.waitForTimeout(250)
          else await page.waitForFunction(() => mediaGrid.outer.getItems()[0].colSpan === 3, null, { timeout: 3_000 })
          assert.deepEqual(await read(), { outer: explicit ? 1 : 3, inner: 1, width: explicit ? 200 : 600, height: 100, naturalWidth: 600, clicks: ['inner'] })
          await page.evaluate(async () => {
            const { image } = mediaGrid
            const failed = new Promise(resolve => image.addEventListener('error', resolve, { once: true }))
            image.src = 'data:image/png;base64,invalid'
            await failed
          })
          if (explicit) await page.waitForTimeout(250)
          else await page.waitForFunction(() => mediaGrid.outer.getItems()[0].colSpan === 1, null, { timeout: 3_000 })
          assert.deepEqual(await read(), { outer: 1, inner: 1, width: 200, height: 100, naturalWidth: 0, clicks: ['inner'] })
          await page.evaluate(async () => {
            const { inner, outer, image } = mediaGrid
            inner.remove('inner')
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
            mediaGrid.lateLayouts = 0
            outer.on('layout:complete', () => mediaGrid.lateLayouts++)
            const loaded = new Promise((resolve, reject) => {
              image.addEventListener('load', resolve, { once: true })
              image.addEventListener('error', reject, { once: true })
            })
            image.src = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="20"><rect width="600" height="20" fill="red"/></svg>')
            await loaded
          })
          await page.waitForTimeout(250)
          assert.deepEqual(await page.evaluate(() => ({ span: mediaGrid.outer.getItems()[0].colSpan,
            innerItems: mediaGrid.inner.getItems().length, lateLayouts: mediaGrid.lateLayouts,
            naturalWidth: mediaGrid.image.naturalWidth })), { span: 1, innerItems: 0, lateLayouts: 0, naturalWidth: 600 })
        } finally {
          await page.evaluate(() => {
            mediaGrid.inner.destroy()
            mediaGrid.outer.destroy()
            mediaGrid.container.remove()
            delete globalThis.mediaGrid
          })
        }
      })
    })

    for (const explicit of [false, true]) test(`font readiness at ${explicit ? 'explicit' : 'automatic'} final span precedes initial layout`, async () => {
      // Small locally generated test font: only a wide A glyph and space.
      const font = syntheticFont
      const fixture = await createFontFixture(font)
      try {
        await check(async page => {
          await page.evaluate(explicit => {
            const style = document.createElement('style')
            style.textContent = `@font-face { font-family: AuditSynthetic; src: url('/audit-synthetic.ttf') format('truetype'); font-display: swap; }
              @container (min-width: 180px) { .font-span-text { font-family: AuditSynthetic, monospace !important; } }`
            document.head.append(style)
            const container = document.createElement('section')
            container.style.width = '320px'
            document.body.append(container)
            const card = document.createElement('article')
            card.style.containerType = 'inline-size'
            const image = document.createElement('img')
            image.style.cssText = 'display:block;width:100%;height:auto'
            image.src = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120"/>')
            const text = document.createElement('div')
            text.className = 'font-span-text'
            text.textContent = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
            text.style.cssText = 'font:20px/20px monospace;overflow-wrap:anywhere'
            card.append(image, text)
            const grid = new Masonry(container, { columnWidth: 100, gap: 10, contentLoadTimeout: 10_000, transitionDuration: 0, fadeInDuration: 0 })
            const state = globalThis.fontSpan = { grid, card, text, container, published: [], settled: false, diagnostics: [] }
            const fonts = document.fonts
            const fontEvents = []
            for (const kind of ['loading', 'loadingdone', 'loadingerror']) fonts.addEventListener(kind,
              event => fontEvents.push({ kind, status: fonts.status, faces: Array.from(event.fontfaces ?? [], face => face.status) }))
            // Return the original native promise unchanged. Record each
            // product read without an extra layout or FontFaceSet.check().
            // Only observe readiness at the later diagnostic checkpoints.
            const readyReads = []
            const readyIds = new WeakMap()
            let nextId = 0
            const idOf = promise => {
              if (!readyIds.has(promise)) readyIds.set(promise, ++nextId)
              return readyIds.get(promise)
            }
            const nativeReady = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(fonts), 'ready')?.get
            let observedReads = false
            if (nativeReady) {
              try {
                Object.defineProperty(fonts, 'ready', { configurable: true, get() {
                  const before = fonts.status
                  const promise = Reflect.apply(nativeReady, this, [])
                  readyReads.push({ promise, id: idOf(promise), before, after: fonts.status })
                  return promise
                } })
                observedReads = true
              } catch { /* diagnostic not exposed by this engine */ }
            }
            const readReady = () => nativeReady ? Reflect.apply(nativeReady, fonts, []) : fonts.ready
            state.sample = label => {
              const before = { status: fonts.status, check: fonts.check('20px AuditSynthetic', 'A'),
                faces: Array.from(fonts, face => ({ family: face.family, status: face.status })) }
              const ready = readReady()
              const snapshot = { label, before, currentReady: idOf(ready), observedReads,
                card: { width: card.getBoundingClientRect().width, height: card.getBoundingClientRect().height },
                text: { family: getComputedStyle(text).fontFamily, height: text.getBoundingClientRect().height },
                after: { status: fonts.status, check: fonts.check('20px AuditSynthetic', 'A'), currentReady: idOf(readReady()) },
                published: state.published.length, settled: state.settled, events: fontEvents.slice(), readyReads: [] }
              // A single microtask checkpoint distinguishes promises already
              // settled while the HTTP response is held from later resolution.
              const inspect = (promise, receipt) => {
                let settled = 'pending'
                promise.then(() => { settled = 'fulfilled' }, () => { settled = 'rejected' })
                queueMicrotask(() => { receipt.atCheckpoint = settled })
                return receipt
              }
              snapshot.current = inspect(ready, { id: idOf(ready) })
              snapshot.readyReads = readyReads.map(({ promise, ...receipt }) => inspect(promise, receipt))
              state.diagnostics.push(snapshot)
            }
            grid.on('layout:complete', event => {
              state.published.push({ height: event.containerHeight,
                loaded: document.fonts.check('20px AuditSynthetic', 'A'), actual: card.getBoundingClientRect().height })
              state.sample('publication')
            })
            state.operation = grid.append([{ id: 'font', element: card, ...(explicit ? { colSpan: 2 } : {}) }]).then(() => { state.settled = true })
          }, explicit)
          let heldResponse, held
          try {
            await Promise.race([fixture.fontRequested, new Promise((_, reject) => {
              const timer = setTimeout(() => reject(new Error('Expected the final-width font request')), 5000)
              fixture.fontRequested.then(() => clearTimeout(timer))
            })])
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
            held = await page.evaluate(() => {
              // Capture the original assertion inputs before any diagnostic
              // readback of FontFaceSet.ready or computed geometry.
              const state = { settled: fontSpan.settled, count: fontSpan.grid.getItems().length,
                layouts: fontSpan.published.length, width: fontSpan.card.getBoundingClientRect().width }
              fontSpan.sample('held response')
              return state
            })
            heldResponse = { ...fixture.responseState }
            assert.deepEqual(heldResponse, { requested: 1, released: false, headersSent: false, ended: false, disconnected: false })
            assert.deepEqual(held, { settled: false, count: 0, layouts: 0, width: 210 })
            fixture.release()
            await page.evaluate(() => fontSpan.operation)
            const result = await page.evaluate(() => ({ loaded: document.fonts.check('20px AuditSynthetic','A'),
              width: fontSpan.card.getBoundingClientRect().width, height: fontSpan.card.getBoundingClientRect().height,
              extent: fontSpan.container.getBoundingClientRect().height, publications: fontSpan.published,
              span: fontSpan.grid.getItems()[0].colSpan }))
            assert.equal(result.loaded, true)
            assert.equal(result.width, 210)
            assert.equal(result.span, 2)
            assert.ok(Math.abs(result.height - result.extent) < 0.1)
            assert.deepEqual(result.publications, [{ height: result.extent, loaded: true, actual: result.height }])
          } finally {
            heldResponse ??= { ...fixture.responseState }
            fixture.release()
            try {
              await page.evaluate(async () => {
                await fontSpan.operation
                fontSpan.sample('after release')
                await Promise.resolve()
              })
              const diagnostics = await page.evaluate(() => fontSpan.diagnostics)
              console.log(`Font readiness diagnostics (${name}, ${explicit ? 'explicit' : 'automatic'}): ${JSON.stringify({ heldResponse, held, response: fixture.responseState, diagnostics })}`)
            } finally {
              await page.evaluate(() => { fontSpan.grid.destroy(); fontSpan.container.remove() })
            }
          }
        }, browser, fixture.url)
      } finally { await fixture.close() }
    })

    for (const layoutMode of ['masonry', 'row', 'column']) test(`font readiness follows a container resize during pending media in ${layoutMode} mode`, async () => {
      const fixture = await createFontFixture(syntheticFont, { holdImage: true })
      const expectRequest = (request, label) => Promise.race([request, new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error(`Expected ${label} request`)), 5000)
        request.then(() => clearTimeout(timer))
      })])
      try {
        await check(async page => {
          await page.evaluate(layoutMode => {
            const style = document.createElement('style')
            style.textContent = `@font-face { font-family: AuditSynthetic; src: url('/audit-synthetic.ttf') format('truetype'); font-display: swap; }
              @container (min-width: 180px) { .font-resized-text { font-family: AuditSynthetic, monospace !important; } }`
            document.head.append(style)
            const container = document.createElement('section')
            container.style.width = '100px'
            document.body.append(container)
            const card = document.createElement('article')
            card.style.containerType = 'inline-size'
            const image = document.createElement('img')
            image.style.cssText = 'display:block;width:100%;height:auto'
            image.src = '/audit-image.svg'
            const text = document.createElement('div')
            text.className = 'font-resized-text'
            text.textContent = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
            text.style.cssText = 'font:20px/20px monospace;overflow-wrap:anywhere'
            card.append(image, text)
            const grid = new Masonry(container, { columnWidth: 100, gap: 0, layoutMode, contentLoadTimeout: 10_000, transitionDuration: 0, fadeInDuration: 0 })
            const state = globalThis.fontResize = { container, card, grid, published: [], settled: false }
            grid.on('layout:complete', event => {
              if (grid.getItems().length) state.published.push({ height: event.containerHeight,
                loaded: document.fonts.check('20px AuditSynthetic', 'A'), actual: card.getBoundingClientRect().height })
            })
            state.operation = grid.append([{ id: 'resized', element: card, colSpan: 1 }]).then(() => { state.settled = true })
          }, layoutMode)
          try {
            await expectRequest(fixture.imageRequested, 'held image')
            await page.waitForFunction(() => fontResize.card.parentElement?.classList.contains('masonry-item'))
            assert.equal(await page.evaluate(() => fontResize.card.getBoundingClientRect().width), 100)
            await page.evaluate(() => { fontResize.container.style.width = '190px' })
            fixture.releaseImage()
            await expectRequest(fixture.fontRequested, 'resized card font')
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
            const held = await page.evaluate(() => ({ settled: fontResize.settled,
              count: fontResize.grid.getItems().length, layouts: fontResize.published.length,
              width: fontResize.card.getBoundingClientRect().width }))
            assert.deepEqual(held, { settled: false, count: 0, layouts: 0, width: 190 })
            assert.equal(fixture.responseState.released, false)
            fixture.release()
            await page.evaluate(() => fontResize.operation)
            const result = await page.evaluate(() => ({ loaded: document.fonts.check('20px AuditSynthetic', 'A'),
              width: fontResize.card.getBoundingClientRect().width, height: fontResize.card.getBoundingClientRect().height,
              extent: fontResize.container.getBoundingClientRect().height, publications: fontResize.published }))
            assert.equal(result.loaded, true)
            assert.equal(result.width, 190)
            assert.ok(Math.abs(result.height - result.extent) < 0.1)
            // The resize debounce can publish an additional current layout.
            // Every publication containing the new card must be font-ready.
            assert.ok(result.publications.length > 0)
            for (const event of result.publications) {
              assert.deepEqual(event, { height: result.extent, loaded: true, actual: result.height })
            }
          } finally {
            fixture.releaseImage()
            fixture.release()
            await page.evaluate(async () => { await fontResize.operation; fontResize.grid.destroy(); fontResize.container.remove() })
          }
        }, browser, fixture.url)
      } finally { await fixture.close() }
    })

    test('CSS transforms do not change the number or CSS width of columns', async () => {
      await check(async page => {
        const result = await page.evaluate(async () => {
          const container = document.createElement('section')
          container.style.cssText = 'width:620px;transform:scale(.5);transform-origin:top left'
          document.body.appendChild(container)
          const grid = new Masonry(container, { columnWidth: 200, gap: 10 })
          await grid.append(Array.from({ length: 3 }, (_, index) => {
            const element = document.createElement('article')
            element.style.height = '30px'
            return { id: String(index), element, height: 30, colSpan: 1 }
          }))
          const result = { columns: grid.getColumnCount(), width: container.firstElementChild.style.width }
          grid.destroy()
          return result
        })
        assert.deepEqual(result, { columns: 3, width: '200px' })
      })
    })

    test('padding and borders are excluded from the usable grid width', async () => {
      await check(async page => {
        const result = await page.evaluate(async () => {
          const container = document.createElement('section')
          container.style.cssText = 'width:620px;box-sizing:border-box;padding:20px;border:5px solid black'
          document.body.appendChild(container)
          const grid = new Masonry(container, { columnWidth: 200, gap: 10 })
          await grid.append(Array.from({ length: 2 }, (_, index) => {
            const element = document.createElement('article')
            element.style.height = '30px'
            return { id: String(index), element, height: 30, colSpan: 1 }
          }))
          const bounds = container.getBoundingClientRect()
          const first = container.firstElementChild.getBoundingClientRect()
          const last = container.lastElementChild.getBoundingClientRect()
          const result = {
            columns: grid.getColumnCount(), left: first.left - bounds.left,
            top: first.top - bounds.top, right: bounds.right - last.right,
            height: bounds.height,
          }
          grid.destroy()
          return result
        })
        assert.deepEqual(result, { columns: 2, left: 25, top: 25, right: 25, height: 80 })
      })
    })

    test('scrollbar gutters are excluded from the usable width and left offset', async () => {
      await check(async page => {
        const results = await page.evaluate(async () => {
          const results = []
          for (const [sizing, gutter] of [
            ['border-box', 'stable'], ['border-box', 'stable both-edges'],
            ['content-box', 'stable'], ['content-box', 'stable both-edges'],
          ]) {
            const container = document.createElement('section')
            container.style.cssText = `width:300px;box-sizing:${sizing};padding:10px;border:2px solid black;overflow-y:scroll;scrollbar-gutter:${gutter}`
            document.body.appendChild(container)
            const availableWidth = container.clientWidth - 20
            const expectedLeft = container.clientLeft + 10
            const grid = new Masonry(container, { columnWidth: 130, gap: 0 })
            await grid.append(Array.from({ length: 3 }, (_, index) => {
              const element = document.createElement('article')
              return { id: String(index), element, height: 30, colSpan: 1 }
            }))
            const containerBox = container.getBoundingClientRect()
            const firstBox = container.firstElementChild.getBoundingClientRect()
            results.push({
              sizing, gutter,
              columns: grid.getColumnCount(), expectedColumns: Math.max(1, Math.floor(availableWidth / 130)),
              left: firstBox.left - containerBox.left, expectedLeft,
              width: firstBox.width, expectedWidth: availableWidth / Math.max(1, Math.floor(availableWidth / 130)),
            })
            grid.destroy()
            container.remove()
          }
          return results
        })
        for (const result of results) {
          assert.equal(result.columns, result.expectedColumns, JSON.stringify(result))
          assert.equal(result.left, result.expectedLeft, JSON.stringify(result))
          assert.ok(Math.abs(result.width - result.expectedWidth) < 0.05, JSON.stringify(result))
        }
      })
    })

    async function checkHorizontalExtent(instance, requireGutter) {
      await check(async page => {
        const results = await page.evaluate(async () => {
          const style = document.createElement('style')
          style.textContent = '.test-horizontal-gutter::-webkit-scrollbar { height: 13px; width: 17px }'
          document.head.append(style)
          const results = []
          try {
            for (const direction of ['ltr', 'rtl']) {
              for (const sizing of ['content-box', 'border-box']) {
                for (const scale of [1, 1.25]) {
                  const container = document.createElement('section')
                  container.classList.add('test-horizontal-gutter')
                  container.style.cssText = `width:320.5px;box-sizing:${sizing};direction:${direction};overflow-x:scroll;overflow-y:hidden;padding:3px 11px 4px 7px;border:solid black;border-width:2px 3px 3px 4px;transform:scale(${scale});transform-origin:top left`
                  document.body.append(container)
                  const marker = document.createElement('div')
                  marker.style.cssText = 'display:block;width:100%;height:0;padding:0;margin:0;border:0;box-sizing:border-box'
                  container.append(marker)
                  const grid = new Masonry(container, {
                    columnWidth: 400, gap: 7, autoColSpan: false, transitionDuration: 0, fadeInDuration: 0,
                  })
                  let layouts = 0, reportedHeight
                  grid.on('layout:complete', event => { layouts++; reportedHeight = event.containerHeight })
                  const cards = [64, 37].map(height => {
                    const element = document.createElement('article')
                    element.style.height = height + 'px'
                    return element
                  })
                  const snapshot = () => {
                    const bounds = container.getBoundingClientRect()
                    const card = cards[1].parentElement.getBoundingClientRect()
                    const reference = marker.getBoundingClientRect()
                    const clipBottom = container.clientTop + container.clientHeight
                    return {
                      gutter: container.offsetHeight - container.clientHeight - 5,
                      clientHeight: container.clientHeight, scrollHeight: container.scrollHeight,
                      styleHeight: Number.parseFloat(container.style.height), reportedHeight, layouts,
                      bottomPadding: clipBottom - (card.bottom - bounds.top) / scale,
                      leftError: (card.left - reference.left) / scale,
                      rightError: (card.right - reference.right) / scale,
                    }
                  }
                  try {
                    await grid.append(cards.map((element, index) => ({ id: String(index), element, height: [64, 37][index] })))
                    // Let the initial native observer notifications settle before changing overflow.
                    await new Promise(resolve => setTimeout(resolve, 200))
                    const initial = snapshot()
                    grid.layout()
                    const repeated = snapshot()
                    container.style.display = 'none'
                    grid.layout()
                    const hiddenStyle = Number.parseFloat(container.style.height)
                    container.style.display = ''
                    grid.layout()
                    const restored = snapshot()

                    container.style.overflowX = 'hidden'
                    grid.layout()
                    const noGutter = snapshot()
                    container.style.overflowX = 'scroll'
                    grid.layout()
                    const again = snapshot()
                    await new Promise(resolve => setTimeout(resolve, 200))

                    const beforeToggle = layouts
                    container.style.overflowX = 'hidden'
                    if (again.gutter > 0) {
                      const deadline = performance.now() + 2000
                      while (layouts === beforeToggle && performance.now() < deadline) {
                        await new Promise(resolve => setTimeout(resolve, 50))
                      }
                    }
                    const automatic = snapshot()
                    results.push({ direction, sizing, scale, initial, repeated, restored, noGutter,
                      again, automatic, hiddenStyle, beforeToggle })
                  } finally {
                    grid.destroy()
                    container.remove()
                  }
                }
              }
            }
          } finally { style.remove() }
          return results
        })
        for (const result of results) {
          if (requireGutter) assert.ok(result.initial.gutter > 0, 'Expected a native non-overlay horizontal scrollbar: ' + JSON.stringify(result))
          for (const frame of [result.initial, result.repeated, result.restored, result.noGutter, result.again, result.automatic]) {
            assert.equal(frame.reportedHeight, 108, JSON.stringify(result))
            assert.equal(frame.styleHeight, 108 + (result.sizing === 'border-box' ? 12 : 0) + frame.gutter, JSON.stringify(result))
            assert.equal(frame.clientHeight, 115, JSON.stringify(result))
            assert.equal(frame.scrollHeight, frame.clientHeight, JSON.stringify(result))
            assert.ok(Math.abs(frame.bottomPadding - 4) < 0.04, JSON.stringify(result))
            assert.ok(Math.abs(frame.leftError) < 0.04 && Math.abs(frame.rightError) < 0.04, JSON.stringify(result))
          }
          assert.equal(result.hiddenStyle, result.initial.styleHeight, JSON.stringify(result))
          assert.equal(result.noGutter.gutter, 0, JSON.stringify(result))
          assert.equal(result.automatic.gutter, 0, JSON.stringify(result))
          if (result.again.gutter > 0) assert.ok(result.automatic.layouts > result.beforeToggle, JSON.stringify(result))
        }
        console.log('Horizontal container gutters:', JSON.stringify(results.map(({ direction, sizing, scale, initial, noGutter }) =>
          ({ direction, sizing, scale, gutter: initial.gutter, styleHeight: initial.styleHeight, noGutterHeight: noGutter.styleHeight }))))
      }, instance)
    }

    test('container height fits cards with and without a horizontal scrollbar', () =>
      checkHorizontalExtent(browser, false))

    if (name === 'chromium') {
      test('container height reserves a real non-overlay horizontal scrollbar', async () => {
        // Chromium's default headless arguments hide scrollbars. This independent
        // browser makes the native scrollbar consume layout space on purpose.
        const instance = await browsers[name].launch({
          ...launchOptions,
          ignoreDefaultArgs: ['--hide-scrollbars'],
          args: [...(launchOptions.args ?? []), '--disable-features=OverlayScrollbar'],
        })
        try { await checkHorizontalExtent(instance, true) }
        finally { await instance.close() }
      })
    }

    for (const mode of ['light', 'open', 'closed']) test(`nested grids own composed clicks in ${mode} DOM without stopping native propagation`, async () => {
      await check(async page => {
        const positions = await page.evaluate(async mode => {
          const ancestor = document.body.appendChild(document.createElement('div'))
          const container = ancestor.appendChild(document.createElement('section'))
          container.style.cssText = 'width:620px'
          const grid = new Masonry(container, { columnWidth: 620, gap: 0, transitionDuration: 0, fadeInDuration: 0 })
          const host = document.createElement('article')
          const root = mode === 'light' ? host : host.attachShadow({ mode })
          if (mode !== 'light') {
            const style = document.createElement('style')
            style.textContent = '.masonry-container{position:relative;width:100%}.masonry-item{position:absolute;top:0;left:0}'
            root.append(style)
          }
          const innerContainer = root.appendChild(document.createElement('section'))
          innerContainer.style.width = '400px'
          const direct = root.appendChild(document.createElement('button'))
          direct.textContent = 'Outer'
          await grid.append([{ id: 'outer', element: host, height: 120, colSpan: 1 }])
          const inner = new Masonry(innerContainer, { columnWidth: 400, gap: 0, transitionDuration: 0, fadeInDuration: 0 })
          const button = document.createElement('button')
          button.textContent = 'Inner'
          await inner.append([{ id: 'inner', element: button, height: 40, colSpan: 1 }])
          const events = []
          const native = []
          let destroyOnClick = false
          let reenterOnClick = false
          grid.on('item:click', ({ item }) => events.push(item.id))
          inner.on('item:click', ({ item }) => {
            events.push(item.id)
            if (reenterOnClick) direct.click()
            if (destroyOnClick) inner.destroy()
          })
          ancestor.addEventListener('click', event => native.push(event.isTrusted))
          globalThis.nestedMasonry = {
            events, native, button, direct, grid, inner, ancestor,
            destroyNext: () => { destroyOnClick = true },
            reenterNext: () => { reenterOnClick = true },
            finishReentry: () => { reenterOnClick = false },
          }
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
          const center = element => {
            const rect = element.getBoundingClientRect()
            return [rect.left + rect.width / 2, rect.top + rect.height / 2]
          }
          return { inner: center(button), outer: center(direct) }
        }, mode)
        try {
          // Trusted pointer input through the actual native hit-testing path.
          await page.mouse.click(...positions.inner)
          await page.mouse.click(...positions.outer)
          assert.deepEqual(await page.evaluate(() => [nestedMasonry.events, nestedMasonry.native]), [
            ['inner', 'outer'], [true, true],
          ], mode)
          const synthetic = await page.evaluate(() => {
            const { events, native, button, direct } = nestedMasonry
            events.length = native.length = 0
            const event = new MouseEvent('click', { bubbles: true, composed: true })
            button.dispatchEvent(event)
            direct.dispatchEvent(event)
            button.dispatchEvent(event)
            return { events: [...events], native: [...native] }
          })
          assert.deepEqual(synthetic, { events: ['inner', 'outer', 'inner'], native: [false, false, false] }, mode)
          // A separate native click dispatched from the inner handler is
          // independent of the still-bubbling claimed click.
          await page.evaluate(() => {
            nestedMasonry.events.length = nestedMasonry.native.length = 0
            nestedMasonry.reenterNext()
            nestedMasonry.button.click()
            nestedMasonry.finishReentry()
          })
          assert.deepEqual(await page.evaluate(() => [nestedMasonry.events, nestedMasonry.native]), [
            ['inner', 'outer'], [false, false],
          ], mode)
          // Destroy the inner grid synchronously in its own callback. Its
          // already-owned native click must not become an outer item click.
          await page.evaluate(() => {
            nestedMasonry.events.length = nestedMasonry.native.length = 0
            nestedMasonry.destroyNext()
            nestedMasonry.button.click()
            nestedMasonry.direct.click()
          })
          assert.deepEqual(await page.evaluate(() => [nestedMasonry.events, nestedMasonry.native]), [
            ['inner', 'outer'], [false, false],
          ], mode)
        } finally {
          await page.evaluate(() => {
            nestedMasonry.inner.destroy()
            nestedMasonry.grid.destroy()
            nestedMasonry.ancestor.remove()
            delete globalThis.nestedMasonry
          })
        }
      })
    })

    for (const mode of ['light', 'open', 'closed']) for (const modulePath of ['/src/index.js', '/dist/src/index.js']) {
      test(`a click retains its innermost owner when the target retires that item (${mode}, ${modulePath})`, async () => {
        await check(async page => {
          for (const action of ['remove', 'destroy', 'deep-remove']) {
            const point = await page.evaluate(async ({ mode, modulePath, action }) => {
              const { Masonry } = await import(modulePath)
              const ancestor = document.body.appendChild(document.createElement('div'))
              const container = ancestor.appendChild(document.createElement('section'))
              container.style.width = '620px'
              const options = { columnWidth: 400, gap: 0, transitionDuration: 0, fadeInDuration: 0 }
              const outer = new Masonry(container, options)
              const host = document.createElement('article')
              const root = mode === 'light' ? host : host.attachShadow({ mode })
              if (mode !== 'light') {
                const style = document.createElement('style')
                style.textContent = '.masonry-container{position:relative;width:100%}.masonry-item{position:absolute;top:0;left:0}'
                root.append(style)
              }
              const innerContainer = root.appendChild(document.createElement('section'))
              innerContainer.style.width = '400px'
              const bare = innerContainer.appendChild(document.createElement('button'))
              bare.textContent = 'Bare'; bare.style.cssText = 'position:absolute;top:65px;left:0'
              const direct = root.appendChild(document.createElement('button'))
              direct.textContent = 'Outer'; direct.style.cssText = 'position:absolute;top:100px;left:0'
              await outer.append([{ id: 'outer', element: host, height: 160, colSpan: 1 }])
              const inner = new Masonry(innerContainer, options)
              const card = document.createElement('article')
              const deepContainer = card.appendChild(document.createElement('section'))
              deepContainer.style.width = '400px'
              const button = deepContainer.appendChild(document.createElement('button'))
              button.textContent = 'Inner'
              await inner.append([{ id: 'inner', element: card, height: 40, colSpan: 1 }])
              const deep = action === 'deep-remove' ? new Masonry(deepContainer, options) : null
              const events = [], native = []
              outer.on('item:click', ({ item }) => events.push(item.id))
              inner.on('item:click', ({ item }) => events.push(item.id))
              deep?.on('item:click', ({ item }) => events.push(item.id))
              ancestor.addEventListener('click', event => native.push(event.isTrusted))
              const reuse = new MouseEvent('click', { bubbles: true, composed: true })
              button.dispatchEvent(reuse)
              bare.dispatchEvent(reuse)
              button.dispatchEvent(reuse)
              const controls = [...events]
              events.length = native.length = 0
              button.addEventListener('click', () => {
                // A separate reentrant click must not claim the original dispatch.
                direct.click()
                if (action === 'destroy') inner.destroy()
                else inner.remove('inner')
              }, { once: true })
              globalThis.retiredClick = { events, native, controls, direct, reuse, outer, inner, deep, ancestor }
              await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
              const rect = button.getBoundingClientRect()
              return [rect.left + rect.width / 2, rect.top + rect.height / 2]
            }, { mode, modulePath, action })
            try {
              await page.mouse.click(...point)
              const result = await page.evaluate(() => {
                const fixture = retiredClick
                const retired = [...fixture.events]
                fixture.direct.dispatchEvent(fixture.reuse)
                return { controls: fixture.controls, retired, subsequent: [...fixture.events], native: [...fixture.native] }
              })
              assert.deepEqual(result, { controls: ['inner', 'outer', 'inner'], retired: ['outer'],
                subsequent: ['outer', 'outer'], native: [false, true, false] }, action)
            } finally {
              await page.evaluate(() => {
                retiredClick.deep?.destroy(); retiredClick.inner.destroy(); retiredClick.outer.destroy()
                retiredClick.ancestor.remove(); delete globalThis.retiredClick
              })
            }
          }
        })
      })
    }

    test('infinite loading continues while successful short pages leave the sentinel visible', async () => {
      await check(async page => {
        await page.evaluate(() => {
          const container = document.createElement('section')
          container.style.width = '200px'
          document.body.appendChild(container)
          globalThis.loads = 0
          globalThis.grid = new Masonry(container, {
            columnWidth: 200,
            async loadMore() {
              loads += 1
              const element = document.createElement('article')
              element.style.height = '30px'
              await grid.append([{ id: String(loads), element, height: 30, colSpan: 1 }])
              return loads < 3
            },
          })
        })
        await page.waitForFunction(() => loads === 3, null, { timeout: 2000 })
        assert.equal(await page.evaluate(() => grid.getItems().length), 3)
        await page.evaluate(() => grid.destroy())
      })
    })

    test('infinite loading continues when each short page replaces the previous card', async () => {
      await check(async page => {
        await page.evaluate(() => {
          const container = document.body.appendChild(document.createElement('section'))
          let pageNumber = 0
          globalThis.grid = new Masonry(container, {
            columnWidth: 200,
            async loadMore() {
              const page = ++pageNumber
              const element = document.createElement('article')
              await grid.append([{ id: String(page), element, height: 30, colSpan: 1 }])
              if (page > 1) grid.remove(String(page - 1))
              return page < 3
            },
          })
        })
        await page.waitForFunction(() => grid.getItems()[0]?.id === '3', null, { timeout: 2000 })
        assert.deepEqual(await page.evaluate(() => grid.getItems().map(item => item.id)), ['3'])
        await page.evaluate(() => grid.destroy())
      })
    })

    test('a custom container can remove the last card during the height update', async () => {
      await check(async page => {
        const result = await page.evaluate(async () => {
          let grid
          customElements.define('grid-host', class extends HTMLElement {
            static observedAttributes = ['style']
            attributeChangedCallback() {
              if (this.style.height === '80px') grid.remove('card')
            }
          })
          const container = document.createElement('grid-host')
          container.style.cssText = 'display:block;width:620px'
          document.body.appendChild(container)
          grid = new Masonry(container, { columnWidth: 200, loadMore: () => false })
          const heights = []
          grid.on('layout:complete', event => heights.push(event.containerHeight))
          try {
            await grid.append([{ id: 'card', element: document.createElement('article'), height: 80, colSpan: 1 }])
            return { heights, top: container.querySelector('.masonry-sentinel').style.top }
          } finally { grid.destroy() }
        })
        assert.deepEqual(result, { heights: [0], top: '0px' })
      })
    })

    test('failed native append restores surviving batch siblings around caller-owned moves', async () => {
      await check(async page => {
        const results = await page.evaluate(async () => {
          const rows = []
          for (const realm of ['document', 'iframe']) {
            for (const order of [['a', 'pending', 'c'], ['c', 'pending', 'a'], ['pending', 'a', 'c']]) {
              for (const moved of [['pending'], ['c'], ['pending', 'c'], []]) {
                const frame = document.createElement('iframe'), container = document.createElement('section'), destination = document.createElement('aside')
                document.body.append(frame, container, destination)
                const owner = realm === 'iframe' ? frame.contentDocument : document
                const source = owner.createElement('aside')
                owner.body.append(source)
                container.style.width = '450px'
                const node = (id, tag = 'article') => {
                  const element = owner.createElement(tag)
                  element.dataset.id = id
                  return element
                }
                const before = node('before'), a = node('a'), pending = node('pending', 'img'), c = node('c'), after = node('after')
                const cards = { a, pending, c }
                Object.defineProperty(pending, 'complete', { configurable: true, value: false })
                source.append(before, a, pending, c, after)
                const grid = new Masonry(container, { columnWidth: 140, gap: 10, autoColSpan: false, transitionDuration: 0, fadeInDuration: 0, contentLoadTimeout: 5000 })
                let layouts = 0
                grid.on('layout:complete', () => layouts++)
                try {
                  const operation = grid.append(order.map(id => ({ id, element: cards[id], colSpan: 1, ...(id === 'pending' ? {} : { height: 30 }) })))
                  await Promise.resolve()
                  if (container.querySelectorAll('.masonry-item').length !== 3) throw new Error('Pending wrapper fixture failed')
                  for (const id of moved) destination.append(cards[id])
                  Object.defineProperty(pending, 'complete', { value: true })
                  pending.dispatchEvent(new Event('load'))
                  let failure = ''
                  try { await operation } catch (error) { failure = error.message }
                  const sourceIds = [...source.children].map(element => element.dataset.id)
                  const destinationIds = [...destination.children].map(element => element.dataset.id)
                  const expected = moved.length ? ['before', 'a', 'pending', 'c', 'after'].filter(id => !moved.includes(id)) : ['before', 'after']
                  const row = { realm, order, moved, failure, sourceIds, destinationIds, expected,
                    restoredOwner: [...source.children].every(element => element.ownerDocument === owner),
                    movedIntact: moved.every(id => cards[id].parentNode === destination),
                    items: grid.getItems().map(item => item.id), wrappers: container.querySelectorAll('.masonry-item').length, layouts }
                  if (moved.length) {
                    await grid.append([{ id: 'a', element: a, height: 20, colSpan: 1 }])
                    row.retry = grid.getItems()[0]?.element === a && container.querySelectorAll('.masonry-item').length === 1
                  }
                  rows.push(row)
                } finally { grid.destroy(); source.remove(); destination.remove(); container.remove(); frame.remove() }
              }
            }
          }
          return rows
        })
        assert.equal(results.length, 24)
        for (const result of results) {
          const label = JSON.stringify(result)
          assert.deepEqual(result.sourceIds, result.expected, label)
          assert.deepEqual(result.destinationIds, result.moved, label)
          assert.equal(result.restoredOwner && result.movedIntact, true, label)
          if (result.moved.length) {
            assert.match(result.failure, /moved out of its wrapper/)
            assert.deepEqual(result.items, [], label)
            assert.equal(result.wrappers, 0, label)
            assert.equal(result.layouts, 0, label)
            assert.equal(result.retry, true, label)
          } else {
            assert.equal(result.failure, '', label)
            assert.deepEqual(result.items, result.order, label)
            assert.equal(result.wrappers, 3, label)
            assert.equal(result.layouts, 1, label)
          }
        }
      })
    })

    test('rollback respects a native disconnect callback that adopts the card', async () => {
      await check(async page => {
        const result = await page.evaluate(async () => {
          const container = document.createElement('section')
          container.style.width = '200px'
          const origin = document.createElement('aside')
          const destination = document.createElement('aside')
          document.body.append(container, origin, destination)
          customElements.define('grid-rehome-on-disconnect', class extends HTMLElement {
            disconnectedCallback() {
              if (!this.parentNode) destination.append(this)
            }
          })
          const stable = document.createElement('article')
          const adopted = document.createElement('grid-rehome-on-disconnect')
          const moved = document.createElement('article')
          origin.append(stable, adopted, moved)
          const grid = new Masonry(container, { columnWidth: 200 })
          try {
            const operation = grid.append([stable, adopted, moved].map((element, index) => ({
              id: String(index), element, height: 20, colSpan: 1,
            })))
            await Promise.resolve()
            destination.append(moved)
            let message = ''
            try { await operation } catch (error) { message = error.message }
            return { message, restored: stable.parentNode === origin, moved: moved.parentNode === destination,
              adopted: adopted.parentNode === destination, items: grid.getItems().length,
              wrappers: container.querySelectorAll('.masonry-item').length }
          } finally { grid.destroy(); container.remove(); origin.remove(); destination.remove() }
        })
        assert.match(result.message, /moved out of its wrapper/)
        assert.ok(result.restored && result.moved && result.adopted, JSON.stringify(result))
        assert.equal(result.items, 0)
        assert.equal(result.wrappers, 0)
      })
    })

    test('rolling back a pending append restores custom elements without invoking their removal hook', async () => {
      await check(async page => {
        const result = await page.evaluate(async () => {
          const container = document.createElement('section')
          container.style.width = '200px'
          const source = document.createElement('aside')
          const destination = document.createElement('aside')
          document.body.append(container, source, destination)
          customElements.define('masonry-rollback-hook-card', class extends HTMLElement {
            remove() { throw new Error('card removal hook rejected') }
          })
          const first = document.createElement('article')
          const second = document.createElement('masonry-rollback-hook-card')
          const pending = document.createElement('img')
          // Hold a controlled media readiness event while using native DOM adoption and custom elements.
          Object.defineProperty(pending, 'complete', { value: false })
          source.append(first, second, pending)
          const grid = new Masonry(container, { columnWidth: 200, contentLoadTimeout: 5000 })
          try {
            const operation = grid.append([
              { id: 'first', element: first, height: 50, colSpan: 1 },
              { id: 'second', element: second, height: 25, colSpan: 1 },
              { id: 'pending', element: pending },
            ])
            await Promise.resolve()
            destination.append(pending)
            pending.dispatchEvent(new Event('load'))
            let movedError = false
            try { await operation } catch (error) { movedError = /moved out of its wrapper/.test(error.message) }
            return { movedError, order: source.children[0] === first && source.children[1] === second,
              count: source.childElementCount, moved: pending.parentNode === destination,
              wrappers: container.querySelectorAll('.masonry-item').length, items: grid.getItems().length }
          } finally {
            grid.destroy()
            container.remove()
            source.remove()
            destination.remove()
          }
        })
        assert.deepEqual(result, { movedError: true, order: true, count: 2, moved: true, wrappers: 0, items: 0 })
      })
    })

    test('a custom card removal error cannot leave an orphaned wrapper or stale layout', async () => {
      await check(async page => {
        const result = await page.evaluate(async () => {
          const container = document.createElement('section')
          container.style.width = '200px'
          document.body.appendChild(container)
          const failure = new Error('card removal hook rejected')
          const tag = 'masonry-removal-failure-card'
          customElements.define(tag, class extends HTMLElement {
            remove() { throw failure }
          })
          const first = document.createElement(tag)
          first.style.height = '50px'
          const second = document.createElement('article')
          second.style.height = '25px'
          const grid = new Masonry(container, { columnWidth: 200, gap: 10, transitionDuration: 0 })
          try {
            await grid.append([
              { id: 'first', element: first, height: 50, colSpan: 1 },
              { id: 'second', element: second, height: 25, colSpan: 1 },
            ])
            let sameError = false
            try { grid.remove('first') } catch (error) { sameError = error === failure }
            const result = {
              sameError,
              detached: first.parentNode === null,
              ids: grid.getItems().map(item => item.id),
              wrappers: container.querySelectorAll('.masonry-item').length,
              index: second.parentElement.dataset.masonryIndex,
              y: second.getBoundingClientRect().top - container.getBoundingClientRect().top,
              height: container.getBoundingClientRect().height,
            }
            grid.destroy()
            return { ...result, unwrapped: second.parentNode === container,
              afterDestroy: container.querySelectorAll('.masonry-item').length }
          } finally {
            grid.destroy()
            container.remove()
          }
        })
        assert.deepEqual(result, { sameError: true, detached: true, ids: ['second'], wrappers: 1,
          index: '0', y: 0, height: 25, unwrapped: true, afterDestroy: 0 })
      })
    })

    test('destroy restores the grid after a custom card wrapper has been detached', async () => {
      await check(async page => {
        const result = await page.evaluate(async () => {
          const container = document.createElement('section')
          container.style.cssText = 'width:200px;height:7px!important;position:absolute!important'
          const destination = document.createElement('aside')
          document.body.append(container, destination)
          customElements.define('masonry-detached-hook-card', class extends HTMLElement {
            remove() { throw new Error('card removal hook rejected') }
          })
          const first = document.createElement('masonry-detached-hook-card')
          const second = document.createElement('article')
          const moved = document.createElement('article')
          const grid = new Masonry(container, { columnWidth: 200 })
          try {
            await grid.append([
              { id: 'first', element: first, height: 50, colSpan: 1 },
              { id: 'second', element: second, height: 25, colSpan: 1 },
              { id: 'moved', element: moved, height: 30, colSpan: 1 },
            ])
            first.parentElement.remove()
            destination.append(moved)
            grid.destroy()
            grid.destroy()
            return { detached: first.parentNode === null, survivor: second.parentNode === container,
              moved: moved.parentNode === destination, wrappers: container.querySelectorAll('.masonry-item').length,
              height: container.style.height, position: container.style.position,
              heightPriority: container.style.getPropertyPriority('height'),
              positionPriority: container.style.getPropertyPriority('position'),
              containerClass: container.classList.contains('masonry-container') }
          } finally {
            grid.destroy()
            container.remove()
            destination.remove()
          }
        })
        assert.deepEqual(result, { detached: true, survivor: true, moved: true, wrappers: 0,
          height: '7px', position: 'absolute', heightPriority: 'important',
          positionPriority: 'important', containerClass: false })
      })
    })

    test('repeated teardown restores elements and leaves no wrappers or sentinels', async () => {
      await check(async page => {
        const result = await page.evaluate(async () => {
          const container = document.createElement('section')
          container.style.cssText = 'width:620px;height:24px!important;position:absolute!important'
          document.body.appendChild(container)
          const observers = new Set()
          for (const name of ['ResizeObserver', 'IntersectionObserver']) {
            const NativeObserver = globalThis[name]
            globalThis[name] = class extends NativeObserver {
              constructor(callback) { super(callback); observers.add(this) }
              disconnect() { super.disconnect(); observers.delete(this) }
            }
          }
          const frames = new Set()
          const request = requestAnimationFrame
          const cancel = cancelAnimationFrame
          globalThis.requestAnimationFrame = callback => {
            const id = request(time => { frames.delete(id); callback(time) })
            frames.add(id)
            return id
          }
          globalThis.cancelAnimationFrame = id => { frames.delete(id); cancel(id) }
          for (let cycle = 0; cycle < 30; cycle += 1) {
            container.replaceChildren()
            const grid = new Masonry(container, { columnWidth: 200, loadMore: () => false })
            const element = document.createElement('article')
            element.textContent = '<img src=x onerror=alert(1)>'
            await grid.append([{ id: '<script>danger</script>', element, height: 20, colSpan: 1 }])
            grid.destroy()
            grid.destroy()
            if (container.children.length !== 1 || element.parentNode !== container) return { brokenCycle: cycle }
          }
          return {
            wrappers: document.querySelectorAll('.masonry-item,.masonry-sentinel').length,
            height: container.style.height, priority: container.style.getPropertyPriority('height'),
            position: container.style.position,
            observers: observers.size, frames: frames.size,
          }
        })
        assert.deepEqual(result, { wrappers: 0, height: '24px', priority: 'important', position: 'absolute', observers: 0, frames: 0 })
      })
    })
  })
}
