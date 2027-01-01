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

test('event handlers run detached and bound callbacks preserve receiver and removal identity', async () => {
  const { container } = createContainer()
  const masonry = new Masonry(container, { columnWidth: 200, gap: 10 })
  const element = card('receiver')
  const observed = []
  const receiver = {
    layouts: [],
    clicks: [],
    layout(payload) { this.layouts.push(payload.columnCount) },
    click(payload) { this.clicks.push(payload.item.id) },
  }
  const layout = receiver.layout.bind(receiver)
  const click = receiver.click.bind(receiver)
  try {
    masonry.on('layout:complete', function (payload) {
      observed.push([this, payload.columnCount])
    })
    masonry.on('layout:complete', layout)
    masonry.once('layout:complete', layout)
    masonry.on('item:click', function (payload) {
      observed.push([this, payload.item.id])
    })
    masonry.on('item:click', click)
    masonry.once('item:click', click)
    // An unbound method is a different identity and off never calls it.
    masonry.off('layout:complete', receiver.layout)
    masonry.off('item:click', receiver.click)
    await masonry.append([{ id: 'receiver', element, height: 20, colSpan: 1 }])
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    masonry.layout()
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    assert.deepEqual(receiver.layouts, [3, 3, 3])
    assert.deepEqual(receiver.clicks, ['receiver', 'receiver', 'receiver'])
    masonry.off('layout:complete', layout)
    masonry.off('item:click', click)
    masonry.layout()
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    assert.deepEqual(receiver.layouts, [3, 3, 3])
    assert.deepEqual(receiver.clicks, ['receiver', 'receiver', 'receiver'])
    assert.deepEqual(observed, [
      [undefined, 3], [undefined, 'receiver'],
      [undefined, 3], [undefined, 'receiver'],
      [undefined, 3], [undefined, 'receiver'],
    ])
  } finally { masonry.destroy(); container.remove() }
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

test('destroy unwraps detached custom cards and still restores the surviving grid', async () => {
  const { container } = createContainer(200)
  container.style.cssText = 'height:5px!important;position:absolute!important'
  const grid = new Masonry(container, { columnWidth: 200, gap: 10 })
  const failure = new Error('card removal hook rejected')
  dom.window.customElements.define('grid-detached-remove-card', class extends dom.window.HTMLElement {
    remove() { throw failure }
  })
  const first = document.createElement('grid-detached-remove-card')
  const second = card('survivor')
  const moved = card('moved')
  const destination = document.createElement('aside')
  try {
    await grid.append([
      { id: 'first', element: first, height: 50, colSpan: 1 },
      { id: 'second', element: second, height: 25, colSpan: 1 },
      { id: 'moved', element: moved, height: 30, colSpan: 1 },
    ])
    first.parentElement.remove()
    destination.appendChild(moved)
    assert.doesNotThrow(() => grid.destroy())
    assert.equal(first.parentNode, null)
    assert.equal(second.parentNode, container)
    assert.equal(moved.parentNode, destination)
    assert.equal(container.querySelectorAll('.masonry-item').length, 0)
    assert.equal(container.style.height, '5px')
    assert.equal(container.style.position, 'absolute')
    assert.equal(container.style.getPropertyPriority('height'), 'important')
    assert.equal(container.style.getPropertyPriority('position'), 'important')
    assert.ok(!container.classList.contains('masonry-container'))
    assert.doesNotThrow(() => grid.destroy())
  } finally {
    grid.destroy()
    container.remove()
  }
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

const optionalNumericOptions = [
  'gap', 'transitionDuration', 'fadeInDuration', 'infiniteScrollThreshold', 'contentLoadTimeout',
]
for (const name of optionalNumericOptions) test(`numeric option ${name} rejects explicit null before acquiring the host`, () => {
  const { container } = createContainer(320)
  const child = container.appendChild(card('owned by host'))
  container.className = 'existing-host'
  container.style.cssText = 'height:7px;position:static'
  const original = container.style.cssText
  const resizes = FakeResizeObserver.instances.length
  const intersections = FakeIntersectionObserver.instances.length
  let reads = 0
  try {
    for (const value of [null, NaN, Infinity, -1, false, '0']) {
      const options = { columnWidth: 100, get [name]() { reads++; return value } }
      let unexpected
      try {
        assert.throws(() => { unexpected = new Masonry(container, options) }, { name: 'RangeError', message: new RegExp(name) })
      } finally { unexpected?.destroy() }
      assert.equal(container.className, 'existing-host')
      assert.equal(container.style.cssText, original)
      assert.equal(container.children.length, 1)
      assert.equal(child.parentElement, container)
      assert.equal(FakeResizeObserver.instances.length, resizes)
      assert.equal(FakeIntersectionObserver.instances.length, intersections)
    }
    assert.equal(reads, 6, 'each supplied option is read once')
  } finally { container.remove() }
})

for (const value of [undefined, 0, 10]) test(`numeric defaults preserve ${String(value)} and single getter reads`, async () => {
  const { container } = createContainer(320)
  const reads = Object.fromEntries(optionalNumericOptions.map(name => [name, 0]))
  const options = { columnWidth: 100, layoutMode: null, autoColSpan: null, transitionEasing: null }
  for (const name of optionalNumericOptions) {
    Object.defineProperty(options, name, { get() { reads[name]++; return value } })
  }
  const grid = new Masonry(container, options)
  try {
    await grid.append(['a', 'b', 'c'].map(id => ({ id, element: card(id), height: 20, colSpan: 1 })))
    assert.deepEqual(reads, Object.fromEntries(optionalNumericOptions.map(name => [name, 1])))
    assert.equal(grid.getColumnCount(), value === undefined ? 2 : 3)
    const expected = value === undefined ? 168 : value === 0 ? 320 / 3 : 110
    const second = container.querySelectorAll('.masonry-item')[1]
    assert.equal(second.style.transform, `translate3d(${expected}px, 0px, 0)`)
  } finally { grid.destroy(); container.remove() }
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

test('loadMore is a detached callback and explicitly bound application methods keep their receiver', async () => {
  const values = []
  const application = {
    calls: 0,
    loadMore() {
      this.calls += 1
      values.push(this)
      return false
    },
  }
  for (const loadMore of [
    function () {
      values.push(this)
      return false
    },
    application.loadMore.bind(application),
  ]) {
    const { container } = createContainer()
    const grid = new Masonry(container, { columnWidth: 200, loadMore })
    try {
      FakeIntersectionObserver.instances.at(-1).intersect()
      await flush()
      FakeIntersectionObserver.instances.at(-1).intersect(false)
      FakeIntersectionObserver.instances.at(-1).intersect()
      await flush()
    } finally { grid.destroy(); container.remove() }
  }
  assert.deepEqual(values, [undefined, application])
  assert.equal(application.calls, 1)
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
  Object.defineProperty(image, 'complete', { configurable: true, value: false })
  const destination = document.createElement('aside')
  document.body.appendChild(destination)
  const operation = masonry.append([{ id: 'moving', element: image }])
  await flush()
  destination.appendChild(image)
  Object.defineProperty(image, 'complete', { value: true })
  image.dispatchEvent(new dom.window.Event('load'))
  await assert.rejects(operation, /moved|wrapper/)
  assert.equal(image.parentNode, destination)
  assert.equal(container.children.length, 0)
  assert.equal(masonry.getItems().length, 0)
  masonry.destroy()
})

test('rollback preserves the parent selected by a disconnecting custom card', async () => {
  const { container } = createContainer(200)
  const origin = document.createElement('aside')
  const destination = document.createElement('aside')
  document.body.append(origin, destination)
  dom.window.customElements.define('grid-rollback-rehome-card', class extends dom.window.HTMLElement {
    disconnectedCallback() {
      if (!this.parentNode) destination.append(this)
    }
  })
  const stable = card('stable')
  const adopted = document.createElement('grid-rollback-rehome-card')
  const moved = card('moved')
  origin.append(stable, adopted, moved)
  const grid = new Masonry(container, { columnWidth: 200 })
  try {
    const operation = grid.append([stable, adopted, moved].map((element, index) => ({
      id: String(index), element, height: 20, colSpan: 1,
    })))
    await Promise.resolve()
    destination.append(moved)
    await assert.rejects(operation, /moved out of its wrapper/)
    assert.deepEqual([...origin.children].map(node => node.textContent), ['stable'])
    assert.equal(adopted.parentNode, destination)
    assert.equal(moved.parentNode, destination)
    assert.equal(container.querySelector('.masonry-item'), null)
    assert.deepEqual(grid.getItems(), [])
    await grid.append([{ id: '0', element: stable, height: 20, colSpan: 1 }])
    assert.equal(grid.getItems()[0].element, stable)
  } finally { grid.destroy(); container.remove(); origin.remove(); destination.remove() }
})

test('rollback restores all cards when a card has a throwing public removal hook', async () => {
  const { container } = createContainer(200)
  const grid = new Masonry(container, { columnWidth: 200, gap: 10, contentLoadTimeout: 60_000 })
  const originalParent = document.createElement('aside')
  const destination = document.createElement('aside')
  const failure = new Error('card removal hook rejected')
  dom.window.customElements.define('grid-rollback-hook-card', class extends dom.window.HTMLElement {
    remove() { throw failure }
  })
  const first = card('first')
  const second = document.createElement('grid-rollback-hook-card')
  const pending = document.createElement('img')
  Object.defineProperty(pending, 'complete', { configurable: true, value: false })
  originalParent.append(first, second, pending)
  const operation = grid.append([
    { id: 'first', element: first, height: 50, colSpan: 1 },
    { id: 'second', element: second, height: 25, colSpan: 1 },
    { id: 'pending', element: pending },
  ])
  try {
    await flush()
    destination.appendChild(pending)
    Object.defineProperty(pending, 'complete', { value: true })
    pending.dispatchEvent(new dom.window.Event('load'))
    await assert.rejects(operation, /moved out of its wrapper/)
    assert.deepEqual([...originalParent.children], [first, second])
    assert.equal(pending.parentElement, destination)
    assert.equal(container.querySelectorAll('.masonry-item').length, 0)
    assert.deepEqual(grid.getItems(), [])
    await grid.append([{ id: 'first', element: first, height: 15, colSpan: 1 }])
    assert.equal(grid.getItems()[0].element, first)
  } finally {
    grid.destroy()
    container.remove()
  }
})

for (const order of [['a', 'pending', 'c'], ['c', 'pending', 'a'], ['pending', 'a', 'c']]) {
  for (const moved of [['pending'], ['c'], ['pending', 'c']]) {
    test(`failed append restores surviving sibling order (${order.join(',')}; moved ${moved.join(',')})`, async () => {
      const { container } = createContainer(450)
      const grid = new Masonry(container, { columnWidth: 140, gap: 10, autoColSpan: false, contentLoadTimeout: 5000 })
      const source = document.createElement('aside'), destination = document.createElement('aside')
      const before = card('before'), a = card('a'), pending = document.createElement('img'), c = card('c'), after = card('after')
      const cards = { a, pending, c }
      Object.defineProperty(pending, 'complete', { configurable: true, value: false })
      source.append(before, a, pending, c, after)
      let layouts = 0
      grid.on('layout:complete', () => layouts++)
      const operation = grid.append(order.map(id => ({ id, element: cards[id], colSpan: 1, ...(id === 'pending' ? {} : { height: 30 }) })))
      try {
        await flush()
        for (const id of moved) destination.append(cards[id])
        Object.defineProperty(pending, 'complete', { value: true })
        pending.dispatchEvent(new dom.window.Event('load'))
        await assert.rejects(operation, /moved out of its wrapper/)
        const expected = [before, a, pending, c, after].filter(el => !moved.some(id => cards[id] === el))
        assert.equal(source.childElementCount, expected.length)
        assert.ok(expected.every((element, index) => source.children[index] === element), 'restore surviving node identities before the original live successor')
        assert.equal(destination.childElementCount, moved.length)
        assert.ok(moved.every((id, index) => destination.children[index] === cards[id]), 'caller retains the moved node identities')
        assert.deepEqual(grid.getItems(), [])
        assert.equal(container.querySelectorAll('.masonry-item').length, 0)
        assert.equal(layouts, 0)
        await grid.append([{ id: 'a', element: a, height: 20, colSpan: 1 }])
        assert.equal(grid.getItems()[0].element, a)
        assert.equal(container.querySelectorAll('.masonry-item').length, 1)
      } finally { grid.destroy(); container.remove() }
    })
  }
}

test('rollback does not chase a caller-owned anchor without a recorded successor in the same parent', async () => {
  const { container } = createContainer(200)
  const grid = new Masonry(container, { columnWidth: 200, autoColSpan: false, contentLoadTimeout: 5000 })
  const source = document.createElement('aside'), other = document.createElement('aside'), destination = document.createElement('aside')
  const before = card('before'), a = card('a'), unrelated = card('unrelated'), after = card('after'), pending = document.createElement('img')
  Object.defineProperty(pending, 'complete', { configurable: true, value: false })
  source.append(before, a, unrelated, after)
  other.append(pending)
  try {
    const operation = grid.append([{ id: 'a', element: a, height: 30, colSpan: 1 }, { id: 'pending', element: pending, colSpan: 1 }])
    await flush()
    destination.append(unrelated, pending)
    Object.defineProperty(pending, 'complete', { value: true })
    pending.dispatchEvent(new dom.window.Event('load'))
    await assert.rejects(operation, /moved out of its wrapper/)
    // The vanished unrelated anchor has no captured batch successor. Keep
    // the previous append-at-end fallback and never follow its live tree.
    assert.equal(source.childElementCount, 3)
    assert.equal(source.children[0], before)
    assert.equal(source.children[1], after)
    assert.equal(source.children[2], a)
    assert.equal(destination.children[0], unrelated)
    assert.equal(destination.children[1], pending)
    assert.equal(container.querySelectorAll('.masonry-item').length, 0)
    assert.deepEqual(grid.getItems(), [])
  } finally { grid.destroy(); container.remove() }
})

test('rollback does not use a recorded successor from another origin parent', async () => {
  const { container } = createContainer(200)
  const grid = new Masonry(container, { columnWidth: 200, autoColSpan: false, contentLoadTimeout: 5000 })
  const source = document.createElement('aside'), other = document.createElement('aside'), destination = document.createElement('aside')
  document.body.append(source, other, destination)
  const before = card('before'), b = card('b'), after = card('after'), otherBefore = card('other-before'), otherAfter = card('other-after'), pending = document.createElement('img')
  let armed = false
  dom.window.customElements.define('grid-rollback-parent-card', class extends dom.window.HTMLElement {
    disconnectedCallback() {
      if (!armed) return
      armed = false
      other.insertBefore(b, otherAfter)
    }
  })
  const a = document.createElement('grid-rollback-parent-card')
  Object.defineProperty(pending, 'complete', { configurable: true, value: false })
  source.append(before, a, b, after)
  other.append(otherBefore, otherAfter, pending)
  try {
    armed = true
    const operation = grid.append([{ id: 'a', element: a, height: 30, colSpan: 1 }, { id: 'b', element: b, height: 30, colSpan: 1 }, { id: 'pending', element: pending, colSpan: 1 }])
    await flush()
    assert.equal(armed, false)
    destination.append(b, pending)
    Object.defineProperty(pending, 'complete', { value: true })
    pending.dispatchEvent(new dom.window.Event('load'))
    await assert.rejects(operation, /moved out of its wrapper/)
    assert.equal(source.childElementCount, 3)
    assert.equal(source.children[0], before)
    assert.equal(source.children[1], after)
    assert.equal(source.children[2], a)
    assert.equal(other.childElementCount, 2)
    assert.equal(other.children[0], otherBefore)
    assert.equal(other.children[1], otherAfter)
    assert.equal(destination.children[0], b)
    assert.equal(destination.children[1], pending)
    assert.deepEqual(grid.getItems(), [])
    assert.equal(container.querySelectorAll('.masonry-item').length, 0)
  } finally { grid.destroy(); source.remove(); other.remove(); destination.remove(); container.remove() }
})

test('rollback stops if reentrant caller moves formed a cycle in recorded successor history', async () => {
  const { container } = createContainer(200)
  const grid = new Masonry(container, { columnWidth: 200, autoColSpan: false, contentLoadTimeout: 5000 })
  const source = document.createElement('aside'), destination = document.createElement('aside')
  document.body.append(source, destination)
  const before = card('before'), retained = card('retained'), b = card('b'), after = card('after'), pending = document.createElement('img')
  let armed = false
  dom.window.customElements.define('grid-rollback-cycle-card', class extends dom.window.HTMLElement {
    disconnectedCallback() {
      if (!armed) return
      armed = false
      // a originally points to b; after this host move, b's next sibling
      // when it is inserted into the grid is a. Both later leave the origin.
      source.insertBefore(this, after)
    }
  })
  const a = document.createElement('grid-rollback-cycle-card')
  Object.defineProperty(pending, 'complete', { configurable: true, value: false })
  source.append(before, retained, a, b, after, pending)
  try {
    armed = true
    const operation = grid.append([
      { id: 'retained', element: retained, colSpan: 1, height: 30 },
      { id: 'a', element: a, colSpan: 1, height: 30 },
      { id: 'b', element: b, colSpan: 1, height: 30 },
      { id: 'pending', element: pending, colSpan: 1 },
    ])
    await flush()
    assert.equal(armed, false)
    assert.equal(a.parentNode, source)
    destination.append(a, b)
    Object.defineProperty(pending, 'complete', { value: true })
    pending.dispatchEvent(new dom.window.Event('load'))
    await assert.rejects(operation, /moved out of its wrapper/)
    assert.equal(source.childElementCount, 4)
    assert.ok([before, after, pending, retained].every((element, index) => source.children[index] === element))
    assert.equal(destination.children[0], a)
    assert.equal(destination.children[1], b)
    assert.equal(container.querySelectorAll('.masonry-item').length, 0)
    assert.deepEqual(grid.getItems(), [])
  } finally { grid.destroy(); source.remove(); destination.remove(); container.remove() }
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
  Object.defineProperty(first, 'complete', { configurable: true, value: false })
  Object.defineProperty(second, 'complete', { configurable: true, value: false })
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
    Object.defineProperty(second, 'complete', { value: true })
    second.dispatchEvent(new dom.window.Event('load'))
    Object.defineProperty(first, 'complete', { value: true })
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

test('constructor restores the container when the initial position write fails', () => {
  const { container } = createContainer()
  container.className = 'feed'
  container.style.setProperty('position', 'absolute', 'important')
  const failure = new Error('host rejected positioning')
  const style = container.style
  Object.defineProperty(style, 'position', {
    configurable: true,
    get: () => style.getPropertyValue('position'),
    set(value) {
      delete style.position
      style.setProperty('position', value)
      throw failure
    },
  })
  assert.throws(() => new Masonry(container, { columnWidth: 200 }), error => error === failure)
  assert.equal(container.className, 'feed')
  assert.equal(style.position, 'absolute')
  assert.equal(style.getPropertyPriority('position'), 'important')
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

test('measured cards observe both box sizes and release both observations on removal or rollback', async () => {
  const { container } = createContainer(200)
  const grid = new Masonry(container, { columnWidth: 200, autoColSpan: false })
  const [content, border] = FakeResizeObserver.instances.slice(-2)
  const contentItems = new Set()
  const borderItems = new Set()
  content.observe = element => contentItems.add(element)
  content.unobserve = element => contentItems.delete(element)
  border.observe = element => borderItems.add(element)
  border.unobserve = element => borderItems.delete(element)
  const measured = card('measured')
  const fixed = card('fixed')
  try {
    await grid.append([{ id: 'measured', element: measured }, { id: 'fixed', element: fixed, height: 20 }])
    const wrapper = measured.parentElement
    assert.deepEqual([...contentItems], [wrapper])
    assert.deepEqual([...borderItems], [wrapper])
    grid.remove('measured')
    assert.equal(contentItems.size, 0)
    assert.equal(borderItems.size, 0)
    const failure = new Error('observe failed')
    border.observe = element => { borderItems.add(element); throw failure }
    const original = card('failed')
    await assert.rejects(grid.append([{ id: 'failed', element: original }]), error => error === failure)
    assert.equal(contentItems.size, 0)
    assert.equal(borderItems.size, 0)
    assert.equal(original.parentNode, null)
  } finally { grid.destroy(); container.remove() }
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

test('late media in a nested grid updates an enclosing auto span without sharing clicks', async () => {
  const { container } = createContainer(600)
  const outer = new Masonry(container, { columnWidth: 200, gap: 0, contentLoadTimeout: 0 })
  const host = card('outer')
  const nestedContainer = document.createElement('section')
  nestedContainer.getBoundingClientRect = () => ({ width: 200 })
  host.append(nestedContainer)
  let inner
  try {
    await outer.append([{ id: 'outer', element: host, height: 100 }])
    inner = new Masonry(nestedContainer, { columnWidth: 100, gap: 0, autoColSpan: false })
    const image = document.createElement('img')
    let naturalWidth = 0
    Object.defineProperty(image, 'naturalWidth', { get: () => naturalWidth })
    await inner.append([{ id: 'inner', element: image, height: 20, colSpan: 1 }])
    assert.equal(outer.getItems()[0].colSpan, 1)
    const clicks = []
    outer.on('item:click', ({ item }) => clicks.push(item.id))
    inner.on('item:click', ({ item }) => clicks.push(item.id))
    image.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    assert.deepEqual(clicks, ['inner'])

    naturalWidth = 600
    image.dispatchEvent(new dom.window.Event('load'))
    await new Promise(resolve => setTimeout(resolve, 130))
    assert.equal(outer.getItems()[0].colSpan, 3)
    assert.equal(host.parentElement.style.width, '600px')
    assert.equal(inner.getItems()[0].colSpan, 1)

    naturalWidth = 0
    image.dispatchEvent(new dom.window.Event('error'))
    await new Promise(resolve => setTimeout(resolve, 130))
    assert.equal(outer.getItems()[0].colSpan, 1)
    assert.equal(host.parentElement.style.width, '200px')
    assert.equal(inner.getItems()[0].colSpan, 1)

    inner.remove('inner')
    let lateLayouts = 0
    outer.on('layout:complete', () => lateLayouts++)
    naturalWidth = 600
    image.dispatchEvent(new dom.window.Event('load'))
    await new Promise(resolve => setTimeout(resolve, 130))
    assert.equal(lateLayouts, 0, 'detached nested content cannot trigger its previous outer grid')
  } finally {
    inner?.destroy()
    outer.destroy()
    container.remove()
  }
})

test('exact decimal gaps keep a full row without fitting an extra column in a narrower grid', async () => {
  for (const [width, gap, count] of [[256.4, 0.7, 3], [1026.6, 0.6, 12]]) {
    const { container, setWidth } = createContainer(width)
    const grid = new Masonry(container, { columnWidth: 85, gap, transitionDuration: 0, fadeInDuration: 0 })
    try {
      await grid.append(Array.from({ length: count }, (_, i) => ({
        id: String(i), element: card(String(i)), height: 20,
      })))
      assert.equal(grid.getColumnCount(), count)
      assert.equal(container.style.height, '20px')
      setWidth(width - Number.EPSILON * width)
      grid.layout()
      assert.equal(grid.getColumnCount(), count - 1)
      assert.equal(parseFloat(container.style.height), 40 + gap)
      setWidth(width)
      grid.layout()
      assert.equal(grid.getColumnCount(), count)
      assert.equal(container.style.height, '20px')
    } finally { grid.destroy(); container.remove() }
  }
})

test('fractional columns distinguish an exact fit from the preceding representable width', () => {
  for (const [width, columnWidth, gap, count] of [[151, 50.2, 0.2, 3], [100.4, 50, 0.4, 2]]) {
    const { container, setWidth } = createContainer(width)
    const grid = new Masonry(container, { columnWidth, gap })
    try {
      assert.equal(grid.getColumnCount(), count)
      const boundary = new DataView(new ArrayBuffer(8))
      boundary.setFloat64(0, width)
      boundary.setBigUint64(0, boundary.getBigUint64(0) - 1n)
      setWidth(boundary.getFloat64(0))
      grid.layout()
      assert.equal(grid.getColumnCount(), count - 1)
    } finally { grid.destroy(); container.remove() }
  }
})

test('dividing available space equally keeps computed thirds, sevenths and elevenths on one row', async () => {
  const gap = 10
  for (const [width, count] of [[790, 3], [510, 7], [456, 11]]) {
    const { container, setWidth } = createContainer(width)
    const columnWidth = (width - (count - 1) * gap) / count
    const grid = new Masonry(container, { columnWidth, gap, transitionDuration: 0, fadeInDuration: 0 })
    try {
      await grid.append(Array.from({ length: count }, (_, i) => ({
        id: String(i), element: card(String(i)), height: 20,
      })))
      assert.equal(grid.getColumnCount(), count)
      assert.equal(container.style.height, '20px')
      setWidth(width - 0.01)
      grid.layout()
      assert.equal(grid.getColumnCount(), count - 1)
      assert.equal(container.style.height, '50px')
    } finally { grid.destroy(); container.remove() }
  }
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

for (const conflict of ['id', 'element']) {
  test('a reentrant append cannot claim an earlier ' + conflict + ' twice', async () => {
    const { container } = createContainer()
    const grid = new Masonry(container, { columnWidth: 200, gap: 10 })
    const first = { id: 'first', element: card('first'), height: 40 }
    let nested
    const second = {
      id: 'second', element: card('second'),
      get height() {
        nested = grid.append([{
          id: conflict === 'id' ? first.id : 'nested',
          element: conflict === 'element' ? first.element : card('nested'),
          height: 30,
        }])
        return 50
      },
    }
    try {
      assert.throws(() => grid.append([first, second]), /already in use/)
      await nested
      assert.equal(grid.getItems().length, 1)
      await grid.append([{ id: 'second', element: second.element, height: 60 }])
      assert.equal(grid.getItems().length, 2)
    } finally {
      await nested
      grid.destroy()
      container.remove()
    }
  })
}

test('failed wrapper observation does not publish or leave a layout for the rejected batch', async t => {
  const { container } = createContainer(200)
  const grid = new Masonry(container, { columnWidth: 200 })
  const item = card('retry')
  const layouts = []
  try {
    await grid.append([{ id: 'existing', element: card('existing'), height: 40, colSpan: 1 }])
    grid.on('layout:complete', event => layouts.push(event.containerHeight))
    const observe = t.mock.method(FakeResizeObserver.prototype, 'observe', () => { throw new Error('observe failed') })
    await assert.rejects(grid.append([{ id: 'retry', element: item, height: 100 }]), /observe failed/)
    assert.equal(container.style.height, '40px')
    assert.deepEqual(layouts, [])
    assert.deepEqual(grid.getItems().map(entry => entry.id), ['existing'])
    observe.mock.restore()
    await grid.append([{ id: 'retry', element: item, height: 100 }])
    assert.equal(layouts.length, 1)
  } finally {
    grid.destroy()
    container.remove()
  }
})

test('a disconnect failure still releases the remaining observers, cards and container styles', async () => {
  const { container } = createContainer()
  container.style.height = '24px'
  const grid = new Masonry(container, { columnWidth: 200, loadMore: () => false })
  const element = card('owned')
  await grid.append([{ id: 'one', element, height: 60 }])
  const [content, border] = FakeResizeObserver.instances.slice(-2)
  const failure = new Error('disconnect failed')
  border.disconnect = () => { throw failure }
  assert.throws(() => grid.destroy(), error => error === failure)
  assert.equal(content.disconnected, true)
  assert.equal(container.querySelector('.masonry-sentinel'), null)
  assert.equal(element.parentNode, container)
  assert.equal(container.style.height, '24px')
  assert.equal(container.classList.contains('masonry-container'), false)
  assert.doesNotThrow(() => grid.destroy())
})

test('an unobserve failure cannot leave a removed card outside the item index', async () => {
  const { container } = createContainer()
  const grid = new Masonry(container, { columnWidth: 200, gap: 0 })
  const observer = FakeResizeObserver.instances.at(-1)
  const element = card('first')
  await grid.append([{ id: 'one', element, height: 60 }, { id: 'two', element: card('second'), height: 25 }])
  const failure = new Error('unobserve failed')
  observer.unobserve = () => { throw failure }
  try {
    assert.throws(() => grid.remove('one'), error => error === failure)
    assert.equal(element.parentNode, null)
    assert.equal(container.querySelectorAll('.masonry-item').length, 1)
    assert.equal(container.style.height, '25px')
    observer.unobserve = () => {}
    await grid.append([{ id: 'one', element, height: 60 }])
    assert.equal(container.querySelectorAll('.masonry-item').length, 2)
  } finally { grid.destroy() }
})

test('removing a card whose removal hook throws still updates the layout and releases its wrapper', async () => {
  const { container } = createContainer(200)
  const grid = new Masonry(container, { columnWidth: 200, gap: 10 })
  const failure = new Error('card removal hook rejected')
  dom.window.customElements.define('grid-throwing-remove-card', class extends dom.window.HTMLElement {
    remove() { throw failure }
  })
  const first = document.createElement('grid-throwing-remove-card')
  const second = card('survivor')

  try {
    await grid.append([
      { id: 'first', element: first, height: 50, colSpan: 1 },
      { id: 'second', element: second, height: 25, colSpan: 1 },
    ])
    assert.throws(() => grid.remove('first'), error => error === failure)
    assert.deepEqual(grid.getItems().map(item => item.id), ['second'])
    assert.equal(first.parentNode, null)
    assert.equal(container.querySelectorAll('.masonry-item').length, 1)
    assert.equal(second.parentElement.dataset.masonryIndex, '0')
    assert.equal(second.parentElement.style.transform, 'translate3d(0px, 0px, 0)')
    assert.equal(container.style.height, '25px')
    grid.destroy()
    assert.equal(container.querySelectorAll('.masonry-item').length, 0)
    assert.equal(second.parentElement, container)
  } finally {
    grid.destroy()
    container.remove()
  }
})

test('a failed unobserve during rollback preserves the original error and restores all cards', async () => {
  const { container } = createContainer()
  const grid = new Masonry(container, { columnWidth: 200 })
  const observer = FakeResizeObserver.instances.at(-1)
  const parent = document.createElement('div')
  const first = card('first'), second = card('second')
  parent.append(first, second)
  const failure = new Error('observe failed')
  observer.observe = () => { throw failure }
  observer.unobserve = () => { throw new Error('unobserve failed') }
  try {
    await assert.rejects(grid.append([{ id: 'a', element: first }, { id: 'b', element: second }]), error => error === failure)
    assert.deepEqual([...parent.children], [first, second])
    assert.equal(container.querySelector('.masonry-item'), null)
  } finally { grid.destroy() }
})

test('a rejected reveal restores the layout and scroll sentinel for the surviving cards', async t => {
  const { container } = createContainer()
  const grid = new Masonry(container, { columnWidth: 200, gap: 0, loadMore: () => false })
  try {
    await grid.append([{ id: 'keep', element: card('keep'), height: 40 }])
    const sentinel = container.querySelector('.masonry-sentinel')
    const failure = new Error('frame unavailable')
    t.mock.method(globalThis, 'requestAnimationFrame', () => { throw failure })
    const incoming = card('drop')
    const add = dom.window.DOMTokenList.prototype.add
    t.mock.method(dom.window.DOMTokenList.prototype, 'add', function (...tokens) {
      if (this === incoming.parentElement?.classList && tokens.includes('masonry-item--visible')) throw failure
      return add.apply(this, tokens)
    })
    await assert.rejects(grid.append([{ id: 'drop', element: incoming, height: 120 }]), error => error === failure)
    assert.deepEqual(grid.getItems().map(item => item.id), ['keep'])
    assert.equal(container.style.height, '40px')
    assert.equal(sentinel.style.top, '40px')
  } finally { grid.destroy() }
})

for (const capture of [false, true]) test(`a failed ${capture ? 'capture' : 'bubble'} listener removal still releases cards, frame callbacks and styles`, async t => {
  const { container } = createContainer()
  const grid = new Masonry(container, { columnWidth: 200 })
  const element = card('owned')
  const cancel = t.mock.method(globalThis, 'cancelAnimationFrame')
  await grid.append([{ id: 'one', element, height: 60 }])
  const remove = container.removeEventListener.bind(container)
  const failure = new Error('removal failed')
  const removed = []
  container.removeEventListener = (name, ...args) => {
    remove(name, ...args)
    removed.push([name, args[1] === true])
    // A failed capture or bubble removal must not strand the other handler.
    if (name === 'click' && (args[1] === true) === capture) throw failure
  }
  assert.throws(() => grid.destroy(), error => error === failure)
  assert.deepEqual(removed, [['click', true], ['click', false], ['load', true], ['error', true]])
  assert.equal(cancel.mock.callCount(), 1)
  assert.equal(element.parentNode, container)
  assert.equal(container.style.height, '')
  assert.ok(!container.classList.contains('masonry-container'))
})

test('destroy during reveal registration cancels the returned frame', async t => {
  const { container } = createContainer()
  const grid = new Masonry(container, { columnWidth: 200 })
  const pending = new Map()
  t.mock.method(globalThis, 'requestAnimationFrame', callback => {
    grid.destroy()
    pending.set(0, callback)
    return 0
  })
  t.mock.method(globalThis, 'cancelAnimationFrame', id => pending.delete(id))
  const element = card('owned')
  await grid.append([{ id: 'one', element, height: 60 }])
  assert.equal(pending.size, 0)
  assert.equal(element.parentNode, container)
})

test('destroy while inspecting media cancels the rest of the pending batch', async () => {
  const { container } = createContainer()
  const masonry = new Masonry(container, { columnWidth: 200, contentLoadTimeout: 100 })
  const first = document.createElement('img')
  const second = document.createElement('img')
  const source = document.createElement('aside')
  source.append(first, second)
  let inspectedAfterDestroy = false
  Object.defineProperty(first, 'complete', { get() { masonry.destroy(); return true } })
  Object.defineProperty(second, 'complete', { get() { inspectedAfterDestroy = true; return false } })

  await assert.rejects(masonry.append([
    { id: 'first', element: first },
    { id: 'second', element: second },
  ]), /destroyed/)
  assert.equal(inspectedAfterDestroy, false)
  assert.deepEqual([...source.children], [first, second])
  assert.equal(container.children.length, 0)
})

for (const keepFirst of [false, true]) {
  test(`rearm at frame time requires a remaining item from the page (keep first: ${keepFirst})`, async t => {
    const { container } = createContainer()
    const frames = []
    t.mock.method(globalThis, 'requestAnimationFrame', callback => frames.push(callback))
    t.mock.method(globalThis, 'cancelAnimationFrame', () => {})
    const grid = new Masonry(container, {
      columnWidth: 200,
      async loadMore() {
        await grid.append(['first', 'last'].map(id => ({ id, element: card(id), height: 20, colSpan: 1 })))
        return true
      },
    })
    try {
      const observer = FakeIntersectionObserver.instances.at(-1)
      const reobserve = t.mock.method(observer, 'observe')
      observer.intersect()
      await flush()
      grid.remove('last')
      if (!keepFirst) grid.remove('first')
      for (const run of frames) run()
      assert.equal(reobserve.mock.callCount(), keepFirst ? 1 : 0)
    } finally { grid.destroy() }
  })
}

test('removing an earlier card during media loading keeps appended DOM indices contiguous', async () => {
  const { container } = createContainer()
  const grid = new Masonry(container, { columnWidth: 200 })
  const image = document.createElement('img')
  Object.defineProperty(image, 'complete', { configurable: true, value: false })
  try {
    await grid.append([{ id: 'old', element: card('old') }])
    const pending = grid.append([
      { id: 'photo', element: image },
      { id: 'caption', element: card('caption') },
    ])
    await flush()
    grid.remove('old')
    Object.defineProperty(image, 'complete', { value: true })
    image.dispatchEvent(new dom.window.Event('load'))
    await pending

    const wrappers = [...container.querySelectorAll('.masonry-item')]
    assert.deepEqual(wrappers.map(node => node.dataset.masonryIndex), ['0', '1'])
    assert.deepEqual(grid.getItems().map(item => item.id), ['photo', 'caption'])
  } finally { grid.destroy() }
})

test('a pending append from before loadMore cannot rearm an empty page', async t => {
  const { container } = createContainer()
  const frames = []
  t.mock.method(globalThis, 'requestAnimationFrame', callback => frames.push(callback))
  t.mock.method(globalThis, 'cancelAnimationFrame', () => {})
  let calls = 0
  const grid = new Masonry(container, { columnWidth: 200, loadMore() { calls++; return true } })
  const image = document.createElement('img')
  Object.defineProperty(image, 'complete', { configurable: true, value: false })
  try {
    const observer = FakeIntersectionObserver.instances.at(-1)
    const reobserve = t.mock.method(observer, 'observe')
    const previous = grid.append([{ id: 'existing', element: image }])
    await flush()
    observer.intersect()
    Object.defineProperty(image, 'complete', { value: true })
    image.dispatchEvent(new dom.window.Event('load'))
    await previous
    await flush()
    for (const run of frames) run()
    assert.equal(calls, 1)
    assert.equal(grid.getItems()[0].id, 'existing')
    assert.equal(reobserve.mock.callCount(), 0)
  } finally { grid.destroy() }
})

test('a card with the wrapper class still routes clicks to its grid', async () => {
  const { container } = createContainer()
  const grid = new Masonry(container, { columnWidth: 200 })
  const element = card('click me')
  element.className = 'masonry-item'
  try {
    await grid.append([{ id: 'card', element, height: 100 }])
    const clicks = []
    grid.on('item:click', ({ item }) => clicks.push(item.id))
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    assert.deepEqual(clicks, ['card'])
  } finally {
    grid.destroy()
    container.remove()
  }
})

test('clicks retired before delegation do not become an enclosing item click', async () => {
  for (const action of ['remove', 'destroy']) {
    const { container } = createContainer()
    const host = card('outer')
    const innerContainer = host.appendChild(document.createElement('section'))
    innerContainer.getBoundingClientRect = () => ({ width: 400 })
    const direct = host.appendChild(document.createElement('button'))
    const bare = innerContainer.appendChild(document.createElement('button'))
    const outer = new Masonry(container, { columnWidth: 200 })
    const inner = new Masonry(innerContainer, { columnWidth: 200 })
    const item = card('inner')
    const events = []
    const native = []
    try {
      await outer.append([{ id: 'outer', element: host, height: 100 }])
      await inner.append([{ id: 'inner', element: item, height: 20 }])
      outer.on('item:click', ({ item }) => events.push(item.id))
      inner.on('item:click', ({ item }) => events.push(item.id))
      container.addEventListener('click', event => native.push(event))
      const click = new MouseEvent('click', { bubbles: true, composed: true })
      item.dispatchEvent(click)
      bare.dispatchEvent(click)
      assert.deepEqual(events, ['inner', 'outer'])
      item.addEventListener('click', () => {
        direct.click()
        if (action === 'remove') inner.remove('inner')
        else inner.destroy()
      }, { once: true })
      item.dispatchEvent(click)
      assert.deepEqual(events, ['inner', 'outer', 'outer'], 'only the separate direct click is emitted')
      direct.dispatchEvent(click)
      assert.deepEqual(events, ['inner', 'outer', 'outer', 'outer'], 'a reused event gets a fresh owner')
      assert.equal(native.length, 5)
    } finally { inner.destroy(); outer.destroy(); container.remove() }
  }
})

test('a late image with the wrapper class still updates its card span', async () => {
  const { container } = createContainer()
  const grid = new Masonry(container, { columnWidth: 200, gap: 10 })
  const element = card('photo')
  const image = document.createElement('img')
  image.className = 'masonry-item'
  element.append(image)
  try {
    await grid.append([{ id: 'photo', element, height: 100 }])
    assert.equal(grid.getItems()[0].colSpan, 1)
    Object.defineProperty(image, 'naturalWidth', { value: 600 })
    image.dispatchEvent(new dom.window.Event('load'))
    await new Promise(resolve => setTimeout(resolve, 130))
    assert.equal(grid.getItems()[0].colSpan, 3)
  } finally {
    grid.destroy()
    container.remove()
  }
})

test('delegated events use the owning grid even when content repeats both CSS classes', async () => {
  const { container } = createContainer()
  const grid = new Masonry(container, { columnWidth: 200, gap: 10 })
  const element = card('photo')
  element.className = 'masonry-container'
  const image = document.createElement('img')
  image.className = 'masonry-item'
  element.append(image)
  try {
    await grid.append([{ id: 'photo', element, height: 100 }])
    const clicks = []
    grid.on('item:click', ({ item }) => clicks.push(item.id))
    image.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    Object.defineProperty(image, 'naturalWidth', { value: 600 })
    image.dispatchEvent(new dom.window.Event('load'))
    await new Promise(resolve => setTimeout(resolve, 130))
    assert.deepEqual(clicks, ['photo'])
    assert.equal(grid.getItems()[0].colSpan, 3)
  } finally {
    grid.destroy()
    container.remove()
  }
})

test('a loaded page can rearm in a browser without Array.prototype.at', async t => {
  const { container } = createContainer()
  const frames = []
  t.mock.method(globalThis, 'requestAnimationFrame', callback => frames.push(callback))
  t.mock.method(globalThis, 'cancelAnimationFrame', () => {})
  const grid = new Masonry(container, {
    columnWidth: 200,
    async loadMore() {
      await grid.append([{ id: 'page', element: card('page'), height: 20, colSpan: 1 }])
      return true
    },
  })
  const errors = []
  grid.on('scroll:error', error => errors.push(error))
  const observer = FakeIntersectionObserver.instances.at(-1)
  const reobserve = t.mock.method(observer, 'observe')
  const original = Object.getOwnPropertyDescriptor(Array.prototype, 'at')
  try {
    delete Array.prototype.at
    observer.intersect()
    await flush()
    for (const run of frames) run()
  } finally {
    Object.defineProperty(Array.prototype, 'at', original)
    grid.destroy()
  }
  assert.deepEqual(errors, [])
  assert.equal(reobserve.mock.callCount(), 1)
})

test('destroy during a height measurement keeps the original container styles', async () => {
  const { container } = createContainer()
  container.style.setProperty('height', '70px', 'important')
  const grid = new Masonry(container, { columnWidth: 200 })
  const element = card('measured')
  try {
    await grid.append([{ id: 'measured', element }])
    Object.defineProperty(element.parentNode, 'offsetHeight', {
      get() { grid.destroy(); return 180 },
    })
    grid.layout()
    assert.equal(container.style.height, '70px')
    assert.equal(container.style.getPropertyPriority('height'), 'important')
    assert.equal(element.parentNode, container)
  } finally { grid.destroy(); container.remove() }
})

test('a nested layout during measurement supersedes stale heights and notifications', async () => {
  const { container } = createContainer()
  const grid = new Masonry(container, { columnWidth: 200 })
  const element = card('measured')
  try {
    await grid.append([{ id: 'measured', element }])
    const heights = []
    grid.on('layout:complete', event => heights.push(event.containerHeight))
    let nested = false
    Object.defineProperty(element.parentNode, 'offsetHeight', {
      get() {
        if (nested) return 90
        nested = true
        grid.layout()
        return 40
      },
    })
    grid.layout()
    assert.deepEqual(heights, [90])
    assert.equal(container.style.height, '90px')
  } finally { grid.destroy(); container.remove() }
})

for (const outcome of ['ready', 'destroy', 'move']) test(`auto-span font readiness owns the pending append until ${outcome}`, async t => {
  const { container } = createContainer(320)
  const grid = new Masonry(container, { columnWidth: 100, gap: 10, contentLoadTimeout: 60_000 })
  const origin = document.createElement('aside')
  const destination = document.createElement('aside')
  document.body.append(origin, destination)
  const image = document.createElement('img')
  origin.append(image)
  Object.defineProperties(image, { complete: { value: true }, naturalWidth: { value: 240 } })
  let finishFonts
  const fontReady = new Promise(resolve => { finishFonts = resolve })
  const observedWidths = []
  Object.defineProperty(document, 'fonts', { configurable: true, value: {
    get ready() {
      const width = image.parentElement?.style.width
      observedWidths.push(width)
      return width === '210px' ? fontReady : Promise.resolve()
    },
  } })
  let settled = false
  const layouts = []
  grid.on('layout:complete', event => layouts.push(event))
  const operation = grid.append([{ id: 'media', element: image }]).then(
    () => { settled = true; return null },
    error => { settled = true; return error },
  )
  const later = grid.append([{ id: 'queued', element: card('later'), height: 20, colSpan: 1 }]).catch(error => error)
  try {
    await flush()
    assert.deepEqual(observedWidths, ['100px', '210px'])
    assert.equal(settled, false, 'font selected by final width is still pending')
    assert.deepEqual(grid.getItems(), [])
    assert.deepEqual(layouts, [])
    if (outcome === 'destroy') {
      grid.destroy()
      assert.match((await operation).message, /destroyed/)
      assert.match((await later).message, /destroyed/)
      assert.equal(image.parentElement, origin)
    } else if (outcome === 'move') {
      destination.append(image)
      finishFonts()
      assert.match((await operation).message, /moved out of its wrapper/)
      assert.equal(await later, undefined)
      assert.equal(image.parentElement, destination)
      assert.deepEqual(grid.getItems().map(item => item.id), ['queued'])
    } else {
      finishFonts()
      assert.equal(await operation, null)
      assert.equal(await later, undefined)
      assert.deepEqual(grid.getItems().map(item => item.id), ['media', 'queued'])
      assert.equal(image.parentElement.style.width, '210px')
    }
  } finally {
    finishFonts()
    grid.destroy()
    await Promise.all([operation, later])
    delete document.fonts
    origin.remove()
    destination.remove()
    container.remove()
  }
})

test('auto-span font readiness shares the original content timeout', async t => {
  const { container } = createContainer(320)
  const grid = new Masonry(container, { columnWidth: 100, gap: 10, contentLoadTimeout: 1000 })
  const image = document.createElement('img')
  Object.defineProperties(image, { complete: { value: true }, naturalWidth: { value: 240 } })
  let now = 100
  let first = true
  t.mock.method(performance, 'now', () => now)
  const scheduled = []
  const actualSetTimeout = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    scheduled.push(ms)
    // Expire the original remaining duration without waiting in real time.
    return actualSetTimeout(callback, 0, ...args)
  })
  Object.defineProperty(document, 'fonts', { configurable: true, value: {
    get ready() {
      if (first) {
        first = false
        now = 900
        return Promise.resolve()
      }
      return new Promise(() => {})
    },
  } })
  try {
    await grid.append([{ id: 'media', element: image }])
    assert.equal(image.parentElement.style.width, '210px')
    assert.ok(scheduled.includes(200), `expected 200ms remaining: ${scheduled}`)
    assert.equal(scheduled.filter(ms => ms === 1000).length, 1, 'no second full timeout')
  } finally {
    grid.destroy()
    delete document.fonts
    container.remove()
  }
})

for (const scenario of ['same-span', 'explicit-span', 'fixed-height', 'exhausted']) test(`font readiness does not restart for ${scenario}`, async t => {
  const { container } = createContainer(320)
  const grid = new Masonry(container, { columnWidth: 100, gap: 10, contentLoadTimeout: 1000 })
  const image = document.createElement('img')
  Object.defineProperties(image, { complete: { value: true }, naturalWidth: { value: scenario === 'same-span' ? 100 : 240 } })
  let now = 100
  let reads = 0
  t.mock.method(performance, 'now', () => now)
  Object.defineProperty(document, 'fonts', { configurable: true, value: {
    get ready() {
      reads++
      if (scenario === 'exhausted') now = 1100
      if (reads > 1) throw Error('unexpected second font readiness check')
      return Promise.resolve()
    },
  } })
  try {
    await grid.append([{ id: 'media', element: image,
      ...(scenario === 'explicit-span' ? { colSpan: 2 } : {}),
      ...(scenario === 'fixed-height' ? { height: 50 } : {}),
    }])
    assert.equal(reads, 1)
    assert.equal(image.parentElement.style.width, scenario === 'same-span' ? '100px' : '210px')
    assert.equal(grid.getItems().length, 1)
  } finally {
    grid.destroy()
    delete document.fonts
    container.remove()
  }
})

// Model an engine that selects a width-dependent font only when layout is
// actually read, even after the wrapper's CSS width has been assigned.
function observePendingFontLayout(container, grid, observe) {
  const prototype = dom.window.HTMLElement.prototype
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'offsetHeight')
  Object.defineProperty(prototype, 'offsetHeight', {
    ...descriptor,
    get() {
      if (this.parentElement === container && this.classList.contains('masonry-item') && grid.getItems().length === 0) {
        observe(this)
      }
      return Reflect.apply(descriptor.get, this, [])
    },
  })
  return () => Object.defineProperty(prototype, 'offsetHeight', descriptor)
}

function fontSpanImage(naturalWidth = 240) {
  const image = document.createElement('img')
  Object.defineProperties(image, { complete: { value: true }, naturalWidth: { value: naturalWidth } })
  return image
}

test('font activation reads only changed measured spans after every final width is assigned', async () => {
  const { container } = createContainer(320)
  const grid = new Masonry(container, { columnWidth: 100, gap: 10, contentLoadTimeout: 60_000 })
  const items = [
    { id: 'wide-a', element: fontSpanImage() },
    { id: 'wide-b', element: fontSpanImage() },
    { id: 'same', element: fontSpanImage(100) },
    { id: 'explicit', element: fontSpanImage(), colSpan: 2 },
    { id: 'fixed', element: fontSpanImage(), height: 50 },
  ]
  let finishFont
  const font = new Promise(resolve => { finishFont = resolve })
  const preReads = []
  const restore = observePendingFontLayout(container, grid, wrapper => preReads.push({
    id: wrapper.dataset.masonryId,
    widths: [...container.querySelectorAll('.masonry-item')].map(element => element.style.width),
  }))
  const readyReads = []
  Object.defineProperty(document, 'fonts', { configurable: true, value: {
    get ready() {
      readyReads.push(preReads.map(read => read.id))
      return preReads.length ? font : Promise.resolve()
    },
  } })
  let settled = false
  const layouts = []
  grid.on('layout:complete', event => layouts.push(event))
  const operation = grid.append(items).then(() => { settled = true })
  try {
    await flush()
    const widths = ['210px', '210px', '100px', '210px', '210px']
    assert.deepEqual(preReads, [{ id: 'wide-a', widths }, { id: 'wide-b', widths }])
    assert.deepEqual(readyReads, [[], [], [], [], [], ['wide-a', 'wide-b']])
    assert.equal(settled, false, 'the newly activated font must own the prepublication wait')
    assert.deepEqual(grid.getItems(), [])
    assert.deepEqual(layouts, [])
    finishFont()
    await operation
    assert.equal(settled, true)
    assert.deepEqual(grid.getItems().map(item => item.id), items.map(item => item.id))
    assert.equal(layouts.length, 1)
  } finally {
    finishFont()
    restore()
    await operation
    grid.destroy()
    delete document.fonts
    container.remove()
  }
})

for (const outcome of ['destroy', 'move-current', 'move-next', 'move-unchanged']) test(`font activation stops safely when its layout read causes ${outcome}`, async () => {
  const { container } = createContainer(320)
  const grid = new Masonry(container, { columnWidth: 100, gap: 10, contentLoadTimeout: 60_000 })
  const origin = document.createElement('aside')
  const destination = document.createElement('aside')
  document.body.append(origin, destination)
  const items = [
    { id: 'wide-a', element: fontSpanImage() },
    { id: 'wide-b', element: fontSpanImage() },
    { id: 'same', element: fontSpanImage(100) },
  ]
  origin.append(...items.map(item => item.element))
  let fontReads = 0
  Object.defineProperty(document, 'fonts', { configurable: true, value: {
    get ready() { fontReads++; return Promise.resolve() },
  } })
  const movedIndex = { 'move-current': 0, 'move-next': 1, 'move-unchanged': 2 }[outcome]
  const preReads = []
  const restore = observePendingFontLayout(container, grid, wrapper => {
    preReads.push(wrapper.dataset.masonryId)
    if (preReads.length !== 1) return
    if (outcome === 'destroy') grid.destroy()
    else destination.append(items[movedIndex].element)
  })
  const layouts = []
  grid.on('layout:complete', event => layouts.push(event))
  const operation = grid.append(items).catch(error => error)
  const queued = grid.append([{ id: 'queued', element: card('later'), height: 25, colSpan: 1 }]).catch(error => error)
  try {
    const failure = await operation
    assert.match(failure?.message ?? '', outcome === 'destroy' ? /destroyed/ : /moved out of its wrapper/)
    assert.deepEqual(preReads, outcome === 'move-unchanged' ? ['wide-a', 'wide-b'] : ['wide-a'])
    assert.equal(fontReads, 3, 'a retired append may not obtain another font readiness promise')
    if (outcome === 'destroy') {
      assert.match((await queued).message, /destroyed/)
      assert.deepEqual(layouts, [])
      assert.equal(container.querySelectorAll('.masonry-item').length, 0)
    } else {
      assert.equal(await queued, undefined)
      assert.deepEqual(grid.getItems().map(item => item.id), ['queued'])
      assert.equal(layouts.length, 1, 'only the later successful batch publishes')
    }
    for (const [index, item] of items.entries()) {
      assert.equal(item.element.parentElement, index === movedIndex ? destination : origin)
    }
  } finally {
    restore()
    grid.destroy()
    await Promise.all([operation, queued])
    delete document.fonts
    origin.remove()
    destination.remove()
    container.remove()
  }
})

for (const exhausted of [false, true]) test(`font activation ${exhausted ? 'can exhaust' : 'reduces'} the remaining original timeout`, async t => {
  const { container } = createContainer(320)
  const grid = new Masonry(container, { columnWidth: 100, gap: 10, contentLoadTimeout: 1000 })
  const image = fontSpanImage()
  let now = 100
  let reads = 0
  t.mock.method(performance, 'now', () => now)
  const scheduled = []
  const actualSetTimeout = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    scheduled.push(ms)
    return actualSetTimeout(callback, 0, ...args)
  })
  Object.defineProperty(document, 'fonts', { configurable: true, value: {
    get ready() {
      if (++reads === 1) { now = 800; return Promise.resolve() }
      return new Promise(() => {})
    },
  } })
  let activations = 0
  const restore = observePendingFontLayout(container, grid, () => { activations++; now = exhausted ? 1100 : 950 })
  try {
    await grid.append([{ id: 'media', element: image }])
    assert.equal(activations, 1)
    assert.equal(reads, exhausted ? 1 : 2)
    assert.equal(scheduled.filter(ms => ms === 1000).length, 1)
    assert.equal(scheduled.includes(300), false, 'readback time must count against the original deadline')
    assert.equal(scheduled.includes(150), !exhausted)
    assert.equal(image.parentElement.style.width, '210px')
  } finally {
    restore()
    grid.destroy()
    delete document.fonts
    container.remove()
  }
})

for (const layoutMode of ['masonry', 'row', 'column']) test(`resized measured width activates fonts before append publication in ${layoutMode} mode`, async () => {
  const { container, setWidth } = createContainer(100)
  const grid = new Masonry(container, { columnWidth: 100, gap: 0, layoutMode, contentLoadTimeout: 60_000 })
  const element = card('measured')
  const ready = []
  const widths = []
  Object.defineProperty(document, 'fonts', { configurable: true, value: {
    get ready() {
      widths.push(element.parentElement.style.width)
      return new Promise(resolve => ready.push(resolve))
    },
  } })
  const layouts = []
  grid.on('layout:complete', event => layouts.push(event))
  let settled = false
  const operation = grid.append([{ id: 'measured', element, colSpan: 1 }]).then(() => { settled = true })
  try {
    await flush()
    assert.deepEqual(widths, ['100px'])
    setWidth(190)
    ready[0]()
    await flush()
    assert.deepEqual(widths, ['100px', '190px'])
    assert.equal(settled, false)
    assert.deepEqual(grid.getItems(), [])
    assert.deepEqual(layouts, [])
    // A later resize while the newly selected font is still pending also
    // must use the current measured width, without publishing an old one.
    setWidth(195)
    ready[1]()
    await flush()
    assert.deepEqual(widths, ['100px', '190px', '195px'])
    assert.equal(settled, false)
    assert.deepEqual(grid.getItems(), [])
    ready[2]()
    await operation
    assert.equal(element.parentElement.style.width, '195px')
    assert.equal(layouts.length, 1)
    assert.equal(grid.getItems().length, 1)
  } finally {
    grid.destroy()
    ready.forEach(resolve => resolve())
    await operation.catch(() => {})
    delete document.fonts
    container.remove()
  }
})

test('successive resized font waits consume the same original timeout', async t => {
  const { container, setWidth } = createContainer(100)
  const grid = new Masonry(container, { columnWidth: 100, gap: 0, contentLoadTimeout: 1000 })
  const element = card('measured')
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const scheduled = []
  const actualSetTimeout = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (ms > 0) scheduled.push(ms)
    // The test advances the budget and releases readiness explicitly.
    return actualSetTimeout(callback, ms > 0 ? 60_000 : ms, ...args)
  })
  const ready = []
  const widths = []
  Object.defineProperty(document, 'fonts', { configurable: true, value: {
    get ready() {
      widths.push(element.parentElement.style.width)
      return new Promise(resolve => ready.push(resolve))
    },
  } })
  const operation = grid.append([{ id: 'measured', element, colSpan: 1 }])
  try {
    await flush()
    now = 400
    setWidth(190)
    ready[0]()
    await flush()
    now = 900
    setWidth(195)
    ready[1]()
    await flush()
    assert.deepEqual(scheduled, [1000, 600, 100])
    now = 1100
    setWidth(199)
    ready[2]()
    await operation
    assert.deepEqual(widths, ['100px', '190px', '195px'])
    assert.deepEqual(scheduled, [1000, 600, 100])
    assert.equal(element.parentElement.style.width, '199px')
  } finally {
    grid.destroy()
    ready.forEach(resolve => resolve())
    await operation.catch(() => {})
    delete document.fonts
    container.remove()
  }
})

for (const scenario of ['hidden', 'destroy', 'fixed']) test(`resize font readiness preserves ${scenario} lifecycle`, async () => {
  const { container, setWidth } = createContainer(100)
  const grid = new Masonry(container, { columnWidth: 100, gap: 0, contentLoadTimeout: 60_000 })
  const origin = document.body.appendChild(document.createElement('aside'))
  const element = origin.appendChild(card('measured'))
  const fixed = origin.appendChild(card('fixed'))
  const ready = []
  const widths = []
  Object.defineProperty(document, 'fonts', { configurable: true, value: {
    get ready() {
      widths.push(element.parentElement.style.width)
      return new Promise(resolve => ready.push(resolve))
    },
  } })
  const activation = []
  const restore = observePendingFontLayout(container, grid, wrapper => activation.push(wrapper.dataset.masonryId))
  const operation = grid.append([{ id: 'measured', element, colSpan: 1 }, { id: 'fixed', element: fixed, colSpan: 1, height: 20 }]).catch(error => error)
  try {
    await flush()
    assert.deepEqual(widths, ['100px'])
    setWidth(scenario === 'hidden' ? 0 : 190)
    ready[0]()
    await flush()
    if (scenario === 'hidden') {
      assert.equal(await operation, undefined)
      assert.deepEqual(widths, ['100px'])
      assert.equal(element.parentElement.style.width, '100px')
      assert.equal(grid.getItems().length, 2)
      setWidth(190)
      grid.layout()
      assert.equal(element.parentElement.style.width, '190px')
    } else {
      assert.deepEqual(widths, ['100px', '190px'])
      assert.deepEqual(activation, ['measured'])
      assert.equal(fixed.parentElement.style.width, '190px')
      assert.deepEqual(grid.getItems(), [])
      if (scenario === 'destroy') {
        grid.destroy()
        assert.match((await operation).message, /destroyed/)
        assert.equal(element.parentElement, origin)
        assert.equal(fixed.parentElement, origin)
      } else {
        ready[1]()
        assert.equal(await operation, undefined)
        assert.equal(grid.getItems().length, 2)
        assert.equal(fixed.parentElement.style.width, '190px')
      }
    }
  } finally {
    restore()
    grid.destroy()
    ready.forEach(resolve => resolve())
    await operation
    delete document.fonts
    origin.remove()
    container.remove()
  }
})

test('shadow-including validation rechecks queued items before moving their elements', async () => {
  for (const mode of ['open', 'closed']) {
    const { container } = createContainer()
    const source = document.body.appendChild(document.createElement('section'))
    const host = source.appendChild(card('outer'))
    const root = host.attachShadow({ mode })
    const child = source.appendChild(card('inner'))
    const earlier = card('earlier')
    const grid = new Masonry(container, { columnWidth: 200, autoColSpan: false })
    const data = (id, element) => ({ id, element, height: 20, colSpan: 1 })
    try {
      // Both elements were disjoint when reserved. The earlier layout's
      // callback moves the child into the host before the queued transaction
      // starts, so placement must be validated again at execution.
      grid.once('layout:complete', () => root.appendChild(child))
      const first = grid.append([data('earlier', earlier)])
      const second = grid.append([data('host', host), data('child', child)])
      await first
      await assert.rejects(second, /cannot contain nested item elements/)
      assert.equal(host.parentNode, source)
      assert.equal(child.parentNode, root)
      assert.deepEqual(grid.getItems().map(item => item.id), ['earlier'])
      assert.equal(container.querySelectorAll(':scope > .masonry-item').length, 1)
      // No reservations from the rejected batch survive its settlement.
      child.remove()
      await grid.append([data('host', host), data('child', child)])
      assert.deepEqual(grid.getItems().map(item => item.id), ['earlier', 'host', 'child'])
    } finally { grid.destroy(); source.remove(); container.remove() }
  }
})

test('append rechecks a current card after host-observable wrapper preparation', async () => {
  const { container } = createContainer()
  const origin = document.body.appendChild(document.createElement('section'))
  const host = card('host')
  const root = host.attachShadow({ mode: 'closed' })
  const child = origin.appendChild(card('child'))
  const grid = new Masonry(container, { columnWidth: 200, autoColSpan: false })
  const data = (id, element) => ({ id, element, height: 20, colSpan: 1 })
  const create = document.createElement
  try {
    await grid.append([data('host', host)])
    let prepared = false
    document.createElement = function (name, ...args) {
      const element = create.call(this, name, ...args)
      if (name === 'div' && !prepared) {
        prepared = true
        root.appendChild(child)
      }
      return element
    }
    await assert.rejects(grid.append([data('child', child)]), /cannot contain nested item elements/)
    assert.equal(prepared, true)
    assert.equal(child.parentNode, root)
    assert.deepEqual(grid.getItems().map(item => item.id), ['host'])
    assert.equal(container.querySelectorAll(':scope > .masonry-item').length, 1)
    document.createElement = create
    origin.appendChild(child)
    await grid.append([data('child', child)])
    assert.deepEqual(grid.getItems().map(item => item.id), ['host', 'child'])
  } finally { document.createElement = create; grid.destroy(); origin.remove(); container.remove() }
})

test('rollback preserves the card origin updated by a wrapper preparation callback', async () => {
  const { container } = createContainer()
  const original = document.body.appendChild(document.createElement('section'))
  const destination = document.body.appendChild(document.createElement('section'))
  const first = original.appendChild(card('first'))
  const second = original.appendChild(card('second'))
  const grid = new Masonry(container, { columnWidth: 200, autoColSpan: false })
  const data = (id, element) => ({ id, element, height: 20, colSpan: 1 })
  const create = document.createElement
  const failure = new Error('Second wrapper unavailable')
  let wrappers = 0
  try {
    document.createElement = function (name, ...args) {
      if (name === 'div') {
        wrappers++
        if (wrappers === 1) destination.appendChild(first)
        if (wrappers === 2) throw failure
      }
      return create.call(this, name, ...args)
    }
    await assert.rejects(grid.append([data('first', first), data('second', second)]), error => error === failure)
    assert.equal(first.parentNode, destination)
    assert.equal(second.parentNode, original)
    assert.deepEqual(grid.getItems(), [])
    assert.equal(container.querySelectorAll(':scope > .masonry-item').length, 0)
    document.createElement = create
    await grid.append([data('first', first), data('second', second)])
    assert.deepEqual(grid.getItems().map(item => item.id), ['first', 'second'])
  } finally { document.createElement = create; grid.destroy(); original.remove(); destination.remove(); container.remove() }
})

test('preflight still detects a managed wrapper moved into the current card during preparation', async () => {
  const { container } = createContainer()
  const origin = document.body.appendChild(document.createElement('section'))
  const existing = card('existing')
  const later = origin.appendChild(card('later'))
  const root = later.attachShadow({ mode: 'closed' })
  const grid = new Masonry(container, { columnWidth: 200, autoColSpan: false })
  const data = (id, element) => ({ id, element, height: 20, colSpan: 1 })
  const create = document.createElement
  try {
    await grid.append([data('existing', existing)])
    const wrapper = existing.parentNode
    let prepared = false
    document.createElement = function (name, ...args) {
      const element = create.call(this, name, ...args)
      if (name === 'div' && !prepared) {
        prepared = true
        root.appendChild(wrapper)
      }
      return element
    }
    await assert.rejects(grid.append([data('later', later)]), /cannot contain nested item elements/)
    assert.equal(existing.parentNode, wrapper)
    assert.equal(wrapper.parentNode, root)
    assert.equal(later.parentNode, origin)
    assert.deepEqual(grid.getItems().map(item => item.id), ['existing'])
    document.createElement = create
    container.appendChild(wrapper)
    await grid.append([data('later', later)])
    assert.deepEqual(grid.getItems().map(item => item.id), ['existing', 'later'])
  } finally { document.createElement = create; grid.destroy(); origin.remove(); container.remove() }
})

test('preflight detects a container moved into the current card during preparation', async () => {
  const { container } = createContainer()
  const origin = document.body.appendChild(document.createElement('section'))
  const host = origin.appendChild(card('host'))
  const root = host.attachShadow({ mode: 'open' })
  const grid = new Masonry(container, { columnWidth: 200, autoColSpan: false })
  const create = document.createElement
  let prepared = false
  try {
    document.createElement = function (name, ...args) {
      const element = create.call(this, name, ...args)
      if (name === 'div' && !prepared) {
        prepared = true
        root.appendChild(container)
      }
      return element
    }
    await assert.rejects(
      grid.append([{ id: 'host', element: host, height: 20, colSpan: 1 }]),
      /cannot be the container or its ancestors/,
    )
    assert.equal(host.parentNode, origin)
    assert.equal(container.parentNode, root)
    assert.deepEqual(grid.getItems(), [])
    assert.equal(container.querySelectorAll(':scope > .masonry-item').length, 0)
    document.createElement = create
    document.body.appendChild(container)
    await grid.append([{ id: 'host', element: host, height: 20, colSpan: 1 }])
    assert.equal(grid.getItems().length, 1)
  } finally { document.createElement = create; grid.destroy(); origin.remove(); container.remove() }
})
