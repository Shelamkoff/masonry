/**
 * Trailing-edge debounce with cancel support.
 * Returns a debounced function that delays invocation until `wait` ms
 * after the last call. Attach `.cancel()` to abort any pending call.
 *
 * @param {Function} fn
 * @param {number} wait
 * @returns {Function & { cancel(): void }}
 */
export function debounce(fn, wait) {
  let timeoutId

  const debounced = (...args) => {
    clearTimeout(timeoutId)
    timeoutId = setTimeout(() => fn(...args), wait)
  }

  debounced.cancel = () => {
    clearTimeout(timeoutId)
    timeoutId = undefined
  }

  return debounced
}

/**
 * Generates a short unique ID.
 * @returns {string}
 */
export function uid() {
  return Math.random().toString(36).slice(2, 10)
}

/**
 * Clamps a number between min and max (inclusive).
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
export function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max)
}

/**
 * Counts columns for prevalidated finite dimensions without overflowing the
 * sum of the container width and gap.
 * @param {number} containerWidth
 * @param {number} columnWidth
 * @param {number} gap
 * @returns {number}
 */
export function getColumnCount(containerWidth, columnWidth, gap) {
  const containerWithGap = containerWidth + gap
  const columnWithGap = columnWidth + gap
  let count = Math.max(
    1,
    Number.isFinite(containerWithGap)
      ? Math.floor(containerWithGap / columnWithGap)
      : Math.floor((containerWidth - columnWidth) / columnWithGap) + 1,
  )
  if (!Number.isSafeInteger(count)) {
    throw new RangeError('Masonry column count must be a positive safe integer')
  }

  function fits(columns) {
    const gaps = (columns - 1) * gap
    if (gaps >= containerWidth) return false
    const width = columns * columnWidth + gaps
    // Near a boundary the quotient and the sum can round in opposite
    // directions. Reconstruct the CSS lengths in exact integer units when
    // possible, then compare without giving a narrower container extra room.
    if (Math.abs(width - containerWidth) <= 2 * Number.EPSILON * containerWidth) {
      for (let scale = 1; Number.isSafeInteger(scale); scale *= 10) {
        const columnUnits = Math.round(columnWidth * scale)
        const gapUnits = Math.round(gap * scale)
        const total = columns * columnUnits + (columns - 1) * gapUnits
        // A rounding error of half a unit can change the reconstructed
        // decimal. Keep the original precision for computed column widths.
        if (total * Number.EPSILON >= 0.5) break
        if (columnUnits / scale === columnWidth && gapUnits / scale === gap) {
          return total / scale <= containerWidth
        }
      }
      // Use the same division as LayoutEngine for e.g. one third of a row.
      return (containerWidth - gaps) / columns >= columnWidth
    }
    return width <= containerWidth
  }

  while (count > 1 && !fits(count)) count -= 1
  if (Number.isSafeInteger(count + 1) && fits(count + 1)) count += 1

  return count
}

/**
 * Recognizes HTML elements across realms, including nodes adopted from an iframe.
 * Calling a native DOM method also rejects objects that only imitate node fields.
 *
 * @param {unknown} value
 * @returns {value is HTMLElement}
 */
export function isHTMLElement(value) {
  if (value?.nodeType !== 1 || value.namespaceURI !== 'http://www.w3.org/1999/xhtml') {
    return false
  }
  const matches = globalThis.HTMLElement?.prototype.matches
    ?? value.ownerDocument?.defaultView?.Element?.prototype.matches
  if (typeof matches !== 'function') return false

  try {
    return matches.call(value, '*')
  } catch {
    return false
  }
}
