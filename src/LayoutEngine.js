import { getColumnCount } from './utils.js'

const LAYOUT_MODES = new Set(['masonry', 'row', 'column'])

/**
 * Stateless calculator for masonry, row, and column layouts.
 */
export class LayoutEngine {
  /**
   * @param {import('./types').LayoutItem[]} items
   * @param {number} containerWidth
   * @param {number} columnWidth
   * @param {number} gap
   * @param {import('./types').LayoutMode} [mode='masonry']
   * @returns {import('./types').LayoutResult}
   */
  calculate(items, containerWidth, columnWidth, gap, mode = 'masonry') {
    this.#validateInput(items, containerWidth, columnWidth, gap, mode)

    const columnCount = getColumnCount(containerWidth, columnWidth, gap)
    const actualWidth = (containerWidth - (columnCount - 1) * gap) / columnCount

    if (mode === 'row') {
      return this.#calculateRow(items, actualWidth, gap, columnCount, containerWidth)
    }
    if (mode === 'column') {
      return this.#calculateColumn(items, actualWidth, gap, columnCount, containerWidth)
    }
    return this.#calculateMasonry(items, actualWidth, gap, columnCount, containerWidth)
  }

  #calculateMasonry(items, actualWidth, gap, columnCount, containerWidth) {
    // A layout can never reach a column beyond the sum of its item spans.
    // Avoid allocating empty columns when the requested width is very small.
    const occupiedColumns = columnCount <= items.length
      ? columnCount
      : items.reduce(
        (count, item) => Math.min(columnCount, count + this.#getColSpan(item, columnCount)),
        0,
      )
    // Keep the dense fast path for normal grids. Wide spans may cover billions
    // of columns while creating only a few distinct ranges of heights.
    if (occupiedColumns > Math.max(256, items.length * 4)) {
      return this.#calculateSparseMasonry(items, actualWidth, gap, columnCount, containerWidth, occupiedColumns)
    }

    const columnHeights = new Array(occupiedColumns).fill(0)
    let maxima

    for (const item of items) {
      const span = this.#getColSpan(item, columnCount)
      const height = this.#getHeight(item)
      let bestColumn = 0
      let bestHeight = Infinity

      if (span === 1) {
        for (let column = 0; column < occupiedColumns; column += 1) {
          if (columnHeights[column] < bestHeight) {
            bestColumn = column
            bestHeight = columnHeights[column]
            if (bestHeight === 0) break
          }
        }
      } else if (span === occupiedColumns) {
        bestHeight = 0
        for (const height of columnHeights) bestHeight = Math.max(bestHeight, height)
      } else {
        // A monotonic deque finds every span's maximum in one pass. Reuse its
        // storage between items instead of rescanning each overlapping group.
        maxima ??= new Array(occupiedColumns)
        let head = 0
        let tail = 0

        for (let column = 0; column < occupiedColumns; column += 1) {
          const firstColumn = column - span + 1
          while (head < tail && maxima[head] < firstColumn) head += 1
          while (
            head < tail
            && columnHeights[maxima[tail - 1]] <= columnHeights[column]
          ) tail -= 1
          maxima[tail++] = column
          if (firstColumn < 0) continue

          const groupHeight = columnHeights[maxima[head]]
          if (groupHeight < bestHeight) {
            bestColumn = firstColumn
            bestHeight = groupHeight
            if (bestHeight === 0) break
          }
        }
      }

      item.renderedWidth = span === columnCount
        ? containerWidth
        : this.#spanWidth(span, actualWidth, gap)
      item.x = bestColumn + span === columnCount
        ? this.#rightAlignedX(containerWidth, item.renderedWidth)
        : bestColumn * actualWidth + bestColumn * gap
      item.y = bestHeight
      item.renderedHeight = height

      const bottom = item.y + height + gap
      for (let offset = 0; offset < span; offset += 1) {
        columnHeights[bestColumn + offset] = bottom
      }
    }

    return this.#result(items, columnCount)
  }

  #calculateSparseMasonry(items, actualWidth, gap, columnCount, containerWidth, occupiedColumns) {
    const runs = [{ start: 0, end: occupiedColumns, height: 0 }]
    const maxima = []
    for (const item of items) {
      const span = this.#getColSpan(item, columnCount)
      const height = this.#getHeight(item)
      const placement = this.#findSparsePlacement(runs, span, occupiedColumns, maxima)
      const start = runs[placement.run].start
      const end = start + span

      item.renderedWidth = span === columnCount
        ? containerWidth
        : this.#spanWidth(span, actualWidth, gap)
      item.x = end === columnCount
        ? this.#rightAlignedX(containerWidth, item.renderedWidth)
        : start * actualWidth + start * gap
      item.y = placement.height
      item.renderedHeight = height

      const bottom = placement.height + height + gap
      this.#setSparseHeights(runs, placement.run, end, bottom)
    }
    return this.#result(items, columnCount)
  }

  #findSparsePlacement(runs, span, columnCount, maxima) {
    let bestRun = 0
    let bestHeight = Infinity
    let head = 0
    let tail = 0
    let next = 0

    // Shifting a window inside one run cannot lower its maximum. The first
    // lowest window therefore always starts where a run begins.
    for (let run = 0; run < runs.length; run += 1) {
      const { start } = runs[run]
      if (start > columnCount - span) break
      while (head < tail && runs[maxima[head]].end <= start) head += 1
      while (next < runs.length && runs[next].start < start + span) {
        while (head < tail && runs[maxima[tail - 1]].height <= runs[next].height) tail -= 1
        maxima[tail++] = next++
      }

      const height = runs[maxima[head]].height
      if (height < bestHeight) {
        bestRun = run
        bestHeight = height
        if (height === 0) break
      }
    }

    return { run: bestRun, height: bestHeight }
  }

  #setSparseHeights(runs, first, end, height) {
    const { start } = runs[first]
    let after = first
    while (after < runs.length && runs[after].end <= end) after += 1
    if (after < runs.length && runs[after].start < end) runs[after].start = end
    runs.splice(first, after - first, { start, end, height })
  }

  #calculateRow(items, actualWidth, gap, columnCount, containerWidth) {
    let column = 0
    let rowTop = 0
    let rowHeight = 0

    for (const item of items) {
      const span = this.#getColSpan(item, columnCount)
      const height = this.#getHeight(item)

      if (column > 0 && column + span > columnCount) {
        rowTop += rowHeight + gap
        rowHeight = 0
        column = 0
      }

      item.renderedWidth = span === columnCount
        ? containerWidth
        : this.#spanWidth(span, actualWidth, gap)
      item.x = column + span === columnCount
        ? this.#rightAlignedX(containerWidth, item.renderedWidth)
        : column * actualWidth + column * gap
      item.y = rowTop
      item.renderedHeight = height
      rowHeight = Math.max(rowHeight, height)

      column += span
      if (column >= columnCount) {
        rowTop += rowHeight + gap
        rowHeight = 0
        column = 0
      }
    }

    return this.#result(items, columnCount)
  }

  #calculateColumn(items, actualWidth, gap, columnCount, containerWidth) {
    const base = Math.floor(items.length / columnCount)
    const extra = items.length % columnCount
    let column = 0
    let columnEnd = base + (extra > 0 ? 1 : 0)
    let columnHeight = 0

    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]
      const height = this.#getHeight(item)
      if (index === columnEnd) {
        column += 1
        columnEnd += base + (column < extra ? 1 : 0)
        columnHeight = 0
      }

      item.x = column === columnCount - 1
        ? this.#rightAlignedX(containerWidth, actualWidth)
        : column * actualWidth + column * gap
      item.y = columnHeight
      item.renderedWidth = actualWidth
      item.renderedHeight = height
      columnHeight = item.y + height + gap
    }

    return this.#result(items, columnCount)
  }

  #validateInput(items, containerWidth, columnWidth, gap, mode) {
    if (!Array.isArray(items)) {
      throw new TypeError('LayoutEngine items must be an array')
    }
    if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
      throw new RangeError('LayoutEngine containerWidth must be a positive finite number')
    }
    if (!Number.isFinite(columnWidth) || columnWidth <= 0) {
      throw new RangeError('LayoutEngine columnWidth must be a positive finite number')
    }
    if (!Number.isFinite(gap) || gap < 0) {
      throw new RangeError('LayoutEngine gap must be a finite number greater than or equal to 0')
    }
    if (!LAYOUT_MODES.has(mode)) {
      throw new TypeError(`Unknown layout mode: ${String(mode)}`)
    }
    for (const item of items) {
      if (!item || typeof item !== 'object' || !item.data) {
        throw new TypeError('LayoutEngine items must contain layout item objects')
      }
      this.#getHeight(item)
      this.#getColSpan(item, Number.MAX_SAFE_INTEGER)
    }
  }

  #getHeight(item) {
    const height = item.data.height ?? item.renderedHeight
    if (!Number.isFinite(height) || height < 0) {
      throw new RangeError('Layout item height must be a finite number greater than or equal to 0')
    }
    return height
  }

  #getColSpan(item, columnCount) {
    const span = item.data.colSpan ?? 1
    if (!Number.isInteger(span) || span < 1) {
      throw new RangeError('Layout item colSpan must be a positive integer')
    }
    return Math.min(span, columnCount)
  }

  #spanWidth(span, actualWidth, gap) {
    return span * actualWidth + (span - 1) * gap
  }

  #rightAlignedX(containerWidth, width) {
    const x = containerWidth - width
    // If subtraction rounded up, keep the reconstructed right edge inside the
    // container instead of letting its final addition overflow.
    return x + width > containerWidth ? x - x * Number.EPSILON : x
  }

  #result(items, columnCount) {
    const containerHeight = items.reduce(
      (height, item) => Math.max(height, item.y + item.renderedHeight),
      0,
    )
    if (!Number.isFinite(containerHeight)) {
      throw new RangeError('Layout container height must remain finite')
    }
    return {
      items,
      containerHeight,
      columnCount,
    }
  }
}
