import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { JSDOM } from 'jsdom'
import { ContentLoader } from '../src/ContentLoader.js'

const dom = new JSDOM('<!doctype html><html><body></body></html>')
globalThis.HTMLElement = dom.window.HTMLElement
globalThis.HTMLMediaElement = dom.window.HTMLMediaElement
globalThis.document = dom.window.document

test('waits for a root image as well as descendant media', async () => {
  const image = document.createElement('img')
  Object.defineProperty(image, 'complete', { configurable: true, value: false })
  const loader = new ContentLoader({ timeout: 500 })
  let settled = false
  const pending = loader.waitForContent(image).then(() => {
    settled = true
  })

  await Promise.resolve()
  assert.equal(settled, false)
  Object.defineProperty(image, 'complete', { value: true })
  image.dispatchEvent(new dom.window.Event('load'))
  await pending
  assert.equal(settled, true)
})

test('cancelAll promptly settles pending waits', async () => {
  const element = document.createElement('div')
  const image = document.createElement('img')
  Object.defineProperty(image, 'complete', { configurable: true, value: false })
  element.appendChild(image)
  const loader = new ContentLoader({ timeout: 60_000 })

  const pending = loader.waitForContent(element)
  loader.cancelAll()
  await pending
})

test('timeout settles broken media and constructor input is validated', async () => {
  const image = document.createElement('img')
  Object.defineProperty(image, 'complete', { configurable: true, value: false })
  await new ContentLoader({ timeout: 0 }).waitForContent(image)

  assert.throws(() => new ContentLoader(null), TypeError)
  assert.throws(() => new ContentLoader({ timeout: -1 }), RangeError)
  assert.throws(() => new ContentLoader({ timeout: Infinity }), RangeError)
  await assert.rejects(new ContentLoader().waitForContent({}), TypeError)
})

for (const adopt of [false, true]) {
  test(`waits for ${adopt ? 'adopted' : 'foreign-realm'} media`, async t => {
    const foreignDom = new JSDOM('<!doctype html><img>')
    t.after(() => foreignDom.window.close())
    const image = foreignDom.window.document.querySelector('img')
    Object.defineProperty(image, 'complete', { configurable: true, value: false })
    if (adopt) document.adoptNode(image)
    const loader = new ContentLoader({ timeout: 60_000 })
    t.after(() => loader.cancelAll())
    let settled = false
    let failure
    const pending = loader.waitForContent(image).then(
      () => { settled = true },
      error => { failure = error },
    )

    await setImmediate()
    assert.equal(failure, undefined)
    assert.equal(settled, false)
    Object.defineProperty(image, 'complete', { value: true })
    image.dispatchEvent(new foreignDom.window.Event('load'))
    await pending
    assert.equal(settled, true)
  })
}

for (const status of ['loading', 'loaded']) {
  test(`waits for owner-document font readiness while its status is ${status}`, async t => {
    const ownerDocument = document.implementation.createHTMLDocument('content')
    const element = ownerDocument.createElement('article')
    let finishFonts
    ownerDocument.fonts = {
      status,
      ready: new Promise(resolve => { finishFonts = resolve }),
    }
    const loader = new ContentLoader({ timeout: 60_000 })
    t.after(() => loader.cancelAll())
    let settled = false
    const pending = loader.waitForContent(element).then(() => {
      settled = true
    })

    await setImmediate()
    assert.equal(settled, false)
    finishFonts()
    await pending
    assert.equal(settled, true)
  })
}

test('already failed videos do not wait for another error event or the timeout', async t => {
  const video = document.createElement('video')
  Object.defineProperty(video, 'error', { value: { code: 4 } })
  const loader = new ContentLoader({ timeout: 60_000 })
  t.after(() => loader.cancelAll())
  let settled = false
  const pending = loader.waitForContent(video).then(() => {
    settled = true
  })

  await setImmediate()
  assert.equal(settled, true)
  await pending
})

function trackListeners(target, t) {
  const listeners = new Map()
  const addEventListener = target.addEventListener.bind(target)
  const removeEventListener = target.removeEventListener.bind(target)
  t.mock.method(target, 'addEventListener', (name, listener, options) => {
    if (!listeners.has(name)) listeners.set(name, new Set())
    listeners.get(name).add(listener)
    addEventListener(name, listener, options)
  })
  t.mock.method(target, 'removeEventListener', (name, listener, options) => {
    listeners.get(name)?.delete(listener)
    removeEventListener(name, listener, options)
  })
  return () => Array.from(listeners.values()).reduce((count, entries) => count + entries.size, 0)
}

test('waits for all descendant media and releases listeners on both success and error', async t => {
  const element = document.createElement('article')
  const images = [document.createElement('img'), document.createElement('img')]
  for (const image of images) Object.defineProperty(image, 'complete', { configurable: true, value: false })
  const video = document.createElement('video')
  element.append(...images, video)
  const listenerCounts = [...images, video].map(media => trackListeners(media, t))
  const loader = new ContentLoader({ timeout: 60_000 })
  t.after(() => loader.cancelAll())
  let settled = false
  const pending = loader.waitForContent(element).then(() => { settled = true })

  Object.defineProperty(images[0], 'complete', { value: true })
  images[0].dispatchEvent(new dom.window.Event('load'))
  Object.defineProperty(images[1], 'complete', { value: true })
  images[1].dispatchEvent(new dom.window.Event('error'))
  await setImmediate()
  assert.equal(settled, false)
  Object.defineProperty(video, 'readyState', { value: video.HAVE_METADATA })
  video.dispatchEvent(new dom.window.Event('loadedmetadata'))
  await pending

  assert.equal(settled, true)
  assert.deepEqual(listenerCounts.map(count => count()), [0, 0, 0])
})

for (const cancel of [false, true]) {
  test(`${cancel ? 'cancellation' : 'timeout'} releases every pending media listener`, async t => {
    const element = document.createElement('article')
    const image = document.createElement('img')
    Object.defineProperty(image, 'complete', { value: false })
    const video = document.createElement('video')
    element.append(image, video)
    const listenerCounts = [image, video].map(media => trackListeners(media, t))
    const loader = new ContentLoader({ timeout: cancel ? 60_000 : 0 })
    t.after(() => loader.cancelAll())

    const pending = loader.waitForContent(element)
    assert.deepEqual(listenerCounts.map(count => count()), [2, 2])
    if (cancel) loader.cancelAll()
    await pending

    assert.deepEqual(listenerCounts.map(count => count()), [0, 0])
  })
}

test('cancelAll settles concurrent font-only waits and the loader remains reusable', async t => {
  const ownerDocument = document.implementation.createHTMLDocument('content')
  ownerDocument.fonts = { status: 'loading', ready: new Promise(() => {}) }
  const loader = new ContentLoader({ timeout: 60_000 })
  t.after(() => loader.cancelAll())
  const pending = [
    loader.waitForContent(ownerDocument.createElement('article')),
    loader.waitForContent(ownerDocument.createElement('article')),
  ]

  loader.cancelAll()
  await Promise.all(pending)

  const image = document.createElement('img')
  Object.defineProperty(image, 'complete', { configurable: true, value: false })
  let settled = false
  const next = loader.waitForContent(image).then(() => { settled = true })
  await setImmediate()
  assert.equal(settled, false)
  Object.defineProperty(image, 'complete', { value: true })
  image.dispatchEvent(new dom.window.Event('load'))
  await next
  assert.equal(settled, true)
})

test('HTML element validation rejects SVG nodes and forged DOM-shaped objects', async () => {
  const loader = new ContentLoader()
  await assert.rejects(loader.waitForContent(document.createElementNS('http://www.w3.org/2000/svg', 'svg')), TypeError)
  await assert.rejects(loader.waitForContent({
    nodeType: 1,
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    ownerDocument: { defaultView: { Element: { prototype: { matches: () => true } } } },
  }), TypeError)
})

test('cancellation while inspecting media does not install orphan listeners or wait for timeout', async t => {
  const loader = new ContentLoader({ timeout: 500 })
  const image = document.createElement('img')
  const count = trackListeners(image, t)
  Object.defineProperty(image, 'complete', { get() { loader.cancelAll(); return false } })

  let settled = false
  const pending = loader.waitForContent(image).then(() => { settled = true })
  await setImmediate()
  assert.equal(count(), 0)
  assert.equal(settled, true)
  await pending
})

test('partial media listener setup is rolled back when registration throws', async t => {
  const loader = new ContentLoader({ timeout: 500 })
  const image = document.createElement('img')
  Object.defineProperty(image, 'complete', { value: false })
  const add = image.addEventListener.bind(image)
  t.mock.method(image, 'addEventListener', (name, listener, options) => {
    add(name, listener, options)
    if (name === 'error') throw new Error('registration failed')
  })
  const count = trackListeners(image, t)
  await loader.waitForContent(image)
  assert.equal(count(), 0)
})

test('cancelAll leaves a fresh wait started during listener cleanup active', async t => {
  const loader = new ContentLoader({ timeout: 1000 })
  t.after(() => loader.cancelAll())
  const first = document.createElement('img')
  const next = document.createElement('img')
  for (const image of [first, next]) Object.defineProperty(image, 'complete', { configurable: true, value: false })
  const count = trackListeners(next, t)
  const remove = first.removeEventListener.bind(first)
  let restarted
  t.mock.method(first, 'removeEventListener', (...args) => {
    remove(...args)
    restarted ??= loader.waitForContent(next)
  })

  const pending = loader.waitForContent(first)
  loader.cancelAll()
  await pending
  assert.equal(count(), 2)
  Object.defineProperty(next, 'complete', { value: true })
  next.dispatchEvent(new dom.window.Event('load'))
  await restarted
  assert.equal(count(), 0)
})

test('cancellation stops inspecting remaining media and fonts in the same card', async () => {
  const loader = new ContentLoader()
  const ownerDocument = document.implementation.createHTMLDocument('card')
  const card = ownerDocument.createElement('article')
  const first = ownerDocument.createElement('img')
  const second = ownerDocument.createElement('img')
  const video = ownerDocument.createElement('video')
  card.append(first, second, video)
  const inspected = []
  Object.defineProperty(first, 'complete', { get() { loader.cancelAll(); return true } })
  Object.defineProperty(second, 'complete', { get() { inspected.push('image'); return true } })
  Object.defineProperty(video, 'readyState', { get() { inspected.push('video'); return 4 } })
  Object.defineProperty(ownerDocument, 'fonts', { get() { inspected.push('fonts') } })

  await loader.waitForContent(card)
  assert.deepEqual(inspected, [])
})

test('cancelling while reading video readiness skips further metadata checks', async () => {
  const loader = new ContentLoader()
  const video = document.createElement('video')
  Object.defineProperty(video, 'readyState', { get() { loader.cancelAll(); return 0 } })
  Object.defineProperty(video, 'error', { get() { throw new Error('disposed video') } })
  await loader.waitForContent(video)
})

test('a timeout above the native timer limit still waits for the image and remains cancellable', async () => {
  const loader = new ContentLoader({ timeout: 2_147_483_648 })
  const image = document.createElement('img')
  Object.defineProperty(image, 'complete', { value: false })
  let settled = false
  const pending = loader.waitForContent(image).then(() => { settled = true })
  try {
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(settled, false)
  } finally { loader.cancelAll() }
  await pending
  assert.equal(settled, true)
})

test('a late timer callback cannot restart a canceled long wait', async t => {
  const timers = new Map()
  let next = 0
  t.mock.method(globalThis, 'setTimeout', callback => {
    timers.set(++next, callback)
    return next
  })
  t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id))
  const loader = new ContentLoader({ timeout: 2_147_483_648 })
  const image = document.createElement('img')
  Object.defineProperty(image, 'complete', { value: false })
  const pending = loader.waitForContent(image)
  const [wake] = timers.values()
  loader.cancelAll()
  await pending
  assert.equal(timers.size, 0)
  wake()
  assert.equal(timers.size, 0)
})

test('cancellation during media registration stops setup before the next listener', async t => {
  const loader = new ContentLoader()
  const image = document.createElement('img')
  Object.defineProperty(image, 'complete', { value: false })
  const add = image.addEventListener.bind(image)
  const registered = []
  t.mock.method(image, 'addEventListener', (...args) => {
    registered.push(args[0])
    add(...args)
    loader.cancelAll()
  })
  const count = trackListeners(image, t)
  await loader.waitForContent(image)
  assert.deepEqual(registered, ['load'])
  assert.equal(count(), 0)
})

test('cancellation while obtaining the font set does not read readiness after disposal', async () => {
  const loader = new ContentLoader()
  const ownerDocument = document.implementation.createHTMLDocument('card')
  Object.defineProperty(ownerDocument, 'fonts', {
    get() {
      loader.cancelAll()
      return { get ready() { throw new Error('font set already disposed') } }
    },
  })
  await loader.waitForContent(ownerDocument.createElement('article'))
})

test('synchronously loaded media releases listeners while the card still waits for fonts', async t => {
  const loader = new ContentLoader()
  const ownerDocument = document.implementation.createHTMLDocument('card')
  let finishFonts
  const ready = new Promise(resolve => { finishFonts = resolve })
  Object.defineProperty(ownerDocument, 'fonts', { value: { ready } })
  const image = ownerDocument.createElement('img')
  Object.defineProperty(image, 'complete', { configurable: true, value: false })
  const add = image.addEventListener.bind(image)
  t.mock.method(image, 'addEventListener', (name, listener, options) => {
    add(name, listener, options)
    if (name === 'load') {
      Object.defineProperty(image, 'complete', { value: true })
      image.dispatchEvent(new dom.window.Event('load'))
    }
  })
  const count = trackListeners(image, t)
  const pending = loader.waitForContent(image)
  try {
    assert.equal(count(), 0)
  } finally {
    finishFonts()
    await pending
  }
})


for (const kind of ['image', 'video']) for (const order of ['before', 'after']) {
  test(`superseded ${kind} event (${order} listener) keeps the original wait until current media settles`, async t => {
    const loader = new ContentLoader({ timeout: 60_000 })
    t.after(() => loader.cancelAll())
    const media = document.createElement(kind === 'image' ? 'img' : 'video')
    const eventName = kind === 'image' ? 'load' : 'loadedmetadata'
    let ready = false, failed = false
    if (kind === 'image') Object.defineProperty(media, 'complete', { get: () => ready || failed })
    else {
      Object.defineProperty(media, 'readyState', { get: () => ready ? media.HAVE_METADATA : media.HAVE_NOTHING })
      Object.defineProperty(media, 'error', { get: () => failed ? { code: 4 } : null })
    }
    media.src = '/first'
    const replace = () => { media.src = '/second'; ready = false }
    if (order === 'before') media.addEventListener(eventName, replace, { once: true })
    const listeners = trackListeners(media, t)
    let settled = false
    const pending = loader.waitForContent(media).then(() => { settled = true })
    if (order === 'after') media.addEventListener(eventName, replace, { once: true })
    ready = true
    media.dispatchEvent(new dom.window.Event(eventName))
    await setImmediate()
    media.removeEventListener(eventName, replace)
    assert.equal(settled, false, 'retired resource cannot finish the current media wait')
    if (order === 'before') {
      failed = true
      media.dispatchEvent(new dom.window.Event('error'))
    } else {
      ready = true
      media.dispatchEvent(new dom.window.Event(eventName))
    }
    await pending
    assert.equal(settled, true)
    assert.equal(listeners(), 0)
  })
}

test('cancellation after a superseded media event releases the waiting listeners', async t => {
  const loader = new ContentLoader({ timeout: 60_000 })
  t.after(() => loader.cancelAll())
  const image = document.createElement('img')
  let complete = false
  Object.defineProperty(image, 'complete', { get: () => complete })
  image.src = '/first'
  image.addEventListener('load', () => { image.src = '/second'; complete = false }, { once: true })
  const count = trackListeners(image, t)
  let settled = false
  const pending = loader.waitForContent(image).then(() => { settled = true })
  complete = true
  image.dispatchEvent(new dom.window.Event('load'))
  await setImmediate()
  assert.equal(settled, false)
  assert.equal(count(), 2)
  loader.cancelAll()
  await pending
  assert.equal(count(), 0)
})


for (const cancel of [false, true]) test(`a replacement media resource remains bounded by the initial ${cancel ? 'cancellation' : 'timeout'}`, async t => {
  const timers = new Map()
  let sequence = 0
  t.mock.method(globalThis, 'setTimeout', callback => { timers.set(++sequence, callback); return sequence })
  t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id))
  const loader = new ContentLoader({ timeout: 500 })
  t.after(() => loader.cancelAll())
  const image = document.createElement('img')
  let complete = false
  Object.defineProperty(image, 'complete', { get: () => complete })
  image.src = '/first'
  image.addEventListener('load', () => { image.src = '/second'; complete = false }, { once: true })
  const count = trackListeners(image, t)
  let settled = false
  const pending = loader.waitForContent(image).then(() => { settled = true })
  const [wake] = timers.values()
  assert.equal(timers.size, 1)
  complete = true
  image.dispatchEvent(new dom.window.Event('load'))
  assert.equal(timers.size, 2, 'one original deadline and one event-owned verification')
  const [verificationId, verify] = [...timers.entries()].find(([, callback]) => callback !== wake)
  if (cancel) {
    loader.cancelAll()
    await pending
    assert.equal(timers.size, 0)
    verify()
    assert.equal(timers.size, 0)
    assert.equal(count(), 0)
    return
  }
  timers.delete(verificationId)
  verify()
  await setImmediate()
  assert.equal(settled, false)
  assert.equal(timers.size, 1)
  assert.equal([...timers.values()][0], wake)
  wake()
  await pending
  assert.equal(timers.size, 0)
  assert.equal(count(), 0)
})
