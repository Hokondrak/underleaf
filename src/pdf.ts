import { getDocument, GlobalWorkerOptions, TextLayer, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs'
import worker from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'
import 'pdfjs-dist/web/pdf_viewer.css'
import type { PdfLocation } from './api'

GlobalWorkerOptions.workerSrc = worker

type Page = {
  node: HTMLElement
  width: number
  height: number
  task?: RenderTask
  text?: TextLayer
  layer?: HTMLElement
  rendered?: boolean
}
interface Hit { page: number; indices: number[] }
type Destination = string | unknown[]
export interface Bookmark { name: string; destination: Destination; level: number }

export interface PdfMarker { kind: 'overfull' | 'float'; from: PdfLocation; to?: PdfLocation; label: string }
export interface PdfSelectionPoint { page: number; x: number; y: number }

export async function fragmentCanvas(bytes: ArrayBuffer, maxWidth: number, maxHeight: number) {
  const request = getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, useSystemFonts: true })
  try {
    const pdf = await request.promise
    const page = await pdf.getPage(1)
    const size = page.getViewport({ scale: 1 })
    const scale = Math.min(maxWidth / size.width, maxHeight / size.height, 3)
    const viewport = page.getViewport({ scale })
    const canvas = document.createElement('canvas')
    const density = Math.min(devicePixelRatio || 1, 2)
    canvas.width = Math.ceil(viewport.width * density)
    canvas.height = Math.ceil(viewport.height * density)
    canvas.style.width = `${viewport.width}px`
    canvas.style.height = `${viewport.height}px`
    const context = canvas.getContext('2d')
    if (!context) throw Error('Could not render the fragment preview.')
    await page.render({ canvasContext: context, viewport, transform: [density, 0, 0, density, 0, 0] }).promise
    return canvas
  } finally { await request.destroy() }
}

export class PdfViewer {
  private document?: PDFDocumentProxy
  private pages: Page[] = []
  private observer: IntersectionObserver
  private scale = 1
  private mode: 'width' | 'page' | 'custom' = 'width'
  private current = 1
  private generation = 0
  private paintGeneration = 0
  private searchGeneration = 0
  private link?: PdfLocation
  private lastPoint?: { page: number; x: number; y: number }
  private hits: Hit[] = []
  private selectedHit = -1
  private layoutWidth = 0
  private layoutHeight = 0
  private markers: PdfMarker[] = []

  constructor(private scroller: HTMLElement, private stack: HTMLElement,
    private onPage: (page: number, total: number, scale: number) => void,
    private onSync: (page: number, x: number, y: number) => void,
    private onError: (message: string) => void) {
    this.observer = new IntersectionObserver(entries => {
      for (const entry of entries) if (entry.isIntersecting) {
        const node = entry.target as HTMLElement
        void this.render(Number(node.dataset.page))
      }
    }, { root: scroller, rootMargin: '350px 400px' })
    new ResizeObserver(() => {
      const width = scroller.clientWidth, height = scroller.clientHeight
      if (width === this.layoutWidth && height === this.layoutHeight) return
      this.layoutWidth = width
      this.layoutHeight = height
      if (this.mode !== 'custom' && width > 0 && this.pages.length) this.layout()
    }).observe(scroller)
    scroller.addEventListener('scroll', () => {
      const nodes = this.pages
      if (!nodes.length) return
      const top = scroller.scrollTop + Math.min(scroller.clientHeight / 3, 150)
      let low = 0, high = nodes.length - 1
      while (low < high) {
        const index = Math.floor((low + high + 1) / 2)
        if (nodes[index].node.offsetTop <= top) low = index
        else high = index - 1
      }
      if (this.current !== low + 1) {
        this.current = low + 1
        this.notify()
        for (const [index, page] of this.pages.entries()) {
          if (Math.abs(index - low) > 10 && page.rendered && page.layer) {
            page.node.replaceChildren()
            page.rendered = false
            page.layer = undefined
            page.text = undefined
            page.task = undefined
          }
        }
      }
    }, { passive: true })
    const point = (event: MouseEvent) => {
      const node = (event.target as HTMLElement).closest<HTMLElement>('.pdf-page')
      if (!node) return
      const page = Number(node.dataset.page)
      const bounds = node.getBoundingClientRect()
      const element = this.pages[page - 1]
      if (!element) return
      return { page, x: (event.clientX - bounds.left) * element.width / bounds.width,
        y: (event.clientY - bounds.top) * element.height / bounds.height }
    }
    scroller.addEventListener('click', event => { this.lastPoint = point(event) })
    scroller.addEventListener('dblclick', event => {
      const selected = point(event)
      if (!selected) return
      this.onSync(selected.page, selected.x, selected.y)
    })
    scroller.addEventListener('wheel', event => {
      if (!(event.ctrlKey || event.metaKey)) return
      event.preventDefault()
      this.zoom(event.deltaY < 0 ? 1.08 : 1 / 1.08)
    }, { passive: false })
  }

  get total() { return this.pages.length }
  get page() { return this.current }
  pageHeight(page: number) { return this.pages[page - 1]?.height || 792 }
  get zoomMode() { return this.mode }
  get zoomScale() { return this.scale }
  get hitCount() { return this.hits.length }
  get hitNumber() { return this.selectedHit + 1 }
  private notify() { this.onPage(this.current, this.pages.length, this.scale) }

  clear() {
    this.generation++
    this.searchGeneration++
    this.observer.disconnect()
    this.cancelPaint()
    void this.document?.destroy().catch(() => undefined)
    this.document = undefined
    this.pages = []
    this.current = 1
    this.lastPoint = undefined
    this.link = undefined
    this.markers = []
    this.hits = []
    this.selectedHit = -1
    this.stack.replaceChildren()
    this.notify()
  }

  async load(buffer: ArrayBuffer) {
    const current = this.current
    const relative = this.scroller.scrollTop - (this.pages[current - 1]?.node.offsetTop || 0)
    this.clear()
    const generation = this.generation
    const task = getDocument({ data: new Uint8Array(buffer), isEvalSupported: false, useSystemFonts: true, enableXfa: false })
    try {
      const document = await task.promise
      if (generation !== this.generation) { await document.destroy(); return }
      this.document = document
      const first = await document.getPage(1)
      if (generation !== this.generation) return
      const size = first.getViewport({ scale: 1 })
      const fragment = window.document.createDocumentFragment()
      for (let index = 0; index < document.numPages; index++) {
        const node = window.document.createElement('article')
        node.className = 'pdf-page'
        node.dataset.page = String(index + 1)
        node.setAttribute('aria-label', `PDF page ${index + 1}`)
        this.pages.push({ node, width: size.width, height: size.height })
        fragment.append(node)
      }
      this.current = Math.min(document.numPages, current)
      this.stack.append(fragment)
      this.layout(false)
      if (current > 1 || relative > 0) this.scroller.scrollTop = this.pages[this.current - 1].node.offsetTop + relative
    } catch (error) {
      if (generation === this.generation) throw error
    }
  }

  private cancelPaint() {
    this.paintGeneration++
    for (const page of this.pages) { page.task?.cancel(); page.text?.cancel() }
  }

  private layout(preserve = true) {
    const old = this.scale
    const page = this.pages[this.current - 1]
    if (!page) return
    const offset = this.scroller.scrollTop - page.node.offsetTop
    if (this.mode !== 'custom') {
      const width = Math.max(100, this.scroller.clientWidth - 64) / page.width
      const height = Math.max(100, this.scroller.clientHeight - 60) / page.height
      this.scale = Math.min(1.7, this.mode === 'page' ? Math.min(width, height) : width)
    }
    this.observer.disconnect()
    this.cancelPaint()
    for (const item of this.pages) {
      item.task = undefined
      item.text = undefined
      item.layer = undefined
      item.rendered = false
      item.node.replaceChildren()
      this.resizePage(item)
      this.observer.observe(item.node)
    }
    if (preserve && (this.current > 1 || offset > 0)) this.scroller.scrollTop = page.node.offsetTop + offset * this.scale / old
    this.drawLink()
    this.notify()
  }

  private resizePage(page: Page) {
    page.node.style.width = `${page.width * this.scale}px`
    page.node.style.height = `${page.height * this.scale}px`
  }

  private async render(number: number) {
    const document = this.document, item = this.pages[number - 1], paint = this.paintGeneration
    if (!document || !item || item.rendered) return
    item.rendered = true
    try {
      const page = await document.getPage(number)
      if (paint !== this.paintGeneration) return
      const viewport = page.getViewport({ scale: this.scale })
      item.width = viewport.width / this.scale
      item.height = viewport.height / this.scale
      this.resizePage(item)
      const canvas = window.document.createElement('canvas')
      const ratio = Math.min(window.devicePixelRatio || 1, 2, 3300 / Math.max(viewport.width, viewport.height))
      canvas.width = Math.ceil(viewport.width * ratio)
      canvas.height = Math.ceil(viewport.height * ratio)
      canvas.setAttribute('aria-hidden', 'true')
      const ctx = canvas.getContext('2d', { alpha: false })
      if (!ctx) throw Error('Canvas rendering is unavailable.')
      item.task = page.render({ canvasContext: ctx, viewport, transform: [ratio, 0, 0, ratio, 0, 0] })
      await item.task.promise
      if (paint !== this.paintGeneration) return
      item.node.prepend(canvas)
      const layer = window.document.createElement('div')
      layer.className = 'textLayer'
      layer.style.setProperty('--scale-factor', String(this.scale))
      item.node.append(layer)
      item.layer = layer
      item.text = new TextLayer({ textContentSource: page.streamTextContent(), container: layer, viewport })
      await item.text.render()
      if (paint !== this.paintGeneration) return
      this.highlight()
      this.drawLink()
      this.drawMarkers(number)
      const annotations = await page.getAnnotations({ intent: 'display' })
      if (paint !== this.paintGeneration || item.layer !== layer) return
      for (const annotation of annotations) {
        if (annotation.subtype !== 'Link' || !annotation.dest || !annotation.rect) continue
        const rect = viewport.convertToViewportRectangle(annotation.rect)
        const link = window.document.createElement('button')
        link.type = 'button'
        link.className = 'pdf-link'
        link.setAttribute('aria-label', 'Go to linked PDF position')
        link.style.left = Math.min(rect[0], rect[2]) + 'px'
        link.style.top = Math.min(rect[1], rect[3]) + 'px'
        link.style.width = Math.abs(rect[2] - rect[0]) + 'px'
        link.style.height = Math.abs(rect[3] - rect[1]) + 'px'
        link.addEventListener('click', () => { void this.visit(annotation.dest).catch(error => this.onError(String(error))) })
        item.node.append(link)
      }
    } catch (error) {
      if (paint === this.paintGeneration) this.onError(error instanceof Error ? error.message : String(error))
    }
  }

  fit(mode: 'width' | 'page') { this.mode = mode; this.layout() }
  zoom(multiplier: number) { this.setZoom(this.scale * multiplier) }
  setZoom(scale: number) {
    this.mode = 'custom'
    this.scale = Math.min(4, Math.max(0.25, scale))
    this.layout()
  }

  go(page: number) {
    if (!this.pages.length || !Number.isFinite(page)) return
    const number = Math.max(1, Math.min(this.pages.length, Math.trunc(page)))
    this.scroller.scrollTop = number === 1 ? 0 : this.pages[number - 1].node.offsetTop - 12
    this.current = number
    this.notify()
  }

  showLocation(location: PdfLocation) {
    if (!this.pages[location.page - 1]) return
    this.go(location.page)
    this.link = location
    this.drawLink()
    this.lastPoint = { page: location.page, x: location.x, y: location.y }
    const page = this.pages[location.page - 1]
    this.scroller.scrollTop = page.node.offsetTop + location.y * this.scale - this.scroller.clientHeight / 2
  }

  private drawLink() {
    this.stack.querySelector('.sync-highlight')?.remove()
    if (!this.link) return
    const { page, x, y, width, height } = this.link
    const item = this.pages[page - 1]
    if (!item) return
    const marker = document.createElement('span')
    marker.className = 'sync-highlight'
    marker.style.left = `${Math.max(0, x * this.scale)}px`
    marker.style.top = `${Math.max(0, (y - Math.max(height, 10)) * this.scale)}px`
    marker.style.width = `${Math.max(12, Math.min(width, item.width - x)) * this.scale}px`
    marker.style.height = `${Math.max(height + 3, 12) * this.scale}px`
    item.node.append(marker)
  }

  jumpToSource() {
    const point = this.lastPoint?.page === this.current ? this.lastPoint : undefined
    const page = this.pages[this.current - 1]
    if (!page) return
    this.onSync(this.current, point?.x ?? page.width / 2, point?.y ??
      Math.min(page.height - 4, Math.max(4, (this.scroller.scrollTop - page.node.offsetTop + this.scroller.clientHeight / 2) / this.scale)))
  }

  async find(query: string) {
    const generation = ++this.searchGeneration
    const document = this.document
    this.hits = []
    this.selectedHit = -1
    const term = query.trim().toLocaleLowerCase().replace(/\s+/g, ' ')
    if (!document || !term) { this.highlight(); return }
    const hits: Hit[] = []
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
      const page = await document.getPage(pageNumber)
      if (generation !== this.searchGeneration) return
      const text = await page.getTextContent()
      if (generation !== this.searchGeneration) return
      const segments = text.items.flatMap(item => 'str' in item ? [item.str.toLocaleLowerCase().replace(/\s+/g, ' ')] : [])
      const starts: number[] = []
      let position = 0
      for (const segment of segments) { starts.push(position); position += segment.length + 1 }
      const full = segments.join(' ')
      for (let index = full.indexOf(term); index !== -1; index = full.indexOf(term, index + term.length)) {
        const indices = segments.flatMap((segment, id) => starts[id] < index + term.length && starts[id] + segment.length > index ? [id] : [])
        hits.push({ page: pageNumber, indices })
        if (hits.length >= 5000) break
      }
      if (hits.length >= 5000) break
    }
    if (generation !== this.searchGeneration) return
    this.hits = hits
    this.nextHit(1)
  }

  nextHit(step: number) {
    if (!this.hits.length) { this.highlight(); return }
    this.selectedHit = (this.selectedHit + step + this.hits.length) % this.hits.length
    const hit = this.hits[this.selectedHit]
    this.go(hit.page)
    this.highlight()
    const highlight = this.pages[hit.page - 1].layer?.querySelector('.pdf-hit-active')
    highlight?.scrollIntoView({ block: 'center', inline: 'nearest' })
  }

  setMarkers(markers: PdfMarker[]) {
    this.markers = markers
    this.pages.forEach((page, index) => {
      page.node.querySelector('.pdf-overlay')?.remove()
      if (page.rendered) this.drawMarkers(index + 1)
    })
  }

  private drawMarkers(number: number) {
    const page = this.pages[number - 1]
    if (!page) return
    page.node.querySelector('.pdf-overlay')?.remove()
    const matches = this.markers.filter(item => item.from.page === number || item.to?.page === number)
    if (!matches.length) return
    const overlay = document.createElement('div')
    overlay.className = 'pdf-overlay'
    const px = (value: number) => value * this.scale + 'px'
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('width', '100%')
    svg.setAttribute('height', '100%')
    overlay.append(svg)
    for (const item of matches) {
      const first = item.from.page === number
      const position = first ? item.from : item.to!
      if (item.kind === 'overfull') {
        const rect = document.createElement('span')
        rect.className = 'pdf-overfull'
        rect.title = item.label
        rect.style.left = px(position.x)
        rect.style.top = px(Math.max(0, position.y - Math.max(position.height, 8)))
        rect.style.width = px(Math.max(position.width, 16))
        rect.style.height = px(Math.max(position.height + 3, 10))
        overlay.append(rect)
        continue
      }
      const to = first ? item.to : item.from
      if (!to) continue
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'pdf-float-marker'
      button.title = item.label
      button.textContent = to.page === number ? (first ? '↗' : '↙') : (first ? '→ ' : '← ') + to.page
      const x = Math.min(page.width - 26, Math.max(6, position.x + Math.min(position.width, 90)))
      const y = Math.max(2, position.y - Math.max(position.height, 12) / 2)
      button.style.left = px(x)
      button.style.top = px(y)
      button.onclick = event => { event.stopPropagation(); this.showLocation(to) }
      overlay.append(button)
      if (!first || to.page !== number) continue
      const tx = Math.min(page.width - 26, Math.max(6, to.x + Math.min(to.width, 90)))
      const ty = Math.max(2, to.y - Math.max(to.height, 12) / 2)
      const arrow = document.createElementNS(svg.namespaceURI, 'path')
      const X = (x + 5) * this.scale, Y = (y + 6) * this.scale
      const TX = (tx + 7) * this.scale, TY = (ty + 6) * this.scale
      const bend = Math.max(X, TX) + 32
      arrow.setAttribute('d', `M${X} ${Y} C${bend} ${Y} ${bend} ${TY} ${TX} ${TY} m6 -4 -6 4 6 4`)
      arrow.setAttribute('class', 'pdf-float-arrow')
      svg.append(arrow)
    }
    page.node.append(overlay)
  }

  async thumbnail(location: PdfLocation) {
    const page = await this.document?.getPage(location.page)
    if (!page) return undefined
    const viewport = page.getViewport({ scale: 1 })
    const cropWidth = Math.min(viewport.width, Math.max(180, location.width + 22))
    const cropHeight = Math.min(viewport.height, Math.max(105, location.height * 3))
    const x = Math.min(Math.max(0, location.x - 12), viewport.width - cropWidth)
    const y = Math.min(Math.max(0, location.y - cropHeight * .74), viewport.height - cropHeight)
    const scale = Math.min(1.5, 325 / cropWidth)
    const canvas = document.createElement('canvas')
    canvas.width = Math.ceil(cropWidth * scale)
    canvas.height = Math.ceil(cropHeight * scale)
    const context = canvas.getContext('2d')
    if (!context) return undefined
    await page.render({ canvasContext: context, viewport, transform: [scale, 0, 0, scale, -x * scale, -y * scale] }).promise
    return canvas
  }

  selection(): [PdfSelectionPoint, PdfSelectionPoint] | undefined {
    const selection = window.getSelection()
    if (!selection || selection.isCollapsed || !selection.rangeCount) return
    const range = selection.getRangeAt(0)
    const first = range.startContainer.parentElement?.closest<HTMLElement>('.pdf-page')
    const last = range.endContainer.parentElement?.closest<HTMLElement>('.pdf-page')
    if (!first || !last || !this.stack.contains(first) || !this.stack.contains(last)) return
    const rects = [...range.getClientRects()]
    const start = rects[0], end = rects.at(-1)
    if (!start || !end) return
    const coordinates = (page: HTMLElement, x: number, y: number) => {
      const number = Number(page.dataset.page), box = page.getBoundingClientRect()
      const size = this.pages[number - 1]
      return { page: number, x: (x - box.left) * size.width / box.width, y: (y - box.top) * size.height / box.height }
    }
    return [coordinates(first, start.left + 1, start.top + start.height / 2),
      coordinates(last, end.right - 1, end.top + end.height / 2)]
  }

  async bookmarks(): Promise<Bookmark[]> {
    const outline = await this.document?.getOutline()
    if (!outline) return []
    const result: Bookmark[] = []
    const walk = (entries: typeof outline, level: number) => {
      for (const entry of entries) {
        if (entry.dest) result.push({ name: entry.title, destination: entry.dest, level })
        walk(entry.items, level + 1)
      }
    }
    walk(outline, 0)
    return result
  }

  async visit(value: Destination) {
    const document = this.document
    if (!document) return
    const location = typeof value === 'string' ? await document.getDestination(value) : value
    if (!location?.length || document !== this.document) return
    const reference = location[0]
    const pageIndex = typeof reference === 'number' ? reference :
      await document.getPageIndex(reference as Parameters<PDFDocumentProxy['getPageIndex']>[0])
    if (document !== this.document) return
    this.go(pageIndex + 1)
    if (typeof location[3] === 'number') {
      const item = this.pages[pageIndex]
      const page = await document.getPage(pageIndex + 1)
      if (item && document === this.document) {
        const viewport = page.getViewport({ scale: this.scale })
        const [, y] = viewport.convertToViewportPoint(typeof location[2] === 'number' ? location[2] : 0, location[3])
        this.scroller.scrollTop = Math.max(0, item.node.offsetTop + y - 25)
      }
    }
  }

  private highlight() {
    for (const page of this.pages) {
      page.layer?.querySelectorAll('.pdf-hit,.pdf-hit-active').forEach(span => span.classList.remove('pdf-hit', 'pdf-hit-active'))
    }
    for (const [index, hit] of this.hits.entries()) {
      const divs = this.pages[hit.page - 1]?.text?.textDivs
      for (const idx of hit.indices) divs?.[idx]?.classList.add(index === this.selectedHit ? 'pdf-hit-active' : 'pdf-hit')
    }
  }
}
