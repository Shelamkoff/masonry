import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { Masonry } from '../src/index.js'

const dom = new JSDOM('<!doctype html><html><body></body></html>')
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.Element = dom.window.Element
globalThis.HTMLElement = dom.window.HTMLElement
globalThis.MouseEvent = dom.window.MouseEvent

class FakeResizeObserver {
  static instances = []
  constructor(callback) {
    this.callback = callback
    this.disconnected = false
    FakeResizeObserver.instances.push(this)
  }
  observe(element) {
    this.element = element
  }
  disconnect() {
    this.disconnected = true
  }
  unobserve() {}
}

class FakeIntersectionObserver {
  static instances = []

  constructor(callback) {
    this.callback = callback
    FakeIntersectionObserver.instances.push(this)
  }
  observe() {}
  unobserve() {}
  disconnect() {}
  intersect(value = true) {
    this.callback([{ isIntersecting: value }])
  }
}

globalThis.ResizeObserver = FakeResizeObserver
globalThis.IntersectionObserver = FakeIntersectionObserver
globalThis.requestAnimationFrame = callback => setTimeout(callback, 0)
globalThis.cancelAnimationFrame = id => clearTimeout(id)

function createContainer(initialWidth = 620) {
  let width = initialWidth
  const container = document.createElement('section')
  container.getBoundingClientRect = () => ({ width })
  document.body.appendChild(container)
  return {
    container,
    setWidth(value) {
      width = value
    },
  }
}

function card(label) {
  const element = document.createElement('article')
  element.textContent = label
  return element
}

const flush = () => new Promise(resolve => setImmediate(resolve))

test('appends, lays out, emits clicks, and returns defensive data objects', async () => {
  const { container } = createContainer()
  const masonry = new Masonry(container, {
    columnWidth: 200,
    gap: 10,
    transitionDuration: 0,
    fadeInDuration: 0,
  })
  const first = card('first')
  const wide = card('wide')

  await masonry.append([
    { id: 'first', element: first, height: 100, colSpan: 1 },
    { id: 'wide', element: wide, height: 80, colSpan: 2 },
  ])

  const wrappers = container.querySelectorAll(':scope > .masonry-item')
  assert.equal(wrappers.length, 2)
  assert.equal(wrappers[0].style.transform, 'translate3d(0px, 0px, 0)')
  assert.equal(wrappers[1].style.transform, 'translate3d(210px, 0px, 0)')
  assert.equal(wrappers[1].style.width, '410px')
  assert.equal(container.style.height, '100px')
  assert.equal(masonry.getColumnCount(), 3)

  const snapshot = masonry.getItems()
  snapshot[0].id = 'changed-outside'
  assert.equal(masonry.getItems()[0].id, 'first')

  let clicked
  masonry.on('item:click', payload => {
    clicked = payload
  })
  first.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  assert.equal(clicked.item.id, 'first')
  assert.equal(clicked.index, 0)

  assert.throws(
    () => masonry.append([{ id: 'first', element: card('duplicate'), height: 10 }]),
    /already in use/,
  )
  masonry.destroy()
})

test('changing the gap recalculates columns without moving a focused card', async t => {
  const { container } = createContainer()
  const masonry = new Masonry(container, { columnWidth: 200, gap: 10 })
  t.after(() => { masonry.destroy(); container.remove() })
  const input = document.createElement('input')
  await masonry.append([{ id: 'editor', element: input, height: 50, colSpan: 1 }])
  const wrapper = input.parentElement
  input.focus()
  assert.equal(masonry.getColumnCount(), 3)
  masonry.setGap(20)
  assert.equal(masonry.getColumnCount(), 2)
  assert.equal(wrapper.style.width, '300px')
  assert.equal(input.parentElement, wrapper)
  assert.equal(document.activeElement, input)
  for (const gap of [-1, NaN, Infinity, '0']) assert.throws(() => masonry.setGap(gap), /gap/)
  assert.equal(masonry.getColumnCount(), 2)
  masonry.setGap(0)
  assert.equal(masonry.getColumnCount(), 3)
  masonry.destroy()
  assert.throws(() => masonry.setGap(10), /destroyed/)
})

test('append snapshots item properties supplied by class getters', async () => {
  const { container } = createContainer()
  const masonry = new Masonry(container, { columnWidth: 200, gap: 10 })
  const element = card('article')
  const meta = { title: 'Details' }
  class Article {
    get id() { return ' article ' }
    get element() { return element }
    get height() { return 75 }
    get colSpan() { return 2 }
    get meta() { return meta }
  }

  try {
    await masonry.append([new Article()])
    const [item] = masonry.getItems()
    assert.equal(item.element, element)
    assert.deepEqual(item, { id: 'article', element, height: 75, colSpan: 2, meta })
    assert.equal(element.parentElement.style.width, '410px')
    assert.equal(container.style.height, '75px')
  } finally {
    masonry.destroy()
  }
})

for (const conflict of ['id', 'element']) {
  test(`append respects a nested reservation of an earlier ${conflict}`, async t => {
    const { container } = createContainer()
    const grid = new Masonry(container, { columnWidth: 200 })
    const first = { id: 'a', element: card('a'), height: 20, colSpan: 1 }
    const nested = { ...first, ...(conflict === 'id' ? { element: card('other') } : { id: 'other' }) }
    let inner, outer
    t.after(async () => {
      await Promise.allSettled([inner, outer])
      grid.destroy()
    })
    const second = {
      get id() { inner = grid.append([nested]); return 'b' },
      element: card('b'), height: 20, colSpan: 1,
    }
    assert.throws(() => { outer = grid.append([first, second]) }, /already in use/)
    await inner
    assert.deepEqual(grid.getItems(), [nested])
    assert.equal(container.querySelector('.masonry-item').firstChild, nested.element)
    await grid.append([{ id: 'b', element: second.element, height: 20, colSpan: 1 }])
    assert.deepEqual(grid.getItems().map(item => item.id), [nested.id, 'b'])
  })
}

test('a rejected append does not poison later queued operations', async () => {
  const { container, setWidth } = createContainer(0)
  const masonry = new Masonry(container, { columnWidth: 200 })
  const failed = card('failed')

  await assert.rejects(
    masonry.append([{ id: 'failed', element: failed, height: 20 }]),
    /measurable width/,
  )
  assert.equal(failed.parentNode, null)

  setWidth(620)
  await masonry.append([{ id: 'valid', element: card('valid'), height: 30 }])
  assert.equal(masonry.getItems().length, 1)
  masonry.destroy()
})

test('destroy is idempotent, unwraps items, and restores container state', async () => {
  const { container } = createContainer()
  container.style.position = 'absolute'
  container.style.height = '24px'
  const masonry = new Masonry(container, { columnWidth: 200 })
  const element = card('preserve me')
  await masonry.append([{ id: 'preserve', element, height: 40 }])

  masonry.destroy()
  masonry.destroy()

  assert.equal(element.parentNode, container)
  assert.equal(container.querySelectorAll('.masonry-item').length, 0)
  assert.equal(container.style.position, 'absolute')
  assert.equal(container.style.height, '24px')
  assert.equal(container.classList.contains('masonry-container'), false)
  assert.throws(() => masonry.layout(), /destroyed/)
})

test('removing an earlier card during a media wait keeps the published indices contiguous', async t => {
  const { container } = createContainer()
  const grid = new Masonry(container, { columnWidth: 200 })
  t.after(() => grid.destroy())
  await grid.append([{ id: 'a', element: card('a'), height: 20, colSpan: 1 }])
  const image = document.createElement('img')
  Object.defineProperty(image, 'complete', { value: false })
  const pending = grid.append([{ id: 'b', element: image }])
  await flush()
  assert.equal(container.contains(image), true)
  grid.remove('a')
  image.dispatchEvent(new dom.window.Event('load'))
  await pending
  await grid.append([{ id: 'c', element: card('c'), height: 20, colSpan: 1 }])
  const wrappers = container.querySelectorAll('.masonry-item')
  assert.deepEqual(Array.from(wrappers, node => node.dataset.masonryIndex), ['0', '1'])
})

test('remove reindexes remaining items and validates ids', async () => {
  const { container } = createContainer()
  const masonry = new Masonry(container, { columnWidth: 200 })
  await masonry.append([
    { id: 'one', element: card('one'), height: 20 },
    { id: 'two', element: card('two'), height: 30 },
  ])

  masonry.remove('one')
  assert.deepEqual(masonry.getItems().map(item => item.id), ['two'])
  assert.equal(container.querySelector('.masonry-item').dataset.masonryIndex, '0')
  assert.throws(() => masonry.remove(' '), TypeError)
  masonry.destroy()
})

test('validates containers, options, and item descriptors', () => {
  const { container } = createContainer()
  assert.throws(() => new Masonry({}, { columnWidth: 200 }), TypeError)
  assert.throws(() => new Masonry('.missing', { columnWidth: 200 }), /not found/)
  assert.throws(() => new Masonry(container), TypeError)
  assert.throws(() => new Masonry(container, { columnWidth: 0 }), RangeError)
  assert.throws(
    () => new Masonry(container, { columnWidth: 200, layoutMode: 'diagonal' }),
    TypeError,
  )

  const masonry = new Masonry(container, { columnWidth: 200 })
  assert.throws(() => masonry.append({}), TypeError)
  assert.throws(() => masonry.append([{ id: '', element: card('x') }]), TypeError)
  assert.throws(
    () => masonry.append([{ id: 'x', element: card('x'), colSpan: 0 }]),
    RangeError,
  )
  masonry.destroy()
})

test('scroll:loadmore has no arguments and scroll:error receives the rejected value', async () => {
  const { container } = createContainer()
  const error = new Error('Failed to load')
  const grid = new Masonry(container, {
    columnWidth: 200,
    loadMore: () => Promise.reject(error),
  })
  const events = []
  grid.on('scroll:loadmore', (...args) => events.push(['load', ...args]))
  grid.on('scroll:error', (...args) => events.push(['error', ...args]))
  try {
    FakeIntersectionObserver.instances.at(-1).intersect()
    await flush()
    assert.deepEqual(events, [['load'], ['error', error]])
  } finally {
    grid.destroy()
  }
})

test('stops infinite loading when loadMore returns false', async () => {
  FakeIntersectionObserver.instances = []
  const { container } = createContainer()
  let calls = 0
  const masonry = new Masonry(container, {
    columnWidth: 200,
    loadMore() {
      calls += 1
      return false
    },
  })
  const observer = FakeIntersectionObserver.instances.at(-1)

  observer.intersect()
  await flush()
  await flush()
  observer.intersect()
  await flush()
  await flush()

  assert.equal(calls, 1)
  masonry.destroy()
})

test('rejects the container and its ancestors without moving existing DOM', () => {
  const { container } = createContainer()
  const masonry = new Masonry(container, { columnWidth: 200 })
  const parent = container.parentNode
  for (const element of [container, parent]) {
    assert.throws(
      () => masonry.append([{ id: 'invalid', element, height: 20, colSpan: 1 }]),
      /container|ancestor/,
    )
    assert.equal(container.parentNode, parent)
  }
  assert.equal(container.children.length, 0)
  masonry.destroy()
})

test('rejects nested item elements in one batch without changing their structure', () => {
  const { container } = createContainer()
  const masonry = new Masonry(container, { columnWidth: 200 })
  const outer = card('outer')
  const inner = card('inner')
  outer.appendChild(inner)
  assert.throws(() => masonry.append([
    { id: 'outer', element: outer },
    { id: 'inner', element: inner },
  ]), /nested|overlap/)
  assert.equal(inner.parentNode, outer)
  assert.equal(outer.parentNode, null)
  masonry.destroy()
})

test('invalid sparse batches do not reserve otherwise valid item IDs', async () => {
  const { container } = createContainer()
  const masonry = new Masonry(container, { columnWidth: 200 })
  const item = { id: 'reusable', element: card('reusable'), height: 20, colSpan: 1 }
  const sparse = [item]
  sparse.length = 2
  assert.throws(() => masonry.append(sparse), TypeError)
  await masonry.append([item])
  assert.equal(masonry.getItems()[0].id, 'reusable')
  masonry.destroy()
})

test('a published layout stays visible and consistent when the animation frame is unavailable', async t => {
  const { container } = createContainer(200)
  const grid = new Masonry(container, { columnWidth: 200, gap: 10 })
  t.after(() => grid.destroy())
  const heights = []
  grid.on('layout:complete', event => heights.push(event.containerHeight))
  await grid.append([{ id: 'existing', element: card('existing'), height: 100, colSpan: 1 }])

  const next = card('next')
  const request = t.mock.method(globalThis, 'requestAnimationFrame', () => { throw new Error('frame unavailable') })
  await grid.append([{ id: 'next', element: next, height: 100, colSpan: 1 }])
  assert.deepEqual(heights, [100, 210])
  assert.deepEqual(grid.getItems().map(item => item.id), ['existing', 'next'])
  assert.equal(container.style.height, '210px')
  assert.ok(next.parentElement.classList.contains('masonry-item--visible'))

  request.mock.restore()
  grid.remove('existing')
  assert.equal(container.style.height, '100px')
})

test('destroy while requesting a reveal frame also cancels the returned frame', async t => {
  const { container } = createContainer()
  const grid = new Masonry(container, { columnWidth: 200 })
  t.after(() => grid.destroy())
  const frames = new Map()
  t.mock.method(globalThis, 'requestAnimationFrame', callback => {
    frames.set(0, callback)
    grid.destroy()
    return 0
  })
  t.mock.method(globalThis, 'cancelAnimationFrame', id => frames.delete(id))
  const element = card('keep')
  await grid.append([{ id: 'keep', element, height: 20, colSpan: 1 }])
  assert.equal(element.parentNode, container)
  assert.equal(frames.size, 0)
})

test('destroy from layout:complete leaves no new animation frames behind', async () => {
  const { container } = createContainer()
  const masonry = new Masonry(container, { columnWidth: 200 })
  const element = card('keep')
  const originalRequest = globalThis.requestAnimationFrame
  let scheduled = 0
  globalThis.requestAnimationFrame = callback => {
    scheduled += 1
    return originalRequest(callback)
  }
  try {
    masonry.once('layout:complete', () => masonry.destroy())
    await masonry.append([{ id: 'keep', element, height: 20, colSpan: 1 }])
    assert.equal(scheduled, 0)
    assert.equal(element.parentNode, container)
  } finally {
    globalThis.requestAnimationFrame = originalRequest
    masonry.destroy()
  }
})

test('destroy from scroll:loadmore prevents the user loader from starting', async () => {
  const { container } = createContainer()
  let loads = 0
  const masonry = new Masonry(container, {
    columnWidth: 200,
    loadMore() { loads += 1 },
  })
  masonry.on('scroll:loadmore', () => masonry.destroy())
  FakeIntersectionObserver.instances.at(-1).intersect()
  await flush()
  assert.equal(loads, 0)
})

test('restores inline style priorities after destroy', () => {
  const { container } = createContainer()
  container.style.setProperty('height', '24px', 'important')
  container.style.setProperty('position', 'absolute', 'important')
  const masonry = new Masonry(container, { columnWidth: 200 })
  masonry.destroy()
  assert.equal(container.style.getPropertyPriority('height'), 'important')
  assert.equal(container.style.getPropertyPriority('position'), 'important')
})

test('does not commit a pending item that the caller has moved out of its wrapper', async () => {
  const { container } = createContainer()
  const masonry = new Masonry(container, { columnWidth: 200, contentLoadTimeout: 50 })
  const image = document.createElement('img')
  Object.defineProperty(image, 'complete', { value: false })
  const destination = document.createElement('aside')
  document.body.appendChild(destination)
  const operation = masonry.append([{ id: 'moving', element: image }])
  await flush()
  destination.appendChild(image)
  image.dispatchEvent(new dom.window.Event('load'))
  await assert.rejects(operation, /moved|wrapper/)
  assert.equal(image.parentNode, destination)
  assert.equal(container.children.length, 0)
  assert.equal(masonry.getItems().length, 0)
  masonry.destroy()
})

test('a card disconnected during append can destroy the grid without reconnecting inside it', async () => {
  const { container } = createContainer()
  const originalParent = document.createElement('aside')
  document.body.append(originalParent)
  const masonry = new Masonry(container, { columnWidth: 200 })
  const connections = []
  let onConnect = element => connections.push(element.parentElement)
  let onDisconnect = () => masonry.destroy()
  dom.window.customElements.define('grid-aborting-card', class extends dom.window.HTMLElement {
    connectedCallback() { onConnect?.(this) }
    disconnectedCallback() { onDisconnect?.() }
  })
  const element = document.createElement('grid-aborting-card')
  originalParent.append(element)
  try {
    await assert.rejects(masonry.append([{ id: 'moved', element, height: 20, colSpan: 1 }]), /destroyed/)
    assert.equal(element.parentElement, originalParent)
    assert.deepEqual(connections, [originalParent, originalParent])
    assert.equal(container.childElementCount, 0)
  } finally {
    onConnect = undefined
    onDisconnect = undefined
    masonry.destroy()
    container.remove()
    originalParent.remove()
  }
})

test('waits for the media in a batch concurrently while keeping append order', async () => {
  const { container } = createContainer()
  const masonry = new Masonry(container, { columnWidth: 200, contentLoadTimeout: 1000 })
  const first = document.createElement('img')
  const second = document.createElement('img')
  Object.defineProperty(first, 'complete', { value: false })
  Object.defineProperty(second, 'complete', { value: false })
  const batch = masonry.append([
    { id: 'first', element: first },
    { id: 'second', element: second },
  ])
  const next = masonry.append([{ id: 'next', element: card('next'), height: 10, colSpan: 1 }])
  const settled = Promise.allSettled([batch, next])
  try {
    await flush()
    assert.equal(container.contains(first), true)
    assert.equal(container.contains(second), true)
    second.dispatchEvent(new dom.window.Event('load'))
    first.dispatchEvent(new dom.window.Event('load'))
    await batch
    await next
    assert.deepEqual(masonry.getItems().map(item => item.id), ['first', 'second', 'next'])
  } finally {
    masonry.destroy()
    await settled
  }
})

test('does not wait for media when fixed geometry makes it unnecessary', async () => {
  const { container } = createContainer()
  const masonry = new Masonry(container, {
    columnWidth: 200, autoColSpan: false, contentLoadTimeout: 1000,
  })
  const image = document.createElement('img')
  Object.defineProperty(image, 'complete', { value: false })
  let done = false
  const operation = masonry.append([{ id: 'fixed', element: image, height: 30 }])
    .then(() => { done = true })
  const settled = Promise.allSettled([operation])
  try {
    await flush()
    assert.equal(done, true)
    assert.equal(container.style.height, '30px')
  } finally {
    masonry.destroy()
    await settled
  }
})

test('append accepts adopted elements created in another document', async () => {
  const { container } = createContainer()
  const foreign = new JSDOM('<!doctype html><article>foreign card</article>')
  const element = foreign.window.document.querySelector('article')
  const masonry = new Masonry(container, { columnWidth: 200 })
  try {
    await masonry.append([{ id: 'foreign', element, height: 30 }])
    assert.equal(element.ownerDocument, document)
    assert.equal(masonry.getItems()[0].element, element)
  } finally {
    masonry.destroy()
    foreign.window.close()
  }
})

for (const failing of ['resize', 'intersection']) {
  test(`destroy restores the grid even if the ${failing} observer fails to disconnect`, async () => {
    const { container } = createContainer()
    container.style.setProperty('height', '22px', 'important')
    const masonry = new Masonry(container, { columnWidth: 200, loadMore: () => false })
    const element = card('survivor')
    await masonry.append([{ id: 'one', element, height: 75 }])
    const [content, resize] = FakeResizeObserver.instances.slice(-2)
    const observer = failing === 'resize' ? resize : FakeIntersectionObserver.instances.at(-1)
    const failure = new Error('disconnect failed')
    observer.disconnect = () => { throw failure }
    let notifications = 0
    masonry.on('layout:complete', () => { notifications++ })
    assert.throws(() => masonry.destroy(), error => error === failure)
    assert.doesNotThrow(() => masonry.destroy())
    masonry.emit('layout:complete')
    assert.equal(notifications, 0)
    assert.equal(content.disconnected, true)
    assert.deepEqual([...container.childNodes], [element])
    assert.equal(container.classList.contains('masonry-container'), false)
    assert.equal(container.style.height, '22px')
    assert.equal(container.style.getPropertyPriority('height'), 'important')
  })
}

test('failed setup retains the original error when rollback also fails', t => {
  const { container } = createContainer()
  const failure = new Error('observe failed')
  t.mock.method(FakeResizeObserver.prototype, 'observe', () => { throw failure })
  t.mock.method(FakeResizeObserver.prototype, 'disconnect', () => { throw new Error('cleanup failed') })
  assert.throws(() => new Masonry(container, { columnWidth: 200 }), error => error === failure)
  assert.equal(container.style.position, '')
  assert.equal(container.classList.contains('masonry-container'), false)
})

test('a failed item observer publishes no layout and restores all original owners even if unobserve fails', async t => {
  const { container } = createContainer()
  const masonry = new Masonry(container, { columnWidth: 200 })
  t.after(() => masonry.destroy())
  const original = card('original')
  await masonry.append([{ id: 'existing', element: original, height: 24, colSpan: 1 }])
  const source = document.createElement('aside')
  const first = card('first')
  const last = card('last')
  source.append(first, last)
  const next = [{ id: 'next', element: first, height: 100 }, { id: 'last', element: last, height: 200 }]
  const failure = new Error('observe failed')
  const observer = FakeResizeObserver.instances.at(-1)
  const observe = t.mock.method(observer, 'observe', () => { throw failure })
  const unobserve = t.mock.method(observer, 'unobserve', () => { throw new Error('unobserve failed') })
  const published = []
  masonry.on('layout:complete', event => published.push(event.containerHeight))
  await assert.rejects(masonry.append(next), error => error === failure)
  assert.deepEqual(published, [])
  assert.deepEqual([...source.children], [first, last])
  assert.equal(container.style.height, '24px')
  assert.deepEqual(masonry.getItems().map(item => item.id), ['existing'])
  observe.mock.restore()
  unobserve.mock.restore()
  await masonry.append(next)
  assert.deepEqual(masonry.getItems().map(item => item.id), ['existing', 'next', 'last'])
})

test('remove still detaches the wrapper and reflows surviving cards if unobserve fails', async t => {
  const { container } = createContainer(200)
  const masonry = new Masonry(container, { columnWidth: 200 })
  t.after(() => masonry.destroy())
  const first = card('first')
  const last = card('last')
  await masonry.append([{ id: 'first', element: first, height: 10 }, { id: 'last', element: last, height: 32 }])
  const failure = new Error('unobserve failed')
  t.mock.method(FakeResizeObserver.instances.at(-1), 'unobserve', () => { throw failure })
  assert.throws(() => masonry.remove('first'), error => error === failure)
  assert.equal(first.parentNode, null)
  assert.equal(container.children.length, 1)
  assert.equal(container.style.height, '32px')
  assert.equal(last.parentNode.dataset.masonryIndex, '0')
})

test('constructor rolls back container state when observer setup fails', () => {
  const { container } = createContainer()
  container.style.position = 'absolute'
  container.style.height = '24px'
  const OriginalObserver = globalThis.ResizeObserver
  let disconnected = false
  globalThis.ResizeObserver = class {
    observe() { throw new Error('observe failed') }
    disconnect() { disconnected = true }
  }
  try {
    assert.throws(() => new Masonry(container, { columnWidth: 200 }), /observe failed/)
    assert.equal(disconnected, true)
    assert.equal(container.classList.contains('masonry-container'), false)
    assert.equal(container.style.position, 'absolute')
    assert.equal(container.style.height, '24px')
  } finally {
    globalThis.ResizeObserver = OriginalObserver
  }
})

test('destroy preserves a committed element moved to a new owner', async () => {
  const { container } = createContainer()
  const masonry = new Masonry(container, { columnWidth: 200 })
  const element = card('moved')
  await masonry.append([{ id: 'moved', element, height: 20, colSpan: 1 }])
  const destination = document.createElement('aside')
  document.body.appendChild(destination)
  destination.appendChild(element)
  masonry.destroy()
  assert.equal(element.parentNode, destination)
  assert.equal(container.children.length, 0)
})

test('auto-detected column spans grow again when the container becomes wider', async () => {
  const { container, setWidth } = createContainer(200)
  const masonry = new Masonry(container, { columnWidth: 200, gap: 10 })
  const image = document.createElement('img')
  Object.defineProperty(image, 'naturalWidth', { value: 800 })
  await masonry.append([{ id: 'image', element: image, height: 40 }])
  assert.equal(masonry.getItems()[0].colSpan, 1)
  setWidth(830)
  masonry.layout()
  assert.equal(masonry.getItems()[0].colSpan, 4)
  assert.equal(image.parentElement.style.width, '830px')
  masonry.destroy()
})

test('content changes after append update following positions without a container resize', async () => {
  const { container } = createContainer(200)
  const masonry = new Masonry(container, { columnWidth: 200, gap: 10 })
  let height = 20
  const first = card('dynamic content')
  const second = card('following card')
  await masonry.append([
    { id: 'first', element: first, colSpan: 1 },
    { id: 'second', element: second, height: 20, colSpan: 1 },
  ])
  Object.defineProperty(first.parentElement, 'offsetHeight', { get: () => height })
  masonry.layout()
  assert.equal(second.parentElement.style.transform, 'translate3d(0px, 30px, 0)')
  height = 70
  FakeResizeObserver.instances.at(-1).callback([
    { target: first.parentElement, contentRect: { width: 200, height } },
  ])
  await new Promise(resolve => setTimeout(resolve, 130))
  assert.equal(second.parentElement.style.transform, 'translate3d(0px, 80px, 0)')
  assert.equal(container.style.height, '100px')
  masonry.destroy()
})

test('clicks on elements adopted from another document reach item:click', async () => {
  const { container } = createContainer()
  const foreign = new JSDOM('<!doctype html><article>foreign click</article>')
  const element = foreign.window.document.querySelector('article')
  const masonry = new Masonry(container, { columnWidth: 200 })
  try {
    await masonry.append([{ id: 'foreign', element, height: 30, colSpan: 1 }])
    let clicked
    masonry.on('item:click', event => { clicked = event.item.id })
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    assert.equal(clicked, 'foreign')
  } finally {
    masonry.destroy()
    foreign.window.close()
  }
})

test('remove normalizes IDs in the same way as append', async () => {
  const { container } = createContainer()
  const masonry = new Masonry(container, { columnWidth: 200 })
  await masonry.append([{ id: ' padded ', element: card('padded'), height: 20, colSpan: 1 }])
  masonry.remove(' padded ')
  assert.equal(masonry.getItems().length, 0)
  assert.equal(container.children.length, 0)
  masonry.destroy()
})

test('remove completes when the detached card tears down its grid', async () => {
  const { container } = createContainer()
  const masonry = new Masonry(container, { columnWidth: 200 })
  let onDisconnect = () => masonry.destroy()
  dom.window.customElements.define('grid-owner-card', class extends dom.window.HTMLElement {
    disconnectedCallback() { onDisconnect?.() }
  })
  const removed = document.createElement('grid-owner-card')
  const retained = card('retained')
  try {
    await masonry.append([
      { id: 'removed', element: removed, height: 20, colSpan: 1 },
      { id: 'retained', element: retained, height: 20, colSpan: 1 },
    ])
    assert.doesNotThrow(() => masonry.remove('removed'))
    assert.equal(removed.parentNode, null)
    assert.deepEqual([...container.children], [retained])
  } finally {
    masonry.destroy()
    onDisconnect = undefined
    container.remove()
  }
})

test('a stale rearm frame cannot resume loading after a newer callback returned false', async () => {
  const { container } = createContainer()
  const request = globalThis.requestAnimationFrame
  const cancel = globalThis.cancelAnimationFrame
  const frames = new Map()
  let nextFrame = 0
  globalThis.requestAnimationFrame = callback => { frames.set(++nextFrame, callback); return nextFrame }
  globalThis.cancelAnimationFrame = id => frames.delete(id)
  let loads = 0
  const masonry = new Masonry(container, {
    columnWidth: 200,
    async loadMore() {
      loads += 1
      if (loads === 1) {
        await masonry.append([{ id: 'first', element: card('first'), height: 20, colSpan: 1 }])
        return true
      }
      return false
    },
  })
  try {
    const observer = FakeIntersectionObserver.instances.at(-1)
    observer.intersect()
    await flush()
    assert.equal(loads, 1)
    observer.intersect()
    await flush()
    assert.equal(loads, 2)
    for (const callback of frames.values()) callback()
    observer.intersect()
    await flush()
    assert.equal(loads, 2)
  } finally {
    masonry.destroy()
    globalThis.requestAnimationFrame = request
    globalThis.cancelAnimationFrame = cancel
  }
})

test('late image loading updates automatic spans even when its displayed height is fixed', async () => {
  const { container } = createContainer()
  const masonry = new Masonry(container, { columnWidth: 200, gap: 10, contentLoadTimeout: 0 })
  const image = document.createElement('img')
  let naturalWidth = 0
  Object.defineProperty(image, 'complete', { value: false })
  Object.defineProperty(image, 'naturalWidth', { get: () => naturalWidth })
  image.style.cssText = 'display:block;width:100%;height:100px'
  await masonry.append([{ id: 'late', element: image, height: 100 }])
  assert.equal(masonry.getItems()[0].colSpan, 1)
  naturalWidth = 600
  image.dispatchEvent(new dom.window.Event('load'))
  await new Promise(resolve => setTimeout(resolve, 130))
  assert.equal(masonry.getItems()[0].colSpan, 3)
  assert.equal(image.parentElement.style.width, '620px')
  masonry.destroy()
})

test('relayout reports the new column count once and leaves independent listeners intact', async () => {
  const { container, setWidth } = createContainer()
  const grid = new Masonry(container, { columnWidth: 200, gap: 10, transitionDuration: 0, fadeInDuration: 0 })
  try {
    await grid.append([
      { id: 'a', element: card('A'), height: 100 },
      { id: 'b', element: card('B'), height: 60 },
    ])
    const notifications = []
    const listen = event => notifications.push(event.columnCount)
    grid.on('layout:complete', listen)
    grid.once('layout:complete', event => notifications.push(event.containerHeight))
    setWidth(200)
    grid.layout()
    grid.off('layout:complete', listen)
    setWidth(620)
    grid.layout()
    assert.deepEqual(notifications, [1, 170])
    assert.equal(grid.getColumnCount(), 3)
    assert.equal(container.style.height, '100px')
  } finally { grid.destroy(); container.remove() }
})

test('a queued container resize lays out only surviving cards and cannot revive an unmounted grid', { timeout: 3000 }, async () => {
  const { container, setWidth } = createContainer(620)
  const start = FakeResizeObserver.instances.length
  const grid = new Masonry(container, { columnWidth: 200, gap: 10, transitionDuration: 0, fadeInDuration: 0 })
  try {
    await grid.append(['one', 'two', 'three'].map(id => ({ id, element: card(id), height: 100 })))
    const notify = () => {
      for (const observer of FakeResizeObserver.instances.slice(start)) observer.callback([{ target: container }])
    }
    assert.equal(grid.getColumnCount(), 3)
    setWidth(200)
    notify()
    grid.remove('two')
    const next = new Promise(resolve => grid.once('layout:complete', resolve))
    setWidth(210)
    notify()
    await next
    assert.deepEqual(grid.getItems().map(item => item.id), ['one', 'three'])
    assert.equal(grid.getColumnCount(), 1)
    assert.equal(container.style.height, '210px')
    setWidth(620)
    notify()
    grid.destroy()
    notify()
    await new Promise(resolve => setTimeout(resolve, 130))
    assert.equal(container.querySelector('.masonry-item'), null)
    assert.equal(container.style.height, '')
  } finally { grid.destroy(); container.remove() }
})
