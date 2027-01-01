import { EventBus } from '@shelamkoff/event-bus'
import { InfiniteScroll } from '@shelamkoff/infinite-scroll'
import { ContentLoader } from './ContentLoader.js'
import { LayoutEngine } from './LayoutEngine.js'
import { debounce, getColumnCount as calculateColumnCount, isHTMLElement } from './utils.js'

// Real nested grids own their events. User content can reuse any CSS class.
const gridWrappers = new WeakSet()
// Capture the innermost mapped item before target handlers can retire it.
// Closed roots hide that path from enclosing grids. Keep only lightweight
// ownership tokens in the weak event map, never an item or grid reference.
const capturedGridClicks = new WeakMap()
const claimedGridClicks = new WeakSet()
const clickContainers = new WeakMap()
const LAYOUT_MODES = new Set(['masonry', 'row', 'column'])
// Validate actual DOM ownership, including a supplied element in a shadow
// tree. A shadow root's host is its owner, not a visual slot assignment.
function shadowIncludingParent(element) {
  const parent = element.parentElement
  if (parent) return parent
  const root = element.getRootNode()
  return root?.nodeType === 11 ? root.host ?? null : null
}

// The native contains check handles light DOM without walking every parent.
// Only a supplied node's own roots are followed across shadow boundaries.
function shadowIncludingContains(ancestor, element) {
  for (let node = element; node;) {
    if (ancestor.contains(node)) return true
    const root = node.getRootNode()
    node = root?.nodeType === 11 ? root.host ?? null : null
  }
  return false
}

const DEFAULTS = {
  layoutMode: 'masonry',
  autoColSpan: true,
  gap: 16,
  transitionDuration: 300,
  transitionEasing: 'ease',
  fadeInDuration: 400,
  infiniteScrollThreshold: 200,
  contentLoadTimeout: 10_000,
}

/**
 * Responsive masonry layout for arbitrary DOM elements.
 */
export class Masonry {
  #events = new EventBus()
  #container
  #options
  /** @type {Array<import('./types').LayoutItem & { loadGeneration: number, clickToken: object }>} */
  #items = []
  #layoutEngine = new LayoutEngine()
  #contentLoader
  #infiniteScroll = null
  #loadGeneration = 0
  #layoutRevision = 0
  #resizeObserver
  #contentBoxObserver
  #debouncedLayout
  #containerWidth = 0
  #containerMetrics
  #destroyed = false
  #clickHandler
  #clickCaptureHandler
  #clickCaptureToken = {}
  #mediaHandler
  #appendQueue = Promise.resolve()
  #reservedIds = new Set()
  #reservedElements = new Set()
  #ownedWrappers = new Set()
  #wrapperItems = new WeakMap()
  #autoSpanWrappers = new WeakSet()
  #animationFrames = new Set()
  #frameSource
  #originalHeight
  #originalPosition
  #originalHeightPriority
  #originalPositionPriority
  #hadContainerClass

  /**
   * @param {HTMLElement | string} container
   * @param {import('./types').MasonryOptions} options
   */
  constructor(container, options) {
    if (typeof document === 'undefined' && !container?.ownerDocument) {
      throw new Error('Masonry requires a browser document')
    }

    if (typeof container === 'string') {
      const resolved = document.querySelector(container)
      if (!resolved) {
        throw new Error(`Masonry container "${container}" was not found`)
      }
      container = resolved
    }
    if (!isHTMLElement(container)) {
      throw new TypeError('Masonry container must be an HTMLElement or a valid selector')
    }

    const view = container.ownerDocument.defaultView ?? globalThis
    const ResizeObserverCtor = view.ResizeObserver ?? globalThis.ResizeObserver
    if (typeof ResizeObserverCtor !== 'function') {
      throw new Error('Masonry requires ResizeObserver support')
    }
    this.#frameSource = typeof view.requestAnimationFrame === 'function'
      && typeof view.cancelAnimationFrame === 'function' ? view : globalThis

    this.#container = container
    this.#options = this.#normalizeOptions(options)
    this.#contentLoader = new ContentLoader({
      timeout: this.#options.contentLoadTimeout,
    })

    if (this.#options.loadMore && typeof (view.IntersectionObserver ?? globalThis.IntersectionObserver) !== 'function') {
      throw new Error('Masonry infinite scrolling requires IntersectionObserver support')
    }

    this.#originalHeight = container.style.height
    this.#originalPosition = container.style.position
    this.#originalHeightPriority = container.style.getPropertyPriority('height')
    this.#originalPositionPriority = container.style.getPropertyPriority('position')
    this.#hadContainerClass = container.classList.contains('masonry-container')

    this.#debouncedLayout = debounce(() => {
      if (!this.#destroyed) this.layout()
    }, 100)

    try {
      container.classList.add('masonry-container')
      container.style.position = 'relative'
      this.#containerMetrics = this.#measureContainer()
      this.#containerWidth = this.#containerMetrics.width
      const onResize = entries => {
        if (this.#destroyed) return
        let changed = false
        for (const entry of entries) {
          if (entry.target === container) {
            const metrics = this.#measureContainer()
            if (Object.keys(metrics).some(key => metrics[key] !== this.#containerMetrics[key])) {
              this.#containerMetrics = metrics
              this.#containerWidth = metrics.width
              changed = true
            }
            continue
          }
          const item = this.#wrapperItems.get(entry.target)
          if (!item || !this.#ownedWrappers.has(item.wrapper)) continue
          if (
            (item.data.height === undefined && this.#measureItemHeight(item.wrapper) !== item.renderedHeight)
            || (this.#autoSpanWrappers.has(item.wrapper) && item.data.colSpan !== this.#detectColSpan(
              item.data.element, this.#options.columnWidth, this.getColumnCount(),
            ))
          ) changed = true
        }
        if (changed) this.#debouncedLayout()
      }
      // Padding can resize the usable grid while the outside dimensions stay fixed.
      this.#contentBoxObserver = new ResizeObserverCtor(onResize)
      this.#contentBoxObserver.observe(container, { box: 'content-box' })
      this.#resizeObserver = new ResizeObserverCtor(onResize)
      this.#resizeObserver.observe(container, { box: 'border-box' })

      const loadMore = this.#options.loadMore
      if (loadMore) {
        this.#infiniteScroll = new InfiniteScroll(
          container,
          async () => {
            const generation = ++this.#loadGeneration
            this.emit('scroll:loadmore')
            if (this.#destroyed) return false
            const shouldContinue = await loadMore()
            await this.#appendQueue
            // A windowed feed may remove older items while adding a page.
            // The tail belongs to this load only if a new item is still present.
            if (!this.#destroyed && shouldContinue !== false && this.#items[this.#items.length - 1]?.loadGeneration === generation) {
              // Reobserve after the dependency has released its in-flight guard.
              this.#scheduleFrame(() => {
                // A windowed feed may prune the whole page before this frame.
                if (generation !== this.#loadGeneration || this.#items[this.#items.length - 1]?.loadGeneration !== generation) return
                this.#infiniteScroll.setLoading(true)
                this.#infiniteScroll.setLoading(false)
              })
            }
            return shouldContinue
          },
          {
            threshold: this.#options.infiniteScrollThreshold,
            sentinel: 'masonry-sentinel',
            onError: error => this.emit('scroll:error', error),
          },
        )
      }

      const captureTokens = clickContainers.get(container) ?? new Set()
      captureTokens.add(this.#clickCaptureToken)
      clickContainers.set(container, captureTokens)
      this.#clickCaptureHandler = event => {
        const path = event.composedPath()
        // Only the outermost grid's first capture resets this dispatch.
        // An empty nested grid must not erase a real enclosing item claim.
        if (captureTokens.values().next().value === this.#clickCaptureToken
          && !path.slice(path.indexOf(container) + 1).some(node => clickContainers.has(node))) {
          capturedGridClicks.delete(event)
          claimedGridClicks.delete(event)
        }
        const item = this.#eventItem(event)
        if (item) capturedGridClicks.set(event, item.clickToken)
      }
      this.#clickHandler = event => {
        if (claimedGridClicks.has(event)) return
        const item = this.#eventItem(event)
        const owner = capturedGridClicks.get(event)
        if (!item || owner !== item.clickToken) return
        claimedGridClicks.add(event)
        this.emit('item:click', {
          item: { ...item.data },
          index: this.#items.indexOf(item),
          event,
        })
      }
      container.addEventListener('click', this.#clickCaptureHandler, true)
      container.addEventListener('click', this.#clickHandler)
      this.#mediaHandler = event => {
        // Unlike clicks, light-DOM media also contributes to an enclosing
        // item's natural-width measurement, even inside another grid.
        const item = this.#eventItem(event, { exclusive: false })
        if (!item || !this.#autoSpanWrappers.has(item.wrapper)) return
        if (item.data.colSpan !== this.#detectColSpan(
          item.data.element, this.#options.columnWidth, this.getColumnCount(),
        )) this.#debouncedLayout()
      }
      container.addEventListener('load', this.#mediaHandler, true)
      container.addEventListener('error', this.#mediaHandler, true)
    } catch (error) {
      try { this.destroy() } finally { throw error }
    }
  }

  #eventItem(event, { exclusive = true } = {}) {
    // Use the native dispatch path rather than the retargeted target or
    // live parent chain. The latter can change during an earlier handler.
    for (const node of event.composedPath()) {
      if (node === this.#container) break
      if (!gridWrappers.has(node)) continue
      if (node.parentElement !== this.#container || !this.#ownedWrappers.has(node)) {
        // Clicks belong only to their innermost grid. Media measurements
        // may also include descendants of the active enclosing wrapper.
        if (exclusive) return
        continue
      }
      return this.#wrapperItems.get(node)
    }
  }

  on(event, handler) {
    return this.#events.on(event, handler)
  }

  off(event, handler) {
    this.#events.off(event, handler)
  }

  once(event, handler) {
    return this.#events.once(event, handler)
  }

  emit(event, ...args) {
    this.#events.emit(event, ...args)
  }

  /**
   * Serially append a batch. A failed batch rejects its own promise without
   * poisoning later queued appends.
   *
   * @param {import('./types').MasonryItemData[]} items
   * @returns {Promise<void>}
   */
  append(items) {
    this.#assertActive()
    // A previous batch may still be waiting for media when loadMore starts.
    const generation = this.#loadGeneration
    const batch = this.#reserveItems(items)
    const operation = this.#appendQueue.then(() => this.#doAppend(batch, generation))
    this.#appendQueue = operation.catch(() => undefined)

    return operation.finally(() => {
      for (const item of batch) {
        this.#reservedIds.delete(item.id)
        this.#reservedElements.delete(item.element)
      }
    })
  }

  async #doAppend(batch, loadGeneration) {
    this.#assertActive()
    if (batch.length === 0) return
    this.#validateElementPlacement(batch)

    const { width: containerWidth } = this.#measureContainer()
    if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
      throw new Error('Masonry container must have a measurable width before appending items')
    }

    const {
      columnWidth,
      gap,
      transitionDuration,
      transitionEasing,
      fadeInDuration,
    } = this.#options
    const columnCount = calculateColumnCount(containerWidth, columnWidth, gap)
    const actualWidth = (containerWidth - (columnCount - 1) * gap) / columnCount
    const created = []
    let committed = false

    try {
      for (const data of batch) {
        this.#assertActive()
        const wrapper = this.#container.ownerDocument.createElement('div')
        wrapper.className = 'masonry-item'
        wrapper.dataset.masonryId = data.id
        wrapper.style.visibility = 'hidden'
        const initialSpan = this.#options.layoutMode === 'column'
          ? 1
          : Math.min(data.colSpan ?? 1, columnCount)
        const width = initialSpan * actualWidth + (initialSpan - 1) * gap
        wrapper.style.width = `${width}px`
        // Earlier custom element reactions or host preparation hooks can
        // change a reserved card's ancestry. Check the current move against
        // live ownership, and capture rollback coordinates only after those
        // hooks have finished so we do not undo an application-owned move.
        this.#assertActive()
        this.#validatePlacementBeforeMove(data.element)
        this.#assertActive()
        const originParent = data.element.parentNode
        const originNextSibling = data.element.nextSibling
        created.push({ data, wrapper, originParent, originNextSibling, width })
        this.#ownedWrappers.add(wrapper)
        gridWrappers.add(wrapper)
        wrapper.appendChild(data.element)
        this.#assertActive()
        this.#container.appendChild(wrapper)
        this.#assertActive()
      }

      const contentStarted = performance.now()
      await Promise.all(created.map(({ data }) => {
        // A media getter on a previous card may already have cancelled the batch.
        if (this.#destroyed) return
        const needsSpan = data.colSpan === undefined
          && this.#options.autoColSpan
          && this.#options.layoutMode !== 'column'
        return data.height === undefined || needsSpan
          ? this.#contentLoader.waitForContent(data.element)
          : undefined
      }))
      this.#assertActive()

      const assertPendingEntry = ({ data, wrapper }) => {
        this.#assertActive()
        if (!this.#ownedWrappers.has(wrapper) || data.element.parentNode !== wrapper || wrapper.parentNode !== this.#container) {
          throw new Error('Masonry item was moved out of its wrapper while appending')
        }
      }
      const remainingContentTime = () => this.#options.contentLoadTimeout - (performance.now() - contentStarted)
      let stagingWidth = containerWidth
      while (true) {
        // Media may have been pending across a container resize. Stage the
        // current column geometry before selecting fonts, keeping the last
        // measurable width if the host temporarily hides the container.
        const { width } = this.#measureContainer()
        this.#assertActive()
        if (Number.isFinite(width) && width > 0) stagingWidth = width
        const count = calculateColumnCount(stagingWidth, columnWidth, gap)
        const column = (stagingWidth - (count - 1) * gap) / count
        const changedFontEntries = []

        for (const entry of created) {
          const { data, wrapper } = entry
          assertPendingEntry(entry)

          if (data.colSpan === undefined && this.#options.autoColSpan && this.#options.layoutMode !== 'column') {
            this.#autoSpanWrappers.add(wrapper)
          }
          if (data.colSpan === undefined || this.#autoSpanWrappers.has(wrapper)) {
            const span = this.#options.autoColSpan
              ? this.#detectColSpan(data.element, columnWidth, count)
              : 1
            assertPendingEntry(entry)
            data.colSpan = span
          }

          const span = this.#options.layoutMode === 'column' ? 1 : Math.min(data.colSpan, count)
          const width = span * column + (span - 1) * gap
          if (data.height === undefined && width !== entry.width) changedFontEntries.push(entry)
          entry.width = width
          wrapper.style.width = `${width}px`
        }

        // A width-dependent font can become active after an automatic span
        // expands or the container resizes, even when the span is unchanged.
        // Activate changed measured widths as one batch. WebKit can retain
        // the prior fulfilled fonts.ready promise until layout is read.
        if (changedFontEntries.length === 0 || remainingContentTime() <= 0) break
        for (const entry of changedFontEntries) {
          assertPendingEntry(entry)
          if (remainingContentTime() <= 0) break
          void entry.wrapper.offsetHeight
          assertPendingEntry(entry)
        }
        for (const entry of created) assertPendingEntry(entry)
        // Layout readback and all later width changes share the original
        // budget. Do not reacquire media readiness or start a new timeout.
        const remaining = remainingContentTime()
        if (remaining <= 0) break
        await this.#contentLoader.waitForFonts(this.#container, remaining)
        for (const entry of created) assertPendingEntry(entry)
      }

      const layoutItems = created.map(({ data, wrapper, width }) => ({
        data,
        wrapper,
        loadGeneration,
        clickToken: {},
        x: 0,
        y: 0,
        renderedWidth: width,
        renderedHeight: data.height ?? 0,
      }))
      // Finish fallible observer setup before publishing a layout or changing
      // the container height and scroll sentinel for this batch.
      for (const item of layoutItems) {
        if (item.data.height === undefined) {
          // Fractional content changes must not depend solely on delivery
          // of border-box observations.
          this.#contentBoxObserver.observe(item.wrapper, { box: 'content-box' })
          this.#assertActive()
        }
        if (item.data.height === undefined || this.#autoSpanWrappers.has(item.wrapper)) {
          this.#resizeObserver.observe(item.wrapper, { box: 'border-box' })
        }
        this.#assertActive()
      }
      for (const item of layoutItems) {
        // Earlier cards can be removed while this batch waits for media.
        item.wrapper.dataset.masonryIndex = String(this.#items.length)
        this.#items.push(item)
        this.#wrapperItems.set(item.wrapper, item)
      }
      committed = true

      this.layout()
      if (this.#destroyed) return
      for (const item of layoutItems) {
        if (!this.#ownedWrappers.has(item.wrapper)) continue
        item.wrapper.style.visibility = ''
      }
      this.#scheduleReveal(
        layoutItems,
        transitionDuration,
        transitionEasing,
        fadeInDuration,
      )
    } catch (error) {
      this.#contentLoader.cancelAll()
      if (committed) {
        const wrappers = new Set(created.map(entry => entry.wrapper))
        this.#items = this.#items.filter(item => !wrappers.has(item.wrapper))
      }
      for (const entry of created) {
        this.#ownedWrappers.delete(entry.wrapper)
        gridWrappers.delete(entry.wrapper)
        // Preserve the append failure and continue restoring the entire batch.
        try { this.#resizeObserver.unobserve(entry.wrapper) } catch { /* rollback */ }
        if (entry.data.height === undefined) {
          try { this.#contentBoxObserver.unobserve(entry.wrapper) } catch { /* rollback */ }
        }
        this.#wrapperItems.delete(entry.wrapper)
      }
      this.#rollbackCreated(created)
      this.#reindex()
      if (committed && !this.#destroyed) {
        // Reveal scheduling can fail after layout has resized the feed.
        try { this.layout() } catch { /* preserve the original append failure */ }
      }
      throw error
    }
  }

  /**
   * @param {string} id
   */
  remove(id) {
    this.#assertActive()
    if (typeof id !== 'string' || id.trim() === '') {
      throw new TypeError('Masonry item id must be a non-empty string')
    }

    const index = this.#items.findIndex(item => item.data.id === id.trim())
    if (index === -1) return
    const [item] = this.#items.splice(index, 1)
    this.#ownedWrappers.delete(item.wrapper)
    gridWrappers.delete(item.wrapper)
    const errors = []
    const release = cleanup => {
      try { cleanup() } catch (error) { errors.push(error) }
    }
    release(() => this.#resizeObserver.unobserve(item.wrapper))
    if (item.data.height === undefined) release(() => this.#contentBoxObserver.unobserve(item.wrapper))
    this.#wrapperItems.delete(item.wrapper)
    const { element } = item.data
    if (element.parentNode === item.wrapper) {
      release(() => element.remove())
      // A custom card's remove() may throw or leave it inside the wrapper.
      // Do not touch the card if that hook moved it to another owner.
      if (element.parentNode === item.wrapper) release(() => item.wrapper.removeChild(element))
    }
    release(() => item.wrapper.remove())
    if (!this.#destroyed) {
      this.#reindex()
      release(() => this.layout())
    }
    if (errors.length > 0) throw errors[0]
  }

  /** @param {number} gap */
  setGap(gap) {
    this.#assertActive()
    this.#assertFiniteOption('gap', gap, 0, true)
    if (gap === this.#options.gap) return
    this.#options.gap = gap
    this.layout()
  }

  layout() {
    this.#assertActive()
    // DOM measurements can synchronously trigger another layout or teardown.
    // Only the most recent pass may publish its measurements.
    const revision = ++this.#layoutRevision
    const metrics = this.#measureContainer()
    if (revision !== this.#layoutRevision) return
    this.#containerMetrics = metrics
    this.#containerWidth = metrics.width
    if (!Number.isFinite(this.#containerWidth) || this.#containerWidth <= 0) return
    const columnCount = this.getColumnCount()
    for (const item of this.#items) {
      if (this.#autoSpanWrappers.has(item.wrapper)) {
        const span = this.#detectColSpan(
          item.data.element, this.#options.columnWidth, columnCount,
        )
        if (revision !== this.#layoutRevision) return
        item.data.colSpan = span
      }
    }

    const first = this.#layoutEngine.calculate(
      this.#items,
      this.#containerWidth,
      this.#options.columnWidth,
      this.#options.gap,
      this.#options.layoutMode,
    )
    for (const item of first.items) {
      item.wrapper.style.width = `${item.renderedWidth}px`
    }

    let needsSecondPass = false
    for (const item of first.items) {
      if (item.data.height === undefined) {
        const measured = this.#measureItemHeight(item.wrapper)
        if (revision !== this.#layoutRevision) return
        if (measured !== item.renderedHeight) {
          item.renderedHeight = measured
          needsSecondPass = true
        }
      }
    }

    const result = needsSecondPass
      ? this.#layoutEngine.calculate(
        this.#items,
        this.#containerWidth,
        this.#options.columnWidth,
        this.#options.gap,
        this.#options.layoutMode,
      )
      : first

    for (const item of result.items) {
      item.wrapper.style.transform = `translate3d(${item.x + this.#containerMetrics.left}px, ${item.y + this.#containerMetrics.top}px, 0)`
    }
    this.#container.style.height = `${result.containerHeight + this.#containerMetrics.heightExtra}px`
    // A custom container may react to the style attribute synchronously.
    if (revision !== this.#layoutRevision) return
    this.#infiniteScroll?.updateSentinelPosition(result.containerHeight + this.#containerMetrics.top)
    this.emit('layout:complete', {
      containerHeight: result.containerHeight,
      columnCount: result.columnCount,
    })
  }

  getItems() {
    this.#assertActive()
    return this.#items.map(item => ({ ...item.data }))
  }

  getColumnCount() {
    this.#assertActive()
    if (this.#containerWidth <= 0) return 1
    const { gap, columnWidth } = this.#options
    return calculateColumnCount(this.#containerWidth, columnWidth, gap)
  }

  destroy() {
    if (this.#destroyed) return
    this.#destroyed = true
    this.#layoutRevision += 1
    // Cleanup is one-shot. A throwing observer must not strand the other
    // resources or prevent restoration of user-owned elements and styles.
    const errors = []
    const release = cleanup => {
      try { cleanup() } catch (error) { errors.push(error) }
    }
    release(() => this.#resizeObserver?.disconnect())
    release(() => this.#contentBoxObserver?.disconnect())
    release(() => this.#infiniteScroll?.destroy())
    release(() => this.#debouncedLayout?.cancel())
    release(() => this.#contentLoader.cancelAll())
    const captureTokens = clickContainers.get(this.#container)
    if (captureTokens) {
      captureTokens.delete(this.#clickCaptureToken)
      if (captureTokens.size === 0) clickContainers.delete(this.#container)
    }
    release(() => this.#container.removeEventListener('click', this.#clickCaptureHandler, true))
    release(() => this.#container.removeEventListener('click', this.#clickHandler))
    release(() => this.#container.removeEventListener('load', this.#mediaHandler, true))
    release(() => this.#container.removeEventListener('error', this.#mediaHandler, true))

    for (const frame of this.#animationFrames) release(() => this.#frameSource.cancelAnimationFrame(frame))
    this.#animationFrames.clear()

    for (const item of this.#items) {
      if (item.data.element.parentNode === item.wrapper) {
        if (item.wrapper.parentNode) item.wrapper.replaceWith(item.data.element)
        else item.wrapper.removeChild(item.data.element)
      }
      item.wrapper.remove()
    }
    for (const wrapper of this.#ownedWrappers) {
      gridWrappers.delete(wrapper)
      wrapper.remove()
    }

    this.#items = []
    this.#ownedWrappers.clear()
    this.#container.style.setProperty('height', this.#originalHeight, this.#originalHeightPriority)
    this.#container.style.setProperty('position', this.#originalPosition, this.#originalPositionPriority)
    if (!this.#hadContainerClass) {
      this.#container.classList.remove('masonry-container')
    }
    this.#events.clear()
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'Masonry cleanup failed')
  }

  #normalizeOptions(options) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('Masonry options must be an object')
    }

    // Optional numeric defaults apply only to omitted values. An explicit
    // null must reach the same finite-number validation as other invalid
    // numeric inputs. Read each structural option exactly once.
    const numericOption = name => {
      const value = options[name]
      return value === undefined ? DEFAULTS[name] : value
    }
    const normalized = {
      columnWidth: options.columnWidth,
      layoutMode: options.layoutMode ?? DEFAULTS.layoutMode,
      autoColSpan: options.autoColSpan ?? DEFAULTS.autoColSpan,
      gap: numericOption('gap'),
      transitionDuration: numericOption('transitionDuration'),
      transitionEasing: options.transitionEasing ?? DEFAULTS.transitionEasing,
      fadeInDuration: numericOption('fadeInDuration'),
      infiniteScrollThreshold: numericOption('infiniteScrollThreshold'),
      contentLoadTimeout: numericOption('contentLoadTimeout'),
      loadMore: options.loadMore,
    }

    this.#assertFiniteOption('columnWidth', normalized.columnWidth, 0, false)
    this.#assertFiniteOption('gap', normalized.gap, 0, true)
    this.#assertFiniteOption('transitionDuration', normalized.transitionDuration, 0, true)
    this.#assertFiniteOption('fadeInDuration', normalized.fadeInDuration, 0, true)
    this.#assertFiniteOption(
      'infiniteScrollThreshold',
      normalized.infiniteScrollThreshold,
      0,
      true,
    )
    this.#assertFiniteOption('contentLoadTimeout', normalized.contentLoadTimeout, 0, true)

    if (!LAYOUT_MODES.has(normalized.layoutMode)) {
      throw new TypeError(`Unknown Masonry layout mode: ${String(normalized.layoutMode)}`)
    }
    if (typeof normalized.autoColSpan !== 'boolean') {
      throw new TypeError('Masonry autoColSpan must be a boolean')
    }
    if (
      typeof normalized.transitionEasing !== 'string'
      || normalized.transitionEasing.trim() === ''
    ) {
      throw new TypeError('Masonry transitionEasing must be a non-empty string')
    }
    if (normalized.loadMore !== undefined && typeof normalized.loadMore !== 'function') {
      throw new TypeError('Masonry loadMore must be a function')
    }
    return normalized
  }

  #assertFiniteOption(name, value, minimum, inclusive) {
    const belowMinimum = inclusive ? value < minimum : value <= minimum
    if (!Number.isFinite(value) || belowMinimum) {
      const qualifier = inclusive ? 'greater than or equal to' : 'greater than'
      throw new RangeError(`Masonry ${name} must be a finite number ${qualifier} ${minimum}`)
    }
  }

  #reserveItems(items) {
    if (!Array.isArray(items)) {
      throw new TypeError('Masonry append expects an array of items')
    }

    const normalized = Array.from(items, (item, index) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new TypeError(`Masonry item at index ${index} must be an object`)
      }
      const { id: rawId, element, height, colSpan, meta, ...data } = item
      if (typeof rawId !== 'string' || rawId.trim() === '') {
        throw new TypeError(`Masonry item at index ${index} must have a non-empty string id`)
      }
      const id = rawId.trim()
      if (!isHTMLElement(element)) {
        throw new TypeError(`Masonry item "${id}" element must be an HTMLElement`)
      }
      if (height !== undefined && (!Number.isFinite(height) || height < 0)) {
        throw new RangeError(`Masonry item "${id}" height must be a non-negative finite number`)
      }
      if (colSpan !== undefined && (!Number.isInteger(colSpan) || colSpan < 1)) {
        throw new RangeError(`Masonry item "${id}" colSpan must be a positive integer`)
      }

      data.id = id
      data.element = element
      if (height !== undefined) data.height = height
      if (colSpan !== undefined) data.colSpan = colSpan
      if (meta !== undefined) data.meta = meta
      return data
    })

    this.#validateElementPlacement(normalized)
    // An item getter or DOM operation can enqueue another batch. Validate
    // the whole snapshot against current reservations before publishing any.
    this.#assertActive()
    const ids = new Set(this.#items.map(item => item.data.id))
    const elements = new Set(this.#items.map(item => item.data.element))
    for (const { id, element } of normalized) {
      if (ids.has(id) || this.#reservedIds.has(id)) {
        throw new Error(`Masonry item id "${id}" is already in use`)
      }
      if (elements.has(element) || this.#reservedElements.has(element)) {
        throw new Error(`Masonry item "${id}" reuses an element that is already in use`)
      }
      ids.add(id)
      elements.add(element)
    }
    for (const item of normalized) {
      this.#reservedIds.add(item.id)
      this.#reservedElements.add(item.element)
    }
    return normalized
  }

  #validateElementPlacement(batch) {
    const elements = new Set([
      ...this.#items.map(item => item.data.element),
      ...this.#reservedElements,
      ...batch.map(item => item.element),
    ])
    const containerAncestors = new Set()
    for (let ancestor = this.#container; ancestor; ancestor = shadowIncludingParent(ancestor)) {
      containerAncestors.add(ancestor)
    }
    for (const { element } of batch) {
      if (containerAncestors.has(element)) {
        throw new TypeError('Masonry items cannot be the container or its ancestors')
      }
      if (this.#ownedWrappers.has(element)) {
        throw new TypeError('Masonry items cannot overlap managed wrappers')
      }
    }
    for (const element of elements) {
      for (let parent = shadowIncludingParent(element); parent; parent = shadowIncludingParent(parent)) {
        if (elements.has(parent)) {
          throw new TypeError('Masonry items cannot contain nested item elements')
        }
      }
    }
  }

  #validatePlacementBeforeMove(element) {
    if (shadowIncludingContains(element, this.#container)) {
      throw new TypeError('Masonry items cannot be the container or its ancestors')
    }
    if (this.#ownedWrappers.has(element)) {
      throw new TypeError('Masonry items cannot overlap managed wrappers')
    }

    // Validate only relationships involving this card, not all unrelated
    // pairs in the batch again. The reverse check must include supplied
    // elements in closed shadow trees as well as native light descendants.
    const owns = node => this.#reservedElements.has(node)
      || this.#items.some(item => item.data.element === node)
    for (let parent = shadowIncludingParent(element); parent; parent = shadowIncludingParent(parent)) {
      if (owns(parent)) throw new TypeError('Masonry items cannot contain nested item elements')
    }
    const containsItem = item => {
      if (item === element) return false
      // An item directly in a currently owned wrapper at the container
      // cannot be below this candidate: wrapper/container ancestors were
      // rejected above. Avoid traversing healthy existing cards on every move.
      const wrapper = item.parentNode
      if (wrapper?.parentNode === this.#container && this.#ownedWrappers.has(wrapper)) return false
      return shadowIncludingContains(element, item)
    }
    for (const reserved of this.#reservedElements) {
      if (containsItem(reserved)) throw new TypeError('Masonry items cannot contain nested item elements')
    }
    for (const { data } of this.#items) {
      if (!this.#reservedElements.has(data.element) && containsItem(data.element)) {
        throw new TypeError('Masonry items cannot contain nested item elements')
      }
    }
  }

  #detectColSpan(element, columnWidth, columnCount) {
    const images = [
      ...(element.matches('img') ? [element] : []),
      ...element.querySelectorAll('img'),
    ]
    const maxNaturalWidth = images.reduce(
      (max, image) => Math.max(max, image.naturalWidth || 0),
      0,
    )
    if (maxNaturalWidth <= columnWidth) return 1
    return Math.max(1, Math.min(Math.round(maxNaturalWidth / columnWidth), columnCount))
  }

  #measureItemHeight(wrapper) {
    // offsetHeight is untransformed but rounds fractional layout sizes. The
    // resolved CSS height is in layout pixels even under ancestor scaling.
    const rounded = wrapper.offsetHeight
    const style = wrapper.ownerDocument.defaultView?.getComputedStyle(wrapper)
    const pixels = value => typeof value === 'string' && value.endsWith('px')
      ? Number.parseFloat(value) : NaN
    const height = pixels(style?.height)
    if (!Number.isFinite(height) || (!rounded && !wrapper.getClientRects().length)) return rounded
    if (style.boxSizing === 'border-box') return height
    if (style.boxSizing !== 'content-box') return rounded

    const padding = pixels(style.paddingTop) + pixels(style.paddingBottom)
    const border = pixels(style.borderTopWidth) + pixels(style.borderBottomWidth)
    if (!Number.isFinite(padding) || !Number.isFinite(border)) return rounded
    const base = height + padding + border
    // A non-overlay horizontal scrollbar reduces the resolved content
    // height. clientHeight excludes it, while offsetHeight includes it.
    const gutter = style.overflowX === 'auto' || style.overflowX === 'scroll'
      ? Math.max(0, Math.min(rounded - Math.round(base),
        rounded - wrapper.clientHeight - Math.round(border)))
      : 0
    return base + gutter
  }

  #measureContainer() {
    const container = this.#container
    const style = container.ownerDocument.defaultView.getComputedStyle(container)
    const pixels = property => Number.parseFloat(style[property]) || 0
    const left = pixels('paddingLeft')
    const right = pixels('paddingRight')
    const top = pixels('paddingTop')
    const bottom = pixels('paddingBottom')
    const borderBox = style.boxSizing === 'border-box'
    const clientWidth = container.clientWidth
    const offsetWidth = borderBox ? container.offsetWidth : 0
    const horizontalBorder = borderBox ? pixels('borderLeftWidth') + pixels('borderRightWidth') : 0
    const scrollbarWidth = offsetWidth > 0
      ? Math.max(0, offsetWidth - clientWidth - Math.round(horizontalBorder))
      : 0
    const cssWidth = Number.parseFloat(style.width)
    const layoutWidth = clientWidth || container.getBoundingClientRect().width
    const verticalBorder = pixels('borderTopWidth') + pixels('borderBottomWidth')
    const scrollableX = style.overflowX === 'auto' || style.overflowX === 'scroll'
    const offsetHeight = scrollableX ? container.offsetHeight : 0
    // CSS height includes the horizontal scrollbar gutter in both box models.
    // The difference between the untransformed DOM dimensions measures the
    // reserved space (zero for overlay scrollbars or an invisible container).
    const scrollbarHeight = offsetHeight > 0
      ? Math.max(0, offsetHeight - container.clientHeight - Math.round(verticalBorder))
      : 0
    // Resolved content-box widths already exclude the scrollbar gutter.
    const width = layoutWidth > 0
      ? Number.isFinite(cssWidth)
        ? cssWidth - (borderBox ? left + right + horizontalBorder + scrollbarWidth : 0)
        : layoutWidth - left - right
      : 0
    return {
      width: Math.max(0, width),
      left,
      top,
      heightExtra: (borderBox ? top + bottom + verticalBorder : 0) + scrollbarHeight,
    }
  }

  #scheduleReveal(items, transitionDuration, transitionEasing, fadeInDuration) {
    const reveal = () => {
      for (const item of items) {
        if (!this.#ownedWrappers.has(item.wrapper)) continue
        item.wrapper.style.transition = [
          `transform ${transitionDuration}ms ${transitionEasing}`,
          `opacity ${fadeInDuration}ms ease`,
        ].join(', ')
        item.wrapper.classList.add('masonry-item--visible')
      }
    }
    // The layout is already published. A failed animation must not roll
    // back its cards while leaving the container and sentinel at their new height.
    try { this.#scheduleFrame(reveal) }
    catch { if (!this.#destroyed) reveal() }
  }

  #scheduleFrame(callback) {
    let frame
    let completed = false
    frame = this.#frameSource.requestAnimationFrame(() => {
      completed = true
      this.#animationFrames.delete(frame)
      if (!this.#destroyed) callback()
    })
    if (completed) return
    // A host can destroy the grid before returning the frame handle.
    if (this.#destroyed) this.#frameSource.cancelAnimationFrame(frame)
    else this.#animationFrames.add(frame)
  }

  #rollbackCreated(created) {
    const origins = new Map(created.map(entry => [entry.data.element, entry]))
    for (const entry of [...created].reverse()) {
      const { data, wrapper, originParent, originNextSibling } = entry
      // A caller may have taken ownership of a pending element while media loaded.
      if (data.element.parentNode !== wrapper) {
        wrapper.remove()
        continue
      }
      // Rollback undoes our own insertion, rather than asking a custom card to remove itself.
      wrapper.removeChild(data.element)
      wrapper.remove()
      // A disconnect callback may already have adopted the card elsewhere.
      if (originParent && data.element.parentNode === null) {
        let reference = originNextSibling
        // A caller may retain the next card at a new destination. Follow
        // that batch card's recorded successor only within the same origin
        // parent, not a live chain in an unrelated caller-owned tree.
        if (reference && reference.parentNode !== originParent) {
          const visited = new Set()
          while (reference && reference.parentNode !== originParent) {
            const successor = origins.get(reference)
            if (visited.has(reference) || successor?.originParent !== originParent) {
              reference = null
              break
            }
            visited.add(reference)
            reference = successor.originNextSibling
          }
        }
        originParent.insertBefore(data.element, reference)
      }
    }
  }

  #reindex() {
    this.#items.forEach((item, index) => {
      item.wrapper.dataset.masonryIndex = String(index)
    })
  }

  #assertActive() {
    if (this.#destroyed) {
      throw new Error('Masonry instance has been destroyed')
    }
  }
}
