# @shelamkoff/masonry

A framework-agnostic responsive masonry grid for arbitrary DOM elements.
It includes three layout strategies, column spans, media-aware measurement,
animated relayout, delegated item events, and optional infinite loading.

[Live demo](https://shelamkoff.github.io/masonry/) ·
[Русская версия](README.ru.md)

## Features

- Masonry, row, and column layout modes
- Responsive column calculation with `ResizeObserver`
- Explicit and image-derived column spans
- Serialized asynchronous appends
- Image, video metadata, and web-font readiness checks
- Configurable content-loading timeout
- Automatic relayout when measured content changes are detected after the initial append
- Optional `IntersectionObserver` infinite loading
- Click, layout, load, and load-error events
- Clean teardown that unwraps items and restores container styles
- ESM package, CSS entry point, and TypeScript declarations

## Install

```bash
npm install @shelamkoff/masonry
```

Import the controller and its required base styles:

```js
import { Masonry } from '@shelamkoff/masonry'
import '@shelamkoff/masonry/styles.css'
```

## Quick start

```js
const grid = new Masonry('.grid', {
  columnWidth: 260,
  gap: 16,
})

const card = document.createElement('article')
card.textContent = 'A grid item'

await grid.append([
  {
    id: 'article-1',
    element: card,
    height: 180,
  },
])
```

When `height` is omitted, Masonry waits for media inside the element and then
measures the rendered wrapper. Appends are serialized and preserve their call
order. Media in the same batch is awaited concurrently, so their timeout delays
do not accumulate. If a media event handler synchronously replaces its source
during the initial wait, readiness is rechecked within the same timeout. If an
automatic column span or a container resize changes a measured card's width,
font readiness is checked again at the current width within the remaining
original timeout. Fixed geometry skips
unnecessary media waits.
Late media and detected changes to measured item heights trigger another layout.
Masonry preserves fractional rendered heights, including during synchronous
`layout()`. **Known WebKit limitation:** in native WebKit 27.2, a change from
a 10.2px to a 10.4px card can leave its integer `offsetHeight` unchanged and
neither border-box nor content-box `ResizeObserver` delivers a notification.
Automatic relayout may then be delayed until another observable size change.
If the application changes a card by a fraction of a pixel, call `grid.layout()`
after the change to synchronously calculate the correct placement and extent.
Chromium and Firefox are covered by a strict automatic-relayout regression
test; the WebKit test also verifies manual recovery and a subsequent ordinary
resize, and requires automatic relayout whenever native notification is delivered.

The grid uses the container's CSS content width. Padding, borders, scrollbar
gutters, and CSS transforms are accounted for without changing column sizing.

## Options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `columnWidth` | `number` | required | Target minimum column width in pixels |
| `layoutMode` | `masonry \| row \| column` | `masonry` | Placement strategy |
| `autoColSpan` | `boolean` | `true` | Derive a span from image natural width |
| `gap` | `number` | `16` | Horizontal and vertical gap |
| `transitionDuration` | `number` | `300` | Reposition duration in ms |
| `transitionEasing` | `string` | `ease` | CSS easing for repositioning |
| `fadeInDuration` | `number` | `400` | New-item fade duration in ms |
| `contentLoadTimeout` | `number` | `10000` | Maximum wait for media/fonts in ms |
| `infiniteScrollThreshold` | `number` | `200` | Preload distance for `loadMore` |
| `loadMore` | `(this: undefined) => boolean \| void \| Promise<boolean \| void>` | — | Enables infinite loading; return `false` at the end |

All numeric options must be finite. Optional numeric defaults apply when
omitted or `undefined`; explicit `null` is invalid. Dimensions and durations
cannot be negative; `columnWidth` must be greater than zero.

## Item data

```ts
interface MasonryItemData {
  id: string
  element: HTMLElement
  height?: number
  colSpan?: number
  meta?: Record<string, unknown>
}
```

IDs and elements must be unique within an instance. `colSpan` is a positive
integer and is clamped to the current number of columns. In column mode every
item occupies one column. The container, its ancestors, and nested item elements
cannot be appended as items. IDs are trimmed consistently by `append` and `remove`.

## Methods

### `append(items)`

Initial validation and ID reservation happen before `append()` returns. For example,
a duplicate ID throws synchronously, even if its first batch is still queued.
For an accepted batch, `append()` returns a promise. Failures during insertion
or layout reject that promise without blocking later batches. Use `try` around
`await grid.append(items)` to handle both kinds of failure:

```js
try {
  await grid.append(items)
} catch (error) {
  reportError(error)
}
```

### `remove(id)`

Removes one item and recalculates the layout.

### `setGap(gap)`

Pass a finite, nonnegative number of pixels. Changing the gap recalculates
the layout synchronously and keeps focused elements in place.

### `layout()`

Forces a synchronous layout recalculation.

### `getItems()` and `getColumnCount()`

Return item-data snapshots and the current column count.

### `destroy()`

Disconnects observers, cancels pending media waits and animation frames,
unwraps managed elements, and restores the container's prior inline styles.
Calling it more than once is safe.

## Events

```js
grid.on('item:click', ({ item, index, event }) => {})
grid.on('layout:complete', ({ containerHeight, columnCount }) => {})
grid.on('scroll:loadmore', () => {})
grid.on('scroll:error', error => {})
```

Return `false` from `loadMore` when the data source is exhausted. Masonry then
pauses its sentinel instead of repeatedly invoking an empty loader. After a
successful append, it checks the sentinel again, allowing short pages to fill
the viewport. A callback that adds no items does not cause an automatic retry loop.
Like event handlers, `loadMore` is invoked without a receiver; bind an application
method before passing it if it needs `this`.

A click in a nested Masonry item belongs only to its innermost grid, including
light and shadow DOM. If that item is retired before delegated handling,
the click is not reassigned to an enclosing grid. Item events do not stop
the native click from propagating.

`on` and `once` return an unsubscribe function. Events invoke handlers without a
receiver. Bind object methods that require `this` before registration and keep
the same bound function if you use `off`.

## Development

```bash
npm install
npm test
npm run test:types
npm run test:package
npx playwright install chromium firefox webkit
npm run test:browser
npm run demo
```

`npm run verify` runs every release check, including real-browser tests in all
three engines. `prepublishOnly` runs the same checks. The package check installs
the generated tarball into a clean consumer and verifies ESM/CSS exports and
strict TypeScript consumers using Node16, NodeNext, and Bundler resolution.

The runtime requires a browser document and `ResizeObserver`; infinite loading
also requires `IntersectionObserver`. Importing the package during SSR is safe,
but instantiate the grid after mounting in the browser. A string selector is
resolved against the global `document`, not inside an iframe. To target a grid
in a loaded same-origin iframe, pass the element directly and load the base CSS
in the iframe document:

```js
const grid = new Masonry(frame.contentDocument.querySelector('.grid'), { columnWidth: 260 })
```

Item elements can be adopted from another document. Large unbounded feeds retain
their DOM items; remove old items or provide application-level windowing when needed.

## License

MIT
