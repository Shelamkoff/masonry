import { isHTMLElement } from './utils.js'

const MAX_TIMEOUT_MS = 2_147_483_647

/**
 * Waits until images, video metadata, and web fonts are ready for measurement.
 */
export class ContentLoader {
  #pending = new Set()
  #timeout

  /**
   * @param {{ timeout?: number }} [options]
   */
  constructor(options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('ContentLoader options must be an object')
    }
    const timeout = options.timeout ?? 10_000
    if (!Number.isFinite(timeout) || timeout < 0) {
      throw new RangeError('ContentLoader timeout must be a finite number greater than or equal to 0')
    }
    this.#timeout = timeout
  }

  /**
   * @param {HTMLElement} element
   * @returns {Promise<void>}
   */
  waitForContent(element) {
    return this.#wait(element, this.#timeout, true)
  }

  /**
   * Recheck font selection after the grid assigns its final column span.
   * @param {HTMLElement} element
   * @param {number} remaining
   * @returns {Promise<void>}
   */
  waitForFonts(element, remaining) {
    return this.#wait(element, remaining, false)
  }

  async #wait(element, timeoutMs, media) {
    if (!isHTMLElement(element)) {
      throw new TypeError('ContentLoader element must be an HTMLElement')
    }

    const controller = new AbortController()
    const { signal } = controller
    this.#pending.add(controller)

    try {
      const pendingMedia = []
      if (media) {
        const images = this.#collect(element, 'img')
        for (const image of images) {
          if (signal.aborted) return
          if (!image.complete) {
            pendingMedia.push(this.#waitForEvents(image, ['load', 'error'], signal, () => image.complete))
          }
        }

        if (signal.aborted) return
        const videos = this.#collect(element, 'video')
        for (const video of videos) {
          if (signal.aborted) return
          const readyState = video.readyState
          if (signal.aborted) return
          if (readyState < video.HAVE_METADATA && !video.error) {
            pendingMedia.push(this.#waitForEvents(video, ['loadedmetadata', 'error'], signal, () => {
              const state = video.readyState
              return signal.aborted || state >= video.HAVE_METADATA || Boolean(video.error)
            }))
          }
        }
      }

      if (signal.aborted) return
      const fonts = element.ownerDocument.fonts
      if (signal.aborted) return
      if (fonts) {
        pendingMedia.push(Promise.resolve(fonts.ready).then(() => undefined))
      }

      if (pendingMedia.length === 0) return

      let timer
      const timeout = new Promise(resolve => {
        // A larger delay overflows native timers and fires almost immediately.
        const deadline = timeoutMs > MAX_TIMEOUT_MS ? performance.now() + timeoutMs : 0
        const schedule = remaining => {
          if (signal.aborted) return
          if (remaining <= MAX_TIMEOUT_MS) {
            timer = setTimeout(resolve, remaining)
          } else {
            timer = setTimeout(() => schedule(Math.max(0, deadline - performance.now())), MAX_TIMEOUT_MS)
          }
        }
        schedule(timeoutMs)
      })
      const aborted = new Promise(resolve => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', resolve, { once: true })
      })

      try {
        await Promise.race([
          Promise.allSettled(pendingMedia),
          aborted,
          timeout,
        ])
      } finally {
        clearTimeout(timer)
      }
    } finally {
      controller.abort()
      this.#pending.delete(controller)
    }
  }

  cancelAll() {
    // Cleanup can synchronously start another wait. Only abort this batch.
    const pending = this.#pending
    this.#pending = new Set()
    for (const controller of pending) {
      controller.abort()
    }
  }

  #collect(element, selector) {
    const descendants = Array.from(element.querySelectorAll(selector))
    return element.matches(selector) ? [element, ...descendants] : descendants
  }

  #waitForEvents(target, eventNames, signal, isReady) {
    return new Promise(resolve => {
      let settled = false
      let registering = true
      let delivered = false
      let verificationTimer = null
      const done = () => {
        if (settled) return
        settled = true
        if (verificationTimer !== null) clearTimeout(verificationTimer)
        verificationTimer = null
        for (const eventName of eventNames) {
          target.removeEventListener(eventName, onMediaEvent)
        }
        signal.removeEventListener('abort', done)
        resolve()
      }
      const verify = () => {
        if (settled) return
        if (signal.aborted) return done()
        try {
          if (isReady()) done()
        } catch { done() }
      }
      const onMediaEvent = () => {
        // A native event may run microtasks between its listeners. Recheck
        // current readiness in one owned task after the entire dispatch, so
        // application handlers can synchronously replace a retired resource.
        if (settled) return
        if (registering) delivered = true
        else if (verificationTimer === null) {
          verificationTimer = setTimeout(() => {
            verificationTimer = null
            verify()
          }, 0)
        }
      }

      // A host hook may cancel the wait or throw after adding a listener.
      // Retain the listeners only while the same bounded wait owns the media.
      if (signal.aborted) return resolve()
      try {
        for (const eventName of eventNames) {
          target.addEventListener(eventName, onMediaEvent)
          if (signal.aborted) return done()
          // A synchronous event during registration has already finished
          // dispatching when addEventListener returns.
          if (delivered) {
            delivered = false
            verify()
            if (settled) return
          }
        }
        signal.addEventListener('abort', done, { once: true })
        registering = false
      } catch {
        done()
      }
    })
  }
}
