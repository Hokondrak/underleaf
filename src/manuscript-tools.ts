import { api, basename, dirname, errorText, escapeHtml as esc,
  type Build, type IndexedFile, type PdfLocation, type Project, type Settings } from './api'
import { asGrid, clipboardPng, findTable, latexText, pasteContents, readDelimited, richToLatex, tableLatex,
  type TableGrid } from './authoring'
import { dialog, field, form, quickOpen, select, toast } from './dialogs'
import type { SourceEditor } from './editor'
import { icon } from './icons'
import { codeOnly, proseText } from './latex'
import { Manuscript, ManuscriptFile, expandMacro, inspect,
  type Note, type Occurrence, type Site, type Span } from './manuscript'
import { fragmentCanvas, type PdfMarker, type PdfViewer } from './pdf'
import { $, button } from './ui'

type SectionTab = 'overview' | 'checks' | 'tasks' | 'symbols'
interface Host {
  project: () => Project | undefined
  preview: () => string | undefined
  editor: SourceEditor
  pdf: PdfViewer
  open: (path: string, line?: number, column?: number, length?: number) => Promise<void>
  sources: () => Promise<IndexedFile[]>
  apply: (files: IndexedFile[], label: string) => Promise<void>
  settings: (change: Partial<Settings>) => Promise<void>
  refresh: () => Promise<void>
  rebuild: () => void
  focusSource: () => void
}

interface LatexNode { name: string; from: number; to: number; x: number; y: number; coordinate: Span }
const tabs: [SectionTab, string][] = [['overview', 'Overview'], ['checks', 'Checks'], ['tasks', 'Tasks'], ['symbols', 'Symbols']]

function errorToast(error: unknown) { toast(errorText(error), true) }

async function writeClipboard(text: string) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const target = document.createElement('textarea')
    target.style.position = 'fixed'
    target.style.opacity = '0'
    target.value = text
    document.body.append(target)
    target.select()
    const result = document.execCommand('copy')
    target.remove()
    if (!result) throw Error('Clipboard access is unavailable.')
  }
}

export function reorderSections(source: string, file: ManuscriptFile, from: number, to: number): string | undefined {
  const moving = file.sections[from], target = file.sections[to]
  if (!moving || !target || from === to || moving.level !== target.level || !moving.title || !target.title) return
  const getParent = (index: number) => file.sections.slice(0, index).reverse().find(section => section.level < file.sections[index].level)
  if (getParent(from) !== getParent(to) || (target.from > moving.from && target.from < moving.to)) return
  const text = source.slice(moving.from, moving.to)
  const position = from < to ? target.to : target.from
  const rest = source.slice(0, moving.from) + source.slice(moving.to)
  const insertion = position < moving.from ? position : position - text.length
  const left = rest.slice(0, insertion), right = rest.slice(insertion)
  const leading = left && !left.endsWith('\n') && !text.startsWith('\n') ? '\n' : ''
  const trailing = right && !text.endsWith('\n') && !right.startsWith('\n') ? '\n' : ''
  return left + leading + text + trailing + right
}

export function tikzNodes(body: string): LatexNode[] {
  const cleaned = codeOnly(body)
  return [...cleaned.matchAll(/(?:\\node|\bnode)\s*(?:\[[^\]\n]*\]\s*)?\(([\w-]+)\)\s+at\s*(\(\s*(-?(?:\d+(?:\.\d+)?|\.\d+))\s*,\s*(-?(?:\d+(?:\.\d+)?|\.\d+))\s*\))/g)]
    .map(match => {
      const from = match.index!, coordinate = from + match[0].lastIndexOf(match[2])
      return { from, to: from + match[0].length, name: match[1], x: Number(match[3]), y: Number(match[4]),
        coordinate: { from: coordinate, to: coordinate + match[2].length } }
    })
}

export class ManuscriptTools {
  readonly index = new Manuscript()
  private sourceFiles: Pick<IndexedFile, 'path' | 'text'>[] = []
  private localChecks: Note[] = []
  private rows: Note[] = []
  private tab: SectionTab = 'overview'
  private currentBuild?: Build
  private fullPages = 0
  private pdfRequest = 0
  private lintRequest = 0
  private sourceRequest = 0
  private typingTimer = 0
  private overlays = { boxes: true, floats: false }
  private fitBySection = new Map<string, number>()

  constructor(private host: Host) {}

  reset() {
    this.sourceFiles = []
    this.index.update([])
    this.localChecks = []
    this.clearBuild()
    this.pdfRequest++
    this.lintRequest++
    this.sourceRequest++
    clearTimeout(this.typingTimer)
    this.render()
  }

  update(files: Pick<IndexedFile, 'text' | 'path'>[]) {
    this.sourceFiles = files
    this.index.update(files)
    this.render()
  }

  changed(path: string, text: string) {
    const request = ++this.sourceRequest
    clearTimeout(this.typingTimer)
    this.typingTimer = window.setTimeout(() => {
      if (request !== this.sourceRequest) return
      this.sourceFiles = this.sourceFiles.some(file => file.path === path)
        ? this.sourceFiles.map(file => file.path === path ? { path, text } : file)
        : [...this.sourceFiles, { path, text }]
      this.index.update(this.sourceFiles)
      this.render()
    }, 240)
  }

  file(path: string, content: string) {
    const current = this.index.files.get(path)
    return current?.text === content ? current : new ManuscriptFile(path, content)
  }

  private preamble(project: Project) {
    const editor = this.host.editor
    const main = editor.active === project.settings.main ? this.file(editor.active, editor.text()) : this.index.files.get(project.settings.main)
    return main?.preamble || '\\documentclass{article}\n'
  }

  pickTab(tab: SectionTab) {
    this.tab = tab
    this.render()
  }

  jump(index: number) {
    const site = this.rows[index]
    if (site) return this.host.open(site.path, site.line, site.column)
  }

  render() {
    const panel = document.querySelector<HTMLElement>('#manuscript-panel')
    const project = this.host.project()
    if (!panel || panel.hidden || !project) return
    const results = inspect(this.index, project.files, project.settings.main)
    const external = this.localChecks.filter(note => !note.path || this.index.files.has(note.path))
    const checks = results.checks.concat(external)
    const { tasks, symbols } = results
    const filters = panel.querySelector<HTMLElement>('.manuscript-tabs')!
    filters.innerHTML = tabs.map(([value, name]) =>
      `<button type="button" class="${this.tab === value ? 'chosen' : ''}" data-action="manuscript-tab" data-tab="${value}"
        aria-pressed="${this.tab === value}">${name}${value === 'checks' && checks.length ? ` <span>${checks.length}</span>` : ''}</button>`).join('')
    const body = panel.querySelector<HTMLElement>('#manuscript-content')!
    if (this.tab === 'overview') {
      const reachable = this.index.document(project.settings.main)
      const files = [...reachable.keys()].flatMap(path => this.index.files.get(path) || [])
      const sections = files.flatMap(file => file.sections)
      const words = files.reduce((total, file) => total + file.words, 0)
      const pages = this.fullPages
      const target = project.settings.pageTarget
      const wordTarget = project.settings.sectionWordTarget
      const largest = sections.reduce<(typeof sections)[number] | undefined>((top, section) => {
        if (!top) return section
        const share = this.fitBySection.get(`${section.path}:${section.line}`)
        const previous = this.fitBySection.get(`${top.path}:${top.line}`)
        if (share !== undefined || previous !== undefined) return (share ?? -1) > (previous ?? -1) ? section : top
        return section.words > top.words ? section : top
      }, undefined)
      const delta = target - pages
      const budget = !pages ? 'Build the whole document to measure pages' : !target ? `${pages} ${pages === 1 ? 'page' : 'pages'}` :
        delta === 0 ? 'On target' : `${Math.abs(delta)} ${Math.abs(delta) === 1 ? 'page' : 'pages'} ${delta > 0 ? 'under' : 'over'}`
      const fraction = Math.min(1, target ? pages / target : pages ? 1 : 0)
      this.rows = sections.map(section => ({ ...section, category: 'Sections', title: section.title, message: `${section.words} words` }))
      body.innerHTML = `<div class="manuscript-budget">
          <div class="budget-title"><strong>Page budget</strong><button type="button" data-action="budgets">${target ? pages + ' / ' + target : 'Set target'}</button></div>
          <div class="budget-track ${target && delta < 0 ? 'over' : ''}" role="progressbar" aria-label="Page budget"
            aria-valuemin="0" aria-valuemax="${target || Math.max(pages, 1)}" aria-valuenow="${Math.min(target || pages, pages)}"><span style="width:${fraction * 100}%"></span></div>
          <span>${budget} · ${words.toLocaleString()} words</span>
          ${largest ? `<small>Largest ${this.fitBySection.size ? 'in PDF' : 'by words'} · ${esc(largest.title)}</small>` : ''}
        </div>
        <div class="manuscript-group">Section words</div>
        ${sections.map((section, index) => {
          const difference = wordTarget ? wordTarget - section.words : 0
          const detail = `${section.words}${wordTarget ? ` / ${wordTarget} · ${difference === 0 ? 'on target' :
            Math.abs(difference) + (difference < 0 ? ' over' : ' left')}` : ' words'}`
          return `<button type="button" class="manuscript-row" data-action="manuscript-jump" data-index="${index}">
            <span>${esc(section.title)}</span><small>${detail}</small></button>`
        }).join('') || '<p class="side-summary">No document sections found.</p>'}`
      return
    }
    this.rows = this.tab === 'checks' ? checks : this.tab === 'tasks' ? tasks : symbols
    let previous = ''
    const grouped = [...this.rows].sort((a, b) => a.category.localeCompare(b.category) || a.path.localeCompare(b.path) || a.line - b.line)
    this.rows = grouped
    body.innerHTML = (this.tab === 'checks' ? `<div class="manuscript-check-actions">
       <button type="button" class="secondary" data-action="run-prose-checks">Check current file</button></div>` : '') +
      (grouped.slice(0, 750).map((entry, index) => {
        const heading = entry.category !== previous ? `<div class="manuscript-group">${esc(entry.category)}</div>` : ''
        previous = entry.category
        return heading + `<button type="button" class="manuscript-row" data-action="manuscript-jump" data-index="${index}">
          <span>${esc(entry.title)}</span><small>${esc(entry.message)}</small>
          <small class="note-location">${esc(basename(entry.path))}:${entry.line}</small></button>`
      }).join('') || '<p class="side-summary">Nothing to show.</p>')
  }

  async budgets() {
    const project = this.host.project()
    if (!project) return
    const result = await form('Manuscript targets',
      field('Page limit', 'pages', String(project.settings.pageTarget || ''), 'number', 'min="0" max="10000"') +
      field('Words per section', 'words', String(project.settings.sectionWordTarget || ''), 'number', 'min="0" max="100000"'), 'Save targets')
    if (!result) return
    await this.host.settings({ pageTarget: Number(result.get('pages')) || 0, sectionWordTarget: Number(result.get('words')) || 0 })
    this.render()
  }

  async lint(manual = false) {
    const project = this.host.project(), path = this.host.editor.active
    if (!project || !path || !/\.(tex|ltx|sty|cls)$/i.test(path)) return
    if (!manual && !project.settings.lintChktex && !project.settings.lintLanguage) return
    const request = ++this.lintRequest
    const text = this.host.editor.text()
    const file = this.file(path, text)
    const checks: Note[] = []
    const errors: string[] = []
    const spot = (line: number, column: number) => ({ path, line, column, from: 0, to: 0 })
    await Promise.all([
      project.settings.lintChktex || manual ? api.chktex(project.id, path, text).then(result => {
        for (const row of result.output.split('\n')) {
          const [line, column, number, , ...message] = row.split('\t')
          if (Number(line) > 0) checks.push({ ...spot(Number(line), Number(column) || 1), category: 'ChkTeX', title: `Warning ${number}`, message: message.join('\t') })
        }
      }).catch(error => errors.push(`ChkTeX · ${errorText(error)}`)) : null,
      project.settings.lintLanguage || manual ? (() => {
        const clean = proseText(text).slice(file.start, Math.min(file.end, file.start + 20000))
        const safe = new TextEncoder().encode(clean).length < 28000 ? clean : clean.slice(0, 8000)
        if (!safe.trim()) return null
        return api.languageTool(project.id, safe, project.settings.language || 'en-US').then(result => {
          for (const item of result.matches || []) {
            const from = file.start + item.offset
            checks.push({ ...file.site({ from, to: from + item.length }), category: 'LanguageTool',
              title: item.rule?.id || 'Grammar', message: item.message })
          }
        }).catch(error => { if (manual) errors.push(errorText(error)) })
      })() : null,
    ])
    if (request !== this.lintRequest || this.host.project() !== project || this.host.editor.active !== path || this.host.editor.text() !== text) return
    this.localChecks = this.localChecks.filter(item => item.path !== path).concat(checks)
    this.render()
    if (manual && errors.length) toast(errors.join('\n'), true)
    else if (manual) toast(checks.length ? `${checks.length} local lint findings` : 'Local checks complete')
  }

  tooltip(path: string, text: string, position: number): { span: Span; dom: HTMLElement } | undefined {
    const project = this.host.project()
    if (!project) return
    const file = this.file(path, text)
    const direct = file.symbolAt(position)
    const invocation = file.commands.find(cmd => cmd.from <= position && position < cmd.from + cmd.name.length + 1)
    const argument = invocation && file.occurrences.find(item => (item.kind === 'cite' || item.kind === 'label')
      && !item.declaration && invocation.from < item.from && item.to <= invocation.to)
    const symbol = direct?.kind === 'macro' && argument ? argument : direct || argument
    const span = symbol && invocation && argument === symbol ? { from: invocation.from, to: symbol.to } : symbol
    const token = this.host.preview()
    const card = document.createElement('section')
    card.className = 'manuscript-tooltip'
    const title = (name: string, detail?: string) => {
      const heading = document.createElement('strong')
      heading.textContent = name
      card.append(heading)
      if (detail) {
        const subtitle = document.createElement('p')
        subtitle.textContent = detail
        card.append(subtitle)
      }
    }
    const addButton = (name: string, task: () => Promise<unknown>) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'secondary'
      button.textContent = name
      button.onclick = () => { void task().catch(errorToast) }
      card.append(button)
    }
    if (symbol?.kind === 'cite') {
      const entry = this.index.bibliography(symbol.name) || file.bibliography.find(item => item.key === symbol.name)
      if (!entry) return
      const author = entry.fields.author || entry.fields.editor
      const year = entry.fields.year || entry.fields.date?.slice(0, 4)
      title(entry.fields.title || entry.key, [author?.replace(/\s+and\s+/gi, ' · '), year].filter(Boolean).join(' · '))
      const linked = (entry.fields.file || '').split(';').map(part => part.trim().replace(/^:/, '').replace(/:(?:pdf|application\/pdf)$/i, '')).filter(Boolean)
      const names = [...linked, ...linked.map(name => dirname(entry.site.path) ? dirname(entry.site.path) + '/' + name : name),
        entry.key + '.pdf', 'papers/' + entry.key + '.pdf']
      addButton('Open local PDF', () => api.openReferencePdf(project.id, names))
      return { span: span || symbol, dom: card }
    }
    if (symbol?.kind === 'label' && !symbol.declaration) {
      const definition = this.index.occurrences('label', symbol.name).find(item => item.declaration)
      if (!definition) return
      const target = this.index.float(symbol.name)
      title(symbol.name, target ? `${target.type} · ${basename(definition.path)}:${definition.line}` : `${basename(definition.path)}:${definition.line}`)
      if (token) {
        const thumbnail = document.createElement('div')
        thumbnail.className = 'reference-thumbnail'
        thumbnail.textContent = 'Loading PDF location…'
        card.append(thumbnail)
        const location = target?.content || definition
        void api.forward(project.id, token, location.path, location.line, location.column).then(where =>
          this.host.pdf.thumbnail(where)).then(canvas => {
            if (canvas) thumbnail.replaceChildren(canvas)
            else thumbnail.remove()
          }).catch(() => thumbnail.remove())
      }
      addButton('Go to definition', () => this.host.open(definition.path, definition.line, definition.column))
      return { span: span || symbol, dom: card }
    }
    if (symbol?.kind === 'macro') {
      const macro = file.macros.get(symbol.name) || this.index.macro(symbol.name)
      if (macro) {
        title('\\' + symbol.name, `${basename(macro.site.path)}:${macro.site.line}`)
        const definition = document.createElement('pre'), expansion = document.createElement('pre')
        definition.textContent = macro.definition
        const invoked = file.commands.find(cmd => cmd.from === symbol.from - 1)
        expansion.textContent = '→ ' + expandMacro(macro, invoked)
        card.append(definition, expansion)
        addButton('Go to definition', () => this.host.open(macro.site.path, macro.site.line, macro.site.column))
        return { span: span || symbol, dom: card }
      }
    }
    const math = file.math.find(item => item.from <= position && position < item.to)
    if (!math) return
    title('Math preview')
    const output = document.createElement('div')
    output.className = 'reference-thumbnail'
    output.textContent = 'Typesetting with project preamble…'
    card.append(output)
    const source = math.environment ? math.body : math.display ? '\\[' + math.body + '\\]' : '\\(' + math.body + '\\)'
    void this.renderFragment(project, source, [], 320, 140).then(result => {
      output.replaceChildren(result.canvas)
    }).catch(error => { output.textContent = errorText(error) })
    return { span: math, dom: card }
  }

  async rename() {
    const path = this.host.editor.active
    const sources = await this.host.sources()
    this.update(sources)
    const file = this.index.files.get(path)
    const location = this.host.editor.position()
    const offset = (file?.text.split('\n').slice(0, location.line - 1).reduce((sum, line) => sum + line.length + 1, 0) || 0) + location.column - 1
    const occurrence = file?.symbolAt(offset)
    if (occurrence && this.index.occurrences(occurrence.kind, occurrence.name).some(item => item.declaration)) {
      return this.renameSymbol(occurrence)
    }
    const entries = [...this.index.files.values()].flatMap(file => file.occurrences.filter(item => item.declaration))
    quickOpen('Rename project symbol', 'Find a label, macro, or citation key', entries,
      item => (item.kind === 'macro' ? '\\' : '') + item.name, item => item.kind + ' · ' + item.path,
      item => { void this.renameSymbol(item).catch(errorToast) })
  }

  private async renameSymbol(entry: Occurrence) {
    const project = this.host.project()
    if (!project) return
    const count = this.index.occurrences(entry.kind, entry.name).length
    const data = await form(`Rename ${entry.kind === 'cite' ? 'citation key' : entry.kind}`,
      field('New name', 'name', entry.name, 'text', 'required maxlength="200"') +
      `<p>Update ${count} ${count === 1 ? 'occurrence' : 'occurrences'} across project files.</p>`, 'Rename')
    if (!data || this.host.project() !== project) return
    const name = String(data.get('name') || '')
    const sources = await this.host.sources()
    this.update(sources)
    const edits = this.index.rename(entry.kind, entry.name, name, sources)
    if (!edits.length) return
    await this.host.apply(edits, 'Before rename ' + entry.name)
    toast(`Renamed ${entry.name} in ${edits.length} ${edits.length === 1 ? 'file' : 'files'}`)
  }

  private async renderFragment(project: Project, body: string, names: string[], width: number, height: number) {
    const result = await api.fragment(project.id, this.preamble(project), body, names)
    const bytes = await api.fragmentPdf(project.id, result.token)
    return { result, canvas: await fragmentCanvas(bytes, width, height) }
  }

  scratchpad() {
    const project = this.host.project()
    if (!project) return
    const key = 'underleaf.scratch.' + project.id
    const view = dialog('LaTeX scratchpad', `<label class="field">LaTeX fragment
      <textarea class="fragment-source" name="scratch" rows="8"></textarea></label>
      <div class="fragment-result" aria-live="polite"></div><div class="modal-actions">
      <button type="button" class="secondary" data-fragment-refresh>Recompile</button></div>`, true)
    const source = $<HTMLTextAreaElement>('textarea', view)
    source.value = localStorage.getItem(key) || '\\[\n  \\int_0^1 x^2\\,dx = \\frac{1}{3}\n\\]'
    const preview = $('.fragment-result', view)
    let request = 0, timer = 0
    const compile = async () => {
      const id = ++request
      const text = source.value
      localStorage.setItem(key, text)
      if (!text.trim()) { preview.textContent = ''; return }
      preview.textContent = 'Typesetting…'
      try {
        const result = await this.renderFragment(project, text, [], 600, 300)
        if (id === request) preview.replaceChildren(result.canvas)
      } catch (error) { if (id === request) preview.textContent = errorText(error) }
    }
    source.oninput = () => { clearTimeout(timer); timer = window.setTimeout(compile, 450) }
    $('[data-fragment-refresh]', view).onclick = () => { clearTimeout(timer); void compile() }
    void compile()
  }

  tikz() {
    const project = this.host.project(), editor = this.host.editor
    if (!project || !editor.current) return
    const path = editor.active, original = editor.current.state.doc.toString()
    const file = this.file(path, original)
    const offset = editor.current.state.selection.main.head
    let environment = file.environments.find(env => env.name === 'tikzpicture' && env.from <= offset && env.to >= offset)
    environment ??= file.environments.find(env => env.name === 'tikzpicture')
    if (!environment) { toast('Place the cursor in a tikzpicture first.'); return }
    const span = { from: environment.from, to: environment.to }
    const initial = original.slice(span.from, span.to)
    const view = dialog('TikZ preview', `<div class="fragment-result tikz-frame" aria-live="polite"></div>
      <label class="field">TikZ source<textarea class="fragment-source" name="diagram" rows="8"></textarea></label>
      <div class="modal-actions"><button type="button" class="secondary" data-fragment-refresh>Recompile</button>
       <button type="button" class="primary" data-fragment-apply>Apply source</button></div>`, true)
    const source = $<HTMLTextAreaElement>('textarea', view), preview = $('.fragment-result', view)
    source.value = initial
    let request = 0, timer = 0
    const compile = async () => {
      const id = ++request
      const body = source.value
      const nodes = tikzNodes(body)
      const names = [...new Set(nodes.map(item => item.name))]
      preview.textContent = 'Typesetting TikZ…'
      try {
        const { result, canvas } = await this.renderFragment(project, body, names, 605, 325)
        if (id !== request) return
        const frame = document.createElement('div')
        frame.className = 'tikz-surface'
        frame.append(canvas)
        preview.replaceChildren(frame)
        const { lower, upper, units } = result
        const free = !/\b(?:scale|xscale|yscale|rotate|shift|xshift|yshift|cm|x|y)\s*=/i.test(body)
        if (!lower || !upper || !units || Math.abs(upper[0] - lower[0]) < .01 || Math.abs(upper[1] - lower[1]) < .01) return
        for (const point of result.points) {
          const node = nodes.find(item => item.name === point.name)
          if (!node) continue
          const marker = document.createElement('button')
          marker.type = 'button'
          marker.className = 'tikz-marker'
          marker.textContent = node.name
          marker.title = free ? 'Click for source or drag to move' : 'Click to select source'
          marker.style.left = `${(point.x - lower[0]) * 100 / (upper[0] - lower[0])}%`
          marker.style.top = `${(upper[1] - point.y) * 100 / (upper[1] - lower[1])}%`
          let start: { x: number; y: number } | undefined
          marker.onpointerdown = event => {
            marker.setPointerCapture(event.pointerId)
            start = { x: event.clientX, y: event.clientY }
          }
          marker.onpointermove = event => {
            if (!start || !free) return
            marker.style.transform = `translate(-50%, -50%) translate(${event.clientX - start.x}px, ${event.clientY - start.y}px)`
          }
          const jump = () => { source.focus(); source.setSelectionRange(node.from, node.to) }
          marker.onkeydown = event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); jump() } }
          marker.onpointercancel = () => { start = undefined; marker.style.transform = '' }
          marker.onpointerup = event => {
            if (!start) return
            const dx = event.clientX - start.x, dy = event.clientY - start.y
            start = undefined
            if (!free || Math.hypot(dx, dy) < 3 || source.value !== body || !units[0] || !units[1]) { jump(); return }
            const rect = frame.getBoundingClientRect()
            const x = node.x + dx / rect.width * (upper[0] - lower[0]) / units[0]
            const y = node.y - dy / rect.height * (upper[1] - lower[1]) / units[1]
            const number = (value: number) => Number(value.toFixed(3))
            const next = `(${number(x)}, ${number(y)})`
            source.setRangeText(next, node.coordinate.from, node.coordinate.to, 'select')
            void compile()
          }
          frame.append(marker)
        }
      } catch (error) { if (id === request) preview.textContent = errorText(error) }
    }
    source.oninput = () => {
      request++
      clearTimeout(timer)
      timer = window.setTimeout(compile, 450)
    }
    $('[data-fragment-refresh]', view).onclick = () => { clearTimeout(timer); void compile() }
    $('[data-fragment-apply]', view).onclick = () => {
      if (editor.active !== path || editor.current?.state.doc.toString() !== original) { toast('The diagram source changed. Reopen the preview before applying.', true); return }
      view.close()
      this.host.focusSource()
      editor.edit(span, source.value)
    }
    void compile()
  }

  private async ensurePackage(name: string) {
    const project = this.host.project()
    if (!project?.settings.main) return
    const sources = await this.host.sources()
    const file = sources.find(item => item.path === project.settings.main)
    if (!file) return
    const parsed = new ManuscriptFile(file.path, file.text)
    if (parsed.commands.some(cmd => cmd.name === 'usepackage' && cmd.args[0]?.text.split(',').some(item => item.trim() === name))) return
    const start = parsed.environments.find(env => env.name === 'document')?.from
    if (start === undefined) { toast(`Add \\usepackage{${name}} to the preamble.`); return }
    const newline = file.text.includes('\r\n') ? '\r\n' : '\n'
    const at = file.text.lastIndexOf('\n', start - 1) + 1
    const tex = file.text.slice(0, at) + `\\usepackage{${name}}` + newline + file.text.slice(at)
    await this.host.apply([{ ...file, text: tex }], `Before adding ${name}`)
  }

  paste(path: string, data: DataTransfer, range: Span) {
    const contents = pasteContents(data)
    if (!contents) return false
    const previous = this.host.editor.current?.state.doc.toString() ?? ''
    if (contents.image) {
      const project = this.host.project(), image = contents.image
      if (!project) return false
      void (async () => {
        const name = await api.saveFigure(project.id, await clipboardPng(image))
        if (this.host.project() !== project) return
        await this.host.refresh()
        const current = this.host.editor.current
        if (this.host.editor.active !== path || current?.state.doc.toString() !== previous) {
          toast(`Saved ${name}. The editor moved before the figure could be inserted.`)
          return
        }
        this.host.editor.edit(range, [
          '\\begin{figure}[htbp]', '  \\centering',
          `  \\includegraphics[width=0.85\\linewidth]{${name}}`,
          '  \\caption{Caption}', `  \\label{fig:${basename(name).replace(/\.png$/, '')}}`,
          '\\end{figure}', '',
        ].join('\n'))
        await this.ensurePackage('graphicx')
      })().catch(errorToast)
      return true
    }
    if (!contents.text) return false
    this.host.editor.edit(range, contents.text)
    if (contents.booktabs) void this.ensurePackage('booktabs').catch(errorToast)
    return true
  }

  async smartPaste() {
    const project = this.host.project(), editor = this.host.editor
    if (!project || !editor.current || !/\.tex$/i.test(editor.active)) return
    try {
      if (navigator.clipboard?.read) {
        const items = await navigator.clipboard.read()
        for (const item of items) {
          const image = item.types.find(type => type.startsWith('image/'))
          if (image) {
            const blob = await item.getType(image)
            const data = new DataTransfer()
            data.items.add(new File([blob], 'clipboard.png', { type: blob.type }))
            const selection = editor.current.state.selection.main
            if (this.paste(editor.active, data, selection)) return
          }
          if (item.types.includes('text/html')) {
            const blob = await item.getType('text/html')
            const formatted = richToLatex(await blob.text())
            if (formatted) {
              editor.insert(formatted.text)
              if (formatted.booktabs) await this.ensurePackage('booktabs')
              return
            }
          }
        }
      }
    } catch { /* The paste dialog also works without clipboard read permission. */ }
    const data = await form('Smart paste', select('Format', 'format', [
      ['auto', 'Detect format'], ['csv', 'CSV'], ['tsv', 'Excel / TSV'], ['html', 'Word HTML or MathML'],
    ]) + '<label class="field">Clipboard content<textarea class="fragment-source" name="source" rows="8" required></textarea></label>',
    'Insert LaTeX', { wide: true })
    if (!data) return
    const source = String(data.get('source')), format = data.get('format')
    const grid = format === 'csv' || format === 'tsv' ? asGrid(source, format === 'csv' ? ',' : '\t') :
      format === 'auto' && !/^\s*</.test(source) && /[\t,]/.test(source) ? asGrid(source) : undefined
    const rich = !grid && /^\s*</.test(source) ? richToLatex(source) : undefined
    editor.insert(grid ? tableLatex(grid, '\n', true) : rich?.text || latexText(source))
    if (grid || rich?.booktabs) await this.ensurePackage('booktabs')
  }

  table() {
    const editor = this.host.editor
    const view = editor.current
    if (!view || !/\.tex$/i.test(editor.active)) return
    const original = view.state.doc.toString(), path = editor.active
    const selection = view.state.selection.main, previous = findTable(original, selection.head)
    const grid: TableGrid = previous || {
      rows: [['Column 1', 'Column 2', 'Column 3'], ['', '', ''], ['', '', '']],
      alignment: 'lll', header: true,
    }
    const panel = dialog(previous ? 'Edit table' : 'Insert table', `
      <div class="grid-controls">
       <button type="button" class="secondary" data-grid="row">Add row</button>
       <button type="button" class="secondary" data-grid="column">Add column</button>
       <button type="button" class="secondary" data-grid="remove-row">Remove last row</button>
       <button type="button" class="secondary" data-grid="remove-column">Remove last column</button>
       <label class="field-row"><input type="checkbox" name="header" ${grid.header ? 'checked' : ''}> Header</label>
      </div>
      <div class="table-grid"></div><div class="modal-actions">
      <button type="button" class="secondary" data-grid="import">Import CSV / TSV</button>
      <button type="button" class="primary" data-grid="apply">${previous ? 'Update table' : 'Insert table'}</button>
      </div>`, true)
    const cells = $('.table-grid', panel)
    const draw = () => {
      cells.innerHTML = `<table><thead><tr><th></th>${[...grid.alignment].map((alignment, i) => `<th>
        <select data-grid-align="${i}" aria-label="Alignment for column ${i + 1}">
          ${(['l', 'c', 'r'] as const).map(choice => `<option value="${choice}" ${choice === alignment ? 'selected' : ''}>
            ${({ l: 'Left', c: 'Center', r: 'Right' })[choice]}</option>`).join('')}
        </select></th>`).join('')}</tr></thead>
        <tbody>${grid.rows.map((row, i) => `<tr><th>${i + 1}</th>${row.map((cell, j) =>
          `<td><input data-row="${i}" data-column="${j}" value="${esc(cell)}" aria-label="Row ${i + 1}, column ${j + 1}"></td>`).join('')}</tr>`).join('')}</tbody></table>`
    }
    draw()
    cells.addEventListener('input', event => {
      const input = event.target as HTMLInputElement
      const { row, column } = input.dataset
      if (row !== undefined && column !== undefined) grid.rows[Number(row)][Number(column)] = input.value
    })
    cells.addEventListener('change', event => {
      const input = event.target as HTMLSelectElement
      const column = input.dataset.gridAlign
      if (column === undefined) return
      const index = Number(column)
      grid.alignment = grid.alignment.slice(0, index) + input.value + grid.alignment.slice(index + 1)
    })
    const merge = (rows: string[][], top = 0, left = 0) => {
      const width = Math.min(30, Math.max(grid.alignment.length, left + rows[0].length))
      const height = Math.min(200, Math.max(grid.rows.length, top + rows.length))
      while (grid.rows.length < height) grid.rows.push([])
      while (grid.alignment.length < width) grid.alignment += 'l'
      for (let i = 0; i < height; i++) while (grid.rows[i].length < width) grid.rows[i].push('')
      for (let i = 0; i < rows.length && i + top < height; i++) {
        for (let j = 0; j < rows[i].length && j + left < width; j++) grid.rows[i + top][j + left] = latexText(rows[i][j].replace(/\r?\n/g, ' '))
      }
      draw()
      cells.querySelector<HTMLInputElement>(`[data-row="${top}"][data-column="${left}"]`)?.focus()
    }
    cells.addEventListener('paste', event => {
      const input = event.target as HTMLInputElement
      const { row, column } = input.dataset
      const content = event.clipboardData?.getData('text/plain') || ''
      if (row === undefined || column === undefined || !content.includes('\t')) return
      const rows = readDelimited(content, '\t')
      if (rows) { event.preventDefault(); merge(rows, Number(row), Number(column)) }
    })
    cells.addEventListener('keydown', event => {
      const input = event.target as HTMLInputElement
      if (input.dataset.row === undefined || !(['Enter', 'ArrowDown', 'ArrowUp'].includes(event.key))) return
      const row = Number(input.dataset.row) + (event.key === 'ArrowUp' || event.shiftKey ? -1 : 1)
      const next = cells.querySelector<HTMLInputElement>(`[data-row="${row}"][data-column="${input.dataset.column}"]`)
      if (next) { next.focus(); event.preventDefault() }
    })
    $('.modal-body', panel).addEventListener('click', event => {
      const task = (event.target as HTMLElement).closest<HTMLElement>('[data-grid]')?.dataset.grid
      switch (task) {
        case 'row': if (grid.rows.length >= 200) return; grid.rows.push(Array(grid.alignment.length).fill('')); break
        case 'column': if (grid.alignment.length >= 30) return; grid.alignment += 'l'; grid.rows.forEach(row => row.push('')); break
        case 'remove-row': if (grid.rows.length <= 1) return; grid.rows.pop(); break
        case 'remove-column': if (grid.alignment.length <= 1) return; grid.alignment = grid.alignment.slice(0, -1); grid.rows.forEach(row => row.pop()); break
        case 'import': {
          const controls = panel.querySelector<HTMLElement>('.grid-controls')!
          const existing = controls.querySelector<HTMLTextAreaElement>('textarea')
          if (existing) { existing.focus(); return }
          const paste = document.createElement('textarea')
          paste.placeholder = 'Paste CSV or Excel cells, then press Ctrl+Enter'
          paste.setAttribute('aria-label', paste.placeholder)
          paste.onkeydown = event => {
            if (!(event.ctrlKey || event.metaKey) || event.key !== 'Enter') return
            const rows = readDelimited(paste.value)
            if (rows) { merge(rows); paste.remove() } else toast('Use CSV or tab-separated rows.', true)
          }
          controls.append(paste)
          paste.focus()
          return
        }
        case 'apply':
          if (editor.active !== path || editor.current?.state.doc.toString() !== original) { toast('The table source changed. Reopen the grid.', true); return }
          grid.header = $<HTMLInputElement>('input[name="header"]', panel).checked
          panel.close()
          editor.edit(previous ?? selection, tableLatex(grid, '\n', !previous))
          void this.ensurePackage('booktabs').catch(errorToast)
          return
        default: return
      }
      draw()
    })
  }

  async figure(path: string, configure = false) {
    const project = this.host.project()
    if (!project) return
    let recipe = project.settings.figureRecipes[path]
    if (configure || !recipe) {
      const scripts = project.files.filter(file => file.kind !== 'dir' && /\.(?:py|sh|m?js|r)$/i.test(file.path))
      if (!scripts.length) { toast('Add a Python, shell, JavaScript, or R figure script to the project.'); return }
      const result = await form('Figure script', select('Project script', 'script', scripts.map(file => [file.path, file.path]), recipe?.script) +
        `<label class="field">Arguments (one per line)<textarea name="args" rows="4">${esc(recipe?.args.join('\n') || '')}</textarea></label>` +
        '<p>The script runs from the project folder when you choose Regenerate.</p>', configure ? 'Save script' : 'Save and run')
      if (!result) return
      recipe = { script: String(result.get('script')), args: String(result.get('args') || '').split('\n').map(item => item.trim()).filter(Boolean) }
      await this.host.settings({ figureRecipes: { ...project.settings.figureRecipes, [path]: recipe } })
      if (configure) { toast('Figure script saved'); return }
    }
    const outcome = await api.regenerateFigure(project.id, path)
    if (!outcome.ok) {
      dialog('Figure script output', `<pre class="log-content">${esc(outcome.output)}</pre>`, true)
      return
    }
    await this.host.refresh()
    this.host.rebuild()
    toast(`Regenerated ${basename(path)}`)
  }

  async copySource() {
    const project = this.host.project(), token = this.host.preview()
    const selection = this.host.pdf.selection()
    if (!project || !token || !selection) { toast('Select some text in the PDF first.'); return }
    const [start, end] = await Promise.all(selection.map(point => api.backward(project.id, token, point.page, point.x, point.y)))
    if (start.path !== end.path) throw Error('Select text from one source file at a time.')
    const file = await api.read(project.id, start.path)
    const rows = file.text.split(/\r?\n/)
    const from = Math.min(start.line, end.line), to = Math.max(start.line, end.line)
    let text = rows.slice(from - 1, to).join('\n')
    if (start.line === end.line && start.column > 1 && end.column > start.column) text = text.slice(start.column - 1, end.column)
    if (!text) throw Error('SyncTeX did not return source text for this selection.')
    await writeClipboard(text)
    toast(`Copied linked LaTeX from ${basename(start.path)}:${from}`)
  }

  overlay(kind: 'boxes' | 'floats') {
    this.overlays[kind] = !this.overlays[kind]
    void this.decoratePdf()
  }

  overlayEnabled(kind: 'boxes' | 'floats') { return this.overlays[kind] }

  clearBuild() {
    this.currentBuild = undefined
    this.fullPages = 0
    this.fitBySection.clear()
  }

  build(result: Build) {
    this.currentBuild = result
    if (result.ok && result.preview && !result.include) {
      this.fullPages = this.host.pdf.total
      this.fitBySection.clear()
    }
    this.render()
    void this.decoratePdf()
  }

  private async decoratePdf() {
    const generation = ++this.pdfRequest
    const project = this.host.project(), token = this.host.preview(), build = this.currentBuild
    this.host.pdf.setMarkers([])
    if (!project || !token || !build || token !== build.preview) return
    const markerJobs: (() => Promise<PdfMarker | undefined>)[] = []
    const locate = (site: { path: string; line: number; column?: number }) =>
      api.forward(project.id, token, site.path, site.line, site.column ?? 1).catch(() => undefined)
    if (this.overlays.boxes) for (const issue of build.overfull || []) markerJobs.push(async () => {
      const from = await locate({ path: issue.path, line: issue.end })
      return from ? { kind: 'overfull', from: { ...from, width: from.width + issue.excess }, label: `Overfull by ${issue.excess.toFixed(1)} pt · ${basename(issue.path)}:${issue.line}` } : undefined
    })
    const reachable = [...this.index.document(project.settings.main).keys()]
    if (this.overlays.floats) for (const path of reachable) {
      for (const float of this.index.files.get(path)?.floats || []) {
        const first = this.index.ordered(project.settings.main, this.index.occurrences('label', float.label).filter(site => !site.declaration))[0]
        if (!first) continue
        markerJobs.push(async () => {
          const [from, to] = await Promise.all([locate(float.content), locate(first)])
          return from && to ? { kind: 'float', from, to, label: `${float.label} · first reference on page ${to.page}` } : undefined
        })
      }
    }
    const markers: PdfMarker[] = []
    for (let cursor = 0; cursor < markerJobs.length && cursor < 160; cursor += 6) {
      const batch = await Promise.all(markerJobs.slice(cursor, cursor + 6).map(job => job()))
      if (generation !== this.pdfRequest) return
      markers.push(...batch.filter((item): item is PdfMarker => !!item))
    }
    if (generation !== this.pdfRequest) return
    this.host.pdf.setMarkers(markers)
    if (build.include || !build.ok) return
    const sections = this.index.ordered(project.settings.main, reachable.flatMap(path => this.index.files.get(path)?.sections ?? []))
    const points: { site: Site; where?: PdfLocation; end?: PdfLocation }[] = []
    for (let cursor = 0; cursor < sections.length && cursor < 108; cursor += 6) {
      const batch = await Promise.all(sections.slice(cursor, cursor + 6).map(async site => {
        const file = this.index.files.get(site.path)!
        const boundary = file.commands.find(cmd => cmd.from > site.from && cmd.from < site.to && /^(?:bibliography|printbibliography)$/.test(cmd.name))
        const body = file.prose.slice(site.from, boundary?.from ?? site.to).trimEnd()
        const last = site.from + Math.max(0, body.length - 1)
        const [where, end] = await Promise.all([locate(site), locate(file.site({ from: last, to: last + 1 }))])
        return { site, where, end }
      }))
      if (generation !== this.pdfRequest) return
      points.push(...batch)
    }
    for (const [index, item] of points.entries()) {
      if (!item.where) continue
      const next = points.slice(index + 1).find(item => item.where)?.where
      const fraction = (point: PdfLocation) => point.page - 1 + Math.max(0, Math.min(1, point.y / this.host.pdf.pageHeight(point.page)))
      const following = next ? fraction(next) : this.host.pdf.total
      const end = item.end ? fraction(item.end) + Math.max(item.end.height, 12) / this.host.pdf.pageHeight(item.end.page) : following
      this.fitBySection.set(`${item.site.path}:${item.site.line}`, Math.max(0, Math.min(end, following) - fraction(item.where)))
    }
    if (generation === this.pdfRequest) this.render()
  }
}
