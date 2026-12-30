import '@shelamkoff/masonry/styles.css'
import {
  Masonry,
  type LayoutMode,
  type MasonryEventMap,
  type MasonryEventName,
  type MasonryItemData,
  type MasonryOptions,
} from '@shelamkoff/masonry'

export function useMasonry(container: HTMLElement, element: HTMLElement) {
  const layoutMode: LayoutMode = 'masonry'
  const options: MasonryOptions = {
    columnWidth: 200,
    layoutMode,
    gap: 16,
    autoColSpan: false,
    contentLoadTimeout: 1_000,
    loadMore: async () => false,
  }
  const item: MasonryItemData = { id: 'item', element, height: 120, colSpan: 1 }
  const masonry = new Masonry(container, options)
  const append: Promise<void> = masonry.append([item])
  const items: MasonryItemData[] = masonry.getItems()
  const columns: number = masonry.getColumnCount()

  const click = (payload: MasonryEventMap['item:click'][0]) => {
    payload.item satisfies MasonryItemData
    payload.index satisfies number
    payload.event satisfies MouseEvent
  }
  const unsubscribe: () => void = masonry.on('item:click', click)
  const eventName: MasonryEventName = 'layout:complete'
  masonry.once(eventName, ({ columnCount, containerHeight }) => {
    columnCount satisfies number
    containerHeight satisfies number
  })
  masonry.on('scroll:loadmore', () => {})
  masonry.on('scroll:error', error => { error satisfies unknown })
  masonry.off('item:click', click)

  // The wrapped EventBus invokes callbacks without a receiver. A method
  // requiring its object must be bound before registration.
  const receiver = {
    count: 0,
    onClick(this: { count: number }, payload: MasonryEventMap['item:click'][0]) {
      this.count += payload.index
    },
    onLayout(this: { count: number }, payload: MasonryEventMap['layout:complete'][0]) {
      this.count += payload.columnCount
    },
    onLoad(this: { count: number }) {
      this.count++
    },
    onError(this: { count: number }, _error: unknown) {
      this.count++
    },
  }
  // The infinite loader is also a detached application callback.
  // @ts-expect-error a loader cannot require an unavailable object receiver
  const invalidLoader: MasonryOptions = { columnWidth: 200, loadMore: receiver.onLoad }
  const boundLoader: MasonryOptions = { columnWidth: 200, loadMore: receiver.onLoad.bind(receiver) }
  const detachedLoader: MasonryOptions = {
    columnWidth: 200,
    loadMore() {
      const absent: undefined = this
      void absent
      return false
    },
  }
  void [invalidLoader, boundLoader, detachedLoader]
  // @ts-expect-error a detached handler cannot require an object receiver
  masonry.on('item:click', receiver.onClick)
  // @ts-expect-error once has the same detached receiver contract
  masonry.once('layout:complete', receiver.onLayout)
  // @ts-expect-error a no-payload handler is also detached
  masonry.on('scroll:loadmore', receiver.onLoad)
  // @ts-expect-error the error callback is detached too
  masonry.once('scroll:error', receiver.onError)
  // @ts-expect-error explicit event type cannot bind the callback receiver
  masonry.on<'layout:complete'>('layout:complete', receiver.onLayout)
  const register = masonry.on.bind(masonry)
  // @ts-expect-error binding the Masonry method does not bind its callback
  register('item:click', receiver.onClick)

  const boundClick = receiver.onClick.bind(receiver)
  const boundLayout = receiver.onLayout.bind(receiver)
  masonry.on('item:click', boundClick)
  masonry.once('layout:complete', boundLayout)
  masonry.off('item:click', boundClick)
  // off only compares identity; it never invokes the callback.
  masonry.off('item:click', receiver.onClick)
  masonry.on('item:click', function (payload) {
    const absent: undefined = this
    const index: number = payload.index
    void [absent, index]
  })
  masonry.once('layout:complete', function (this: void, payload) {
    const columns: number = payload.columnCount
    void columns
  })
  masonry.on('scroll:loadmore', function (this: undefined) {})
  masonry.once('scroll:error', function (this: unknown, error) { error satisfies unknown })

  masonry.remove('item')
  masonry.layout()
  masonry.destroy()

  // @ts-expect-error Column widths must be numeric.
  new Masonry(container, { columnWidth: '200' })
  // @ts-expect-error Event names are limited to the public event map.
  masonry.on('missing:event', () => {})
  // @ts-expect-error Click handlers receive the structured item payload.
  masonry.on('item:click', (value: string) => {})
  // @ts-expect-error Appended items require actual HTML elements.
  masonry.append([{ id: 'invalid', element: 'article' }])

  return { append, items, columns, unsubscribe }
}
