import '@fontsource/inter/latin-400.css'
import '@fontsource/inter/latin-500.css'
import '@fontsource/inter/latin-600.css'
import '@fontsource/inter/latin-700.css'
import '@fontsource/jetbrains-mono/latin-400.css'
import './styles.css'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { diffLines } from 'diff'
import { api, basename, dirname, errorText, escapeHtml as esc, stem,
  type Build, type BuildOptions, type Entry, type IndexedFile, type Project, type Settings, type Snapshot, type Template } from './api'
import { confirm, dialog, field, form, quickOpen, select, toast, toggle } from './dialogs'
import { SourceEditor, type EditorPreferences } from './editor'
import { icon } from './icons'
import { symbols } from './latex'
import { ManuscriptTools, reorderSections } from './manuscript-tools'
import { PdfViewer } from './pdf'
import { VisualEditor } from './visual'
import { changes, gather, type Criteria, type Match } from './search'
import { $, actionButton, button, Popover, shortcut, workspace, type MenuRow } from './ui'

type Mode = 'source' | 'visual'
type Layout = 'split' | 'source' | 'pdf'
type Panel = 'files' | 'project-search' | 'history' | 'manuscript'
type Dock = 'issues' | 'raw-log' | 'outputs'
interface Preferences extends EditorPreferences { dark: boolean; font: number; sidebar: number; split: number; outline: boolean }
interface Buffer { text: string; saved: string; revision: string }

const prefs: Preferences = {
  wrap: true, spelling: false, syntax: true, completion: true, lineNumbers: true,
  dark: false, font: 13, sidebar: 230, split: .52, outline: true,
  ...loadPreferences(),
}

function loadPreferences(): Partial<Preferences> {
  try { return JSON.parse(localStorage.getItem('underleaf.preferences') || '{}') }
  catch { return {} }
}

const node = <T extends HTMLElement = HTMLElement>(id: string) => $<T>('#' + id)
const input = (id: string) => node<HTMLInputElement>(id)
const engineNames: Record<string, string> = { pdflatex: 'pdfLaTeX', xelatex: 'XeLaTeX', lualatex: 'LuaLaTeX' }
const shell = node('app')
shell.innerHTML = workspace

class Underleaf {
  private project?: Project
  private active = ''
  private tabs: string[] = []
  private buffers = new Map<string, Buffer>()
  private collapsed = new Set<string>()
  private selectedFolder = ''
  private panel: Panel = 'files'
  private mode: Mode = 'source'
  private layout: Layout = 'split'
  private preview?: string
  private build?: Build
  private building?: Promise<void>
  private switching = false
  private dirtyBuild = false
  private buildError = ''
  private dock: Dock = 'issues'
  private buildStatus = 'Ready'
  private saving?: Promise<void>
  private applyingEdits = false
  private pendingSave = 0
  private pendingCompile = 0
  private pendingHistory = 0
  private pendingStatus = 0
  private pendingSearch = 0
  private openRequest = 0
  private searchRequest = 0
  private refreshBusy = false
  private indexing = false
  private watchTimer = 0
  private lintTimer = 0
  private pendingFigureBuild = false
  private draggedSection?: { path: string; index: number }
  private currentAsset?: string
  private conflicts = new Set<string>()
  private snapshots: Snapshot[] = []
  private matches: Match[] = []
  private criteria: Criteria = { query: '', caseSensitive: false, wholeWord: false, regex: false }

  private menu = new Popover()
  private editor: SourceEditor = new SourceEditor(node('source-editor'), prefs, {
    changed: (path, text) => this.onChange(path, text),
    selection: () => this.updateStatus(),
    navigate: (path, line) => this.run(() => this.openFile(path, line)),
    paths: () => this.project?.files.filter(file => file.kind !== 'dir').map(file => file.path) || [],
    issues: () => this.build?.diagnostics || [],
    inspect: (path, text, position) => this.manuscript.tooltip(path, text, position),
    paste: (path, data, selection) => this.manuscript.paste(path, data, selection),
  })
  private visual = new VisualEditor(node('visual-editor'), text => this.editor.replace(text), line => {
    this.setMode('source'); this.editor.go(line)
  })
  private pdf = new PdfViewer(node('pdf-scroll'), node('pdf-stack'),
    (page, total, scale) => this.updatePdf(page, total, scale),
    (page, x, y) => this.run(() => this.backward(page, x, y)),
    message => toast(message, true))

  private manuscript: ManuscriptTools = new ManuscriptTools({
    project: () => this.project, preview: () => this.preview, editor: this.editor, pdf: this.pdf,
    open: (path, line, column, length) => this.openFile(path, line, column, length),
    sources: () => this.sources(), apply: (files, label) => this.applyEdits(files, label),
    settings: change => this.changeSettings(change), refresh: () => this.refreshFiles(),
    rebuild: () => { this.dirtyBuild = true; this.scheduleBuild(true) },
    focusSource: () => this.setMode('source'),
  })

  async start() {
    this.applyPreferences()
    this.bind()
    try { await this.activate(await api.startup()) }
    catch (error) {
      node('editor-loading').hidden = true
      node('editor-empty').hidden = false
      node('editor-empty').querySelector('p')!.textContent = 'Open a local project to get started'
      toast(errorText(error), true)
    }
    window.setInterval(() => { if (!document.hidden) this.run(() => this.refreshExternal()) }, 6000)
  }

  private run(task: () => Promise<unknown> | unknown) {
    void Promise.resolve().then(task).catch(error => toast(errorText(error), true))
  }

  private bind() {
    document.addEventListener('click', event => {
      const button = (event.target as Element).closest<HTMLElement>('[data-action]')
      if (button && !button.closest('#modal')) this.run(() => this.action(button.dataset.action!, button))
    })
    document.addEventListener('keydown', event => this.handleKeys(event), true)
    node('tree').addEventListener('contextmenu', event => {
      const row = (event.target as HTMLElement).closest<HTMLElement>('.tree-row')
      if (!row?.dataset.path) return
      event.preventDefault()
      this.fileMenu(row.dataset.path, row, { x: event.clientX, y: event.clientY })
    })
    const outline = node('outline')
    const section = (event: Event) => (event.target as Element).closest<HTMLElement>('[data-section]')
    outline.addEventListener('dragstart', event => {
      const row = section(event)
      if (!row || !event.dataTransfer) return
      this.draggedSection = { path: this.active, index: Number(row.dataset.section) }
      event.dataTransfer.setData('application/x-underleaf-section', row.dataset.section!)
      event.dataTransfer.effectAllowed = 'move'
    })
    outline.addEventListener('dragover', event => {
      if (!this.draggedSection || !section(event)) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    })
    outline.addEventListener('drop', event => {
      const row = section(event), dragged = this.draggedSection
      this.draggedSection = undefined
      if (!row || dragged?.path !== this.active) return
      event.preventDefault()
      this.moveSection(dragged.index, Number(row.dataset.section))
    })
    outline.addEventListener('dragend', () => { this.draggedSection = undefined })
    outline.addEventListener('keydown', event => {
      const row = section(event)
      if (!row || !event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return
      event.preventDefault()
      const index = Number(row.dataset.section)
      this.moveSection(index, index + (event.key === 'ArrowUp' ? -1 : 1))
    })
    node('pdf-scroll').addEventListener('contextmenu', event => {
      if (!this.pdf.selection()) return
      event.preventDefault()
      this.menu.open(node('pdf-scroll'), [{ label: 'Copy LaTeX source', icon: 'clipboard',
        action: () => this.run(() => this.manuscript.copySource()) }], { x: event.clientX, y: event.clientY })
    })
    this.run(() => listen<string>('project-files-changed', event => {
      if (event.payload !== this.project?.id) return
      clearTimeout(this.watchTimer)
      this.watchTimer = window.setTimeout(() => this.run(() => this.refreshExternal()), 170)
    }))
    input('project-query').addEventListener('input', () => this.scheduleSearch())
    input('pdf-page').addEventListener('keydown', event => {
      if (event.key === 'Enter') { this.pdf.go(Number(input('pdf-page').value)); input('pdf-page').blur() }
    })
    input('pdf-page').addEventListener('blur', () => this.updatePdf(this.pdf.page, this.pdf.total, this.pdf.zoomScale))
    const pdfQuery = $<HTMLInputElement>('#pdf-search input')
    let pdfTimer = 0
    pdfQuery.addEventListener('input', () => {
      clearTimeout(pdfTimer)
      pdfTimer = window.setTimeout(() => this.run(async () => {
        await this.pdf.find(pdfQuery.value)
        this.updatePdfSearch()
      }), 180)
    })
    pdfQuery.addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault()
        this.pdf.nextHit(event.shiftKey ? -1 : 1)
        this.updatePdfSearch()
      }
    })
    const resize = (id: string, change: (event: PointerEvent) => void) => {
      const grip = node(id)
      grip.addEventListener('pointerdown', event => {
        if (event.button !== 0) return
        grip.setPointerCapture(event.pointerId)
        grip.classList.add('dragging')
        document.body.style.userSelect = 'none'
      })
      grip.addEventListener('pointermove', event => { if (grip.hasPointerCapture(event.pointerId)) change(event) })
      grip.addEventListener('lostpointercapture', () => {
        grip.classList.remove('dragging')
        document.body.style.userSelect = ''
        this.persistPreferences()
      })
    }
    resize('side-resize', event => {
      prefs.sidebar = Math.round(Math.max(156, Math.min(380, event.clientX - 47)))
      document.documentElement.style.setProperty('--sidebar-width', `${prefs.sidebar}px`)
    })
    resize('split-resize', event => {
      const left = $('.editor-pane').getBoundingClientRect().left
      prefs.split = Math.max(.29, Math.min(.71, (event.clientX - left) / (innerWidth - left)))
      document.documentElement.style.setProperty('--editor-share', `${prefs.split}fr`)
      document.documentElement.style.setProperty('--pdf-share', `${1 - prefs.split}fr`)
    })
    this.run(async () => {
      const desktop = getCurrentWindow()
      await desktop.onCloseRequested(event => {
        event.preventDefault()
        this.run(async () => {
          await this.flush()
          if (this.project) {
            if (this.building) await api.cancel(this.project.id)
            await api.checkpoint(this.project.id).catch(() => undefined)
          }
          await desktop.destroy()
        })
      })
      await desktop.onDragDropEvent(event => {
        if (event.payload.type === 'drop') {
          const paths = event.payload.paths
          this.run(() => this.importFiles(paths))
        }
      })
    })
  }

  private handleKeys(event: KeyboardEvent) {
    if (node<HTMLDialogElement>('modal').open) return
    const mod = event.ctrlKey || event.metaKey
    const key = event.key.toLowerCase()
    let action: string | undefined
    if (mod && key === 'p') action = 'quick'
    if (mod && key === 'o') action = 'open-project'
    if (mod && key === 's') action = 'save'
    if (mod && key === 'enter') action = 'compile'
    if (mod && event.shiftKey && key === 'f') action = 'project-search'
    if (mod && event.shiftKey && key === 'g') action = 'find-pdf'
    if (mod && event.shiftKey && key === 'l') action = 'go-line'
    if (mod && event.altKey && key === 'j') action = 'sync-forward'
    if (mod && event.shiftKey && key === 'h') action = 'history'
    if (mod && event.shiftKey && key === 'c' && this.pdf.selection()) action = 'copy-source'
    if (event.key === 'F2' && node('source-editor').contains(event.target as Node)) action = 'rename-symbol'
    if (mod && key === 'w') action = 'close-current'
    if (mod && key === ',' && !event.shiftKey) action = 'settings'
    if (mod && !event.shiftKey && key === 'f' && !node('source-editor').contains(event.target as Node))
      action = this.layout === 'pdf' || node('pdf-scroll').contains(event.target as Node) ? 'find-pdf' : 'find'
    if (key === 'escape' && !node('pdf-search').hidden) action = 'close-pdf-find'
    if (!action) return
    event.preventDefault()
    event.stopPropagation()
    this.run(() => this.action(action!))
  }

  private async activate(project: Project) {
    clearTimeout(this.pendingSave)
    clearTimeout(this.pendingCompile)
    clearTimeout(this.pendingHistory)
    clearTimeout(this.watchTimer)
    clearTimeout(this.lintTimer)
    this.pendingFigureBuild = false
    this.openRequest++
    this.searchRequest++
    this.visual.close()
    this.editor.reset()
    this.pdf.clear()
    this.project = project
    this.manuscript.reset()
    this.run(() => api.watch(project.id))
    this.active = ''
    this.tabs = []
    this.buffers.clear()
    this.conflicts.clear()
    this.collapsed.clear()
    this.selectedFolder = ''
    this.preview = undefined
    this.build = undefined
    this.buildError = ''
    this.buildStatus = 'Ready'
    this.dirtyBuild = false
    this.revAsset()
    this.setMode('source')
    this.setPanel('files', true)
    node('build-dock').hidden = true
    node('editor-loading').hidden = true
    node('project-name').textContent = project.name
    node('project-name').title = project.path
    node('pdf-name').textContent = project.settings.main ? stem(project.settings.main) + '.pdf' : 'PDF'
    node('build-status').innerHTML = '<span>Ready</span>'
    node('pdf-empty').hidden = false
    this.renderFiles()
    this.renderTabs()
    this.renderDock()
    const first = project.settings.main || project.files.find(file => file.kind === 'text')?.path
    if (first) await this.openFile(first)
    else this.showEmpty()
    await this.refreshIndex()
    this.makeCheckpointSoon(100)
    if (project.settings.main) this.run(() => this.compile(false, true))
  }

  private async changeProject(load: () => Promise<Project>) {
    if (this.switching) return
    this.switching = true
    try {
      await this.flush()
      const current = this.project
      if (current) {
        if (this.building) {
          await api.cancel(current.id)
          await this.building
        }
        await api.checkpoint(current.id).catch(() => undefined)
      }
      const next = await load()
      await this.activate(next)
    } finally { this.switching = false }
  }

  private async openFolder(path?: string) {
    const chosen = path || await api.chooseDirectory('Open LaTeX project folder')
    if (chosen) await this.changeProject(() => api.open(chosen))
  }

  private async newProject() {
    const saved = await api.templates()
    const options: [string, string][] = [
      ['article', 'Article'], ['report', 'Report'], ['slides', 'Beamer presentation'], ['sample', 'The Shape of Type'],
      ...saved.map(item => ['saved:' + item.id, item.name] as [string, string]),
    ]
    const data = await form('New project', select('Template', 'template', options, 'article') +
      '<p>Choose a name and location for the new project folder.</p>', 'Choose location')
    if (!data) return
    const template = String(data.get('template'))
    const savedItem = saved.find(item => 'saved:' + item.id === template)
    await this.newFromTemplate(template, savedItem?.name || 'Untitled project')
  }

  private async newFromTemplate(template: string, suggested: string) {
    const path = await api.chooseDestination('Name the project folder', suggested)
    if (path) await this.changeProject(() => api.create(path, template))
  }

  private async saveTemplate() {
    const project = this.project
    if (!project) return
    const data = await form('Save project as template',
      field('Template name', 'name', project.name, 'text', 'required maxlength="100"') +
      '<p>Save a reusable copy of the current source files, images, and compiler settings.</p>',
      'Save template')
    const name = String(data?.get('name') || '').trim()
    if (!name || this.project !== project) return
    await this.flush()
    await api.saveTemplate(project.id, name)
    toast(`Saved template “${name}”`)
  }

  private async importTemplate() {
    const archive = await api.chooseZip('Import template from ZIP')
    if (!archive) return
    const data = await form('Import ZIP template', field('Template name', 'name', stem(archive), 'text', 'required maxlength="100"'),
      'Import template')
    const name = String(data?.get('name') || '').trim()
    if (!name) return
    await api.importTemplate(archive, name)
    toast(`Imported template “${name}”`)
    await this.templateLibrary()
  }

  private async applyTemplate(template: Template) {
    const project = this.project
    if (!project) return
    const folder = template.name.trim().replace(/[:\/\\]/g, '-').replace(/^\.+/, '') || 'template'
    const data = await form('Add template to project', field('New folder path', 'path', folder, 'text', 'required') +
      '<p>Underleaf copies the template into this new folder so you can pull its files into your project.</p>', 'Add template')
    const path = String(data?.get('path') || '').trim()
    if (!path || this.project !== project) return
    await this.flush()
    await api.applyTemplate(project.id, template.id, path)
    this.selectedFolder = path
    this.collapsed.delete(path)
    await this.refreshFiles()
    const first = project.files.find(file => file.path === path + '/' + (template.settings?.main || 'main.tex')) ??
      project.files.find(file => file.path.startsWith(path + '/') && file.kind === 'text' && /\.tex$/i.test(file.path))
    if (first) await this.openFile(first.path)
    toast(`Added template to ${path}`)
  }

  private async templateLibrary() {
    const templates = await api.templates()
    const view = dialog('Templates', `
      <div class="template-actions">
        <button type="button" class="secondary" data-template-action="import">${icon('upload', 14)} Import ZIP</button>
        ${this.project ? `<button type="button" class="secondary" data-template-action="save">${icon('book-open', 14)} Save current project</button>` : ''}
      </div>
      <div class="template-list">${templates.map((item, index) => `<div class="template-item">
        <div class="template-info">${icon('book-open', 17)}<div><strong>${esc(item.name)}</strong>
          <small>${item.source === 'zip' ? 'Imported ZIP' : 'Saved project'}</small></div></div>
        <div class="template-buttons" data-template-index="${index}">
          <button type="button" class="secondary" data-template-action="new">New project</button>
          ${this.project ? `<button type="button" class="icon-button" data-template-action="apply"
            aria-label="Add to current project" title="Add to current project">${icon('folder-plus', 16)}</button>` : ''}
          <button type="button" class="icon-button" data-template-action="remove"
            aria-label="Remove template" title="Remove template">${icon('trash-2', 16)}</button>
        </div></div>`).join('') || '<p>Import a template ZIP or save the current project to start a library.</p>'}
      </div>`)
    $('.modal-body', view).addEventListener('click', event => {
      const button = (event.target as HTMLElement).closest<HTMLElement>('[data-template-action]')
      if (!button) return
      const item = templates[Number(button.closest<HTMLElement>('[data-template-index]')?.dataset.templateIndex)]
      view.close()
      switch (button.dataset.templateAction) {
        case 'import': return this.run(() => this.importTemplate())
        case 'save': return this.run(() => this.saveTemplate())
        case 'new': return this.run(() => this.newFromTemplate('saved:' + item.id, item.name))
        case 'apply': return this.run(() => this.applyTemplate(item))
        case 'remove': return this.run(async () => {
          if (await confirm('Remove template', `Remove “${item.name}” from the local template library?`, 'Remove', true)) {
            await api.removeTemplate(item.id)
            toast('Template removed')
          }
          await this.templateLibrary()
        })
      }
    })
  }

  private async importProject() {
    const archive = await api.chooseZip()
    if (!archive) return
    const destination = await api.chooseDestination('Name the extracted project folder', stem(archive))
    if (destination) await this.changeProject(() => api.import(archive, destination))
  }

  private async exportProject() {
    if (!this.project) return
    await this.flush()
    const destination = await api.chooseDestination('Export project as ZIP', this.project.name + '.zip', ['zip'])
    if (destination) {
      await api.export(this.project.id, destination)
      toast('Project exported')
    }
  }

  private async openFile(path: string, line?: number, column?: number, length?: number) {
    const project = this.project
    const file = project?.files.find(file => file.path === path)
    if (!project || !file || file.kind === 'dir') return
    if (file.kind === 'link') { toast('This file is a symbolic link.', true); return }
    const request = ++this.openRequest
    const previous = this.active
    const existing = this.buffers.get(path)
    const previousRevision = existing?.revision
    const shouldRead = file.kind === 'text' && (!existing || (line !== undefined && existing.saved === existing.text))
    const disk = shouldRead ? await api.read(project.id, path)
      .catch(error => {
        if (errorText(error).includes('UTF-8')) return undefined
        throw error
      }) : undefined
    if (request !== this.openRequest || this.project !== project) return
    if (disk && !existing) {
      this.buffers.set(path, { text: disk.text, saved: disk.text, revision: disk.revision })
    } else if (disk && existing && existing.revision === previousRevision && existing.text === existing.saved &&
               disk.revision !== existing.revision) {
      this.reloadBuffer(path, existing, disk)
    }
    this.active = path
    this.selectedFolder = dirname(path)
    let folder = dirname(path)
    while (folder) { this.collapsed.delete(folder); folder = dirname(folder) }
    if (!this.tabs.includes(path)) this.tabs.push(path)
    node('editor-empty').hidden = true
    this.revAsset()
    const buffer = this.buffers.get(path)
    node('asset-view').hidden = !!buffer
    if (buffer) {
      if (this.editor.active !== path || !this.editor.current) this.editor.show(path, buffer.text)
      if (line) this.setMode('source')
      else if (this.mode === 'visual' && /\.tex$/i.test(path)) {
        if (previous !== path) this.visual.show(buffer.text)
        node('source-editor').hidden = true
        node('visual-editor').hidden = false
      } else this.setMode('source')
      if (line) this.editor.go(line, column, length)
      else if (this.mode === 'source') this.editor.focus()
    } else {
      this.setMode('source')
      node('source-editor').hidden = true
      this.showAsset(project, file, request)
    }
    if (this.layout === 'pdf') this.setLayout('split')
    this.renderFiles()
    this.renderTabs()
    this.renderOutline()
    this.updateStatus()
    this.updateTools()
    clearTimeout(this.lintTimer)
    this.lintTimer = window.setTimeout(() => this.run(() => this.manuscript.lint()), 700)
  }

  private showEmpty() {
    this.active = ''
    this.revAsset()
    this.setMode('source')
    node('source-editor').hidden = true
    node('asset-view').hidden = true
    node('editor-empty').hidden = false
    this.updateStatus()
    this.updateTools()
    this.renderOutline()
    this.renderTabs()
  }

  private revAsset() {
    if (this.currentAsset) URL.revokeObjectURL(this.currentAsset)
    this.currentAsset = undefined
    node('asset-view').replaceChildren()
  }

  private showAsset(project: Project, file: Entry, request: number) {
    const container = node('asset-view')
    const extension = file.path.split('.').at(-1)?.toLowerCase() || ''
    const type: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', svg: 'image/svg+xml',
      gif: 'image/gif', webp: 'image/webp', avif: 'image/avif' }
    container.innerHTML = `<div class="asset-message">${icon(type[extension] ? 'image' : 'file', 24)}
      <p>${esc(basename(file.path))}</p><small>${type[extension] ? 'Loading image…' : `Asset · ${Intl.NumberFormat().format(file.bytes)} bytes`}</small></div>`
    if (!type[extension]) return
    this.run(async () => {
      const bytes = await api.asset(project.id, file.path)
      if (request !== this.openRequest) return
      this.currentAsset = URL.createObjectURL(new Blob([bytes], { type: type[extension] }))
      const image = new Image()
      image.alt = basename(file.path)
      image.src = this.currentAsset
      container.replaceChildren(image)
      const tools = document.createElement('div')
      tools.className = 'asset-tools'
      tools.innerHTML = `<button type="button" class="secondary" data-action="regenerate-figure" data-path="${esc(file.path)}"
        title="Run the figure script">${icon('refresh-cw', 14)} Regenerate</button>`
      container.append(tools)
    })
  }

  private async closeFile(path: string) {
    await this.flush()
    const index = this.tabs.indexOf(path)
    this.tabs = this.tabs.filter(tab => tab !== path)
    this.buffers.delete(path)
    this.editor.forget(path)
    if (path === this.active) {
      const next = this.tabs[Math.max(0, Math.min(index, this.tabs.length - 1))]
      if (next) await this.openFile(next)
      else this.showEmpty()
    } else this.renderTabs()
  }

  private onChange(path: string, text: string) {
    const buffer = this.buffers.get(path)
    if (!buffer || buffer.text === text) return
    buffer.text = text
    this.manuscript.changed(path, text)
    clearTimeout(this.lintTimer)
    this.lintTimer = window.setTimeout(() => this.run(() => this.manuscript.lint()), 1150)
    this.dirtyBuild = true
    clearTimeout(this.pendingSave)
    this.pendingSave = window.setTimeout(() => this.run(() => this.flush()), 420)
    clearTimeout(this.pendingStatus)
    this.pendingStatus = window.setTimeout(() => { this.renderOutline(); this.updateStatus() }, 100)
    this.renderTabs()
    this.updateSave()
  }

  private flush(): Promise<void> {
    clearTimeout(this.pendingSave)
    if (this.saving) return this.saving.then(() => {
      if ([...this.buffers.values()].some(buffer => buffer.text !== buffer.saved)) return this.flush()
    })
    const project = this.project
    if (!project) return Promise.resolve()
    const promise = (async () => {
      let wrote = false
      let failure: unknown
      for (const [path, buffer] of this.buffers) {
        if (buffer.saved === buffer.text) continue
        const submitted = buffer.text
        try {
          buffer.revision = await api.save(project.id, path, submitted, buffer.revision)
          buffer.saved = submitted
          this.conflicts.delete(path)
          wrote = true
        } catch (error) {
          if (errorText(error).includes('changed on disk') && !this.conflicts.has(path)) {
            this.conflicts.add(path)
            toast(`${basename(path)} changed on disk`, true, { label: 'Resolve', run: () => this.run(() => this.resolveConflict(path)) })
          }
          failure ??= error
        }
      }
      if (wrote) {
        this.scheduleBuild()
        this.makeCheckpointSoon()
        this.run(() => this.refreshIndex())
      }
      this.renderTabs()
      this.updateSave()
      if (failure) throw failure
    })()
    this.saving = promise.finally(() => { this.saving = undefined })
    return this.saving.then(() => {
      if ([...this.buffers.values()].some(buffer => buffer.text !== buffer.saved)) return this.flush()
    })
  }

  private async resolveConflict(path: string) {
    const project = this.project, buffer = this.buffers.get(path)
    if (!project || !buffer) return
    const answer = await form(`Resolve changes to ${basename(path)}`, '<p>This file was edited outside Underleaf.</p>' +
      select('Version to keep', 'choice', [['disk', 'Reload the version on disk'], ['editor', 'Keep the version in the editor']]), 'Apply')
    if (!answer) return
    const disk = await api.read(project.id, path)
    const saved = buffer.text
    buffer.text = disk.text
    buffer.saved = disk.text
    buffer.revision = disk.revision
    this.conflicts.delete(path)
    if (answer.get('choice') === 'disk') {
      if (this.editor.active === path) {
        this.editor.replace(disk.text, false)
        if (this.mode === 'visual' && this.active === path) this.visual.show(disk.text)
      } else this.editor.forget(path)
    } else {
      buffer.text = saved
      await this.flush()
    }
    this.updateSave()
    this.renderTabs()
  }

  private updateSave() {
    const active = this.buffers.get(this.active)
    const status = node('save-state')
    const conflict = this.conflicts.has(this.active)
    status.toggleAttribute('disabled', !conflict)
    if (!active) { status.textContent = ''; return }
    if (conflict) status.innerHTML = `${icon('circle-alert', 12)} Disk conflict`
    else if (active.text !== active.saved) status.innerHTML = `${icon('clock-3', 12)} Saving…`
    else status.innerHTML = `${icon('check', 12)} Saved locally`
  }

  private async refreshIndex() {
    const project = this.project
    if (!project || this.indexing) return
    this.indexing = true
    try {
      const index = await api.index(project.id)
      if (this.project !== project) return
      const sources = index.files.map(file => ({ ...file, text: this.buffers.get(file.path)?.text ?? file.text }))
      this.editor.setIndex(sources)
      this.manuscript.update(sources)
    } finally {
      this.indexing = false
      if (this.project && this.project !== project) this.run(() => this.refreshIndex())
    }
  }

  private async refreshExternal() {
    const project = this.project
    if (!project || this.refreshBusy || this.switching || this.saving) return
    this.refreshBusy = true
    try {
      const files = await api.list(project.id)
      if (this.project !== project) return
      const earlier = new Map(project.files.map(file => [file.path, file]))
      const isGraphic = (file: Entry) => file.kind === 'asset' && /\.(?:pdf|png|jpe?g|svg|eps|webp)$/i.test(file.path)
      const figureChanged = files.some(file => isGraphic(file) &&
        (earlier.get(file.path)?.modified !== file.modified || earlier.get(file.path)?.bytes !== file.bytes)) ||
        project.files.some(file => isGraphic(file) && !files.some(next => next.path === file.path))
      const changed = files.length !== project.files.length ||
        files.some((file, index) => file.path !== project.files[index]?.path || file.kind !== project.files[index]?.kind ||
          file.bytes !== project.files[index]?.bytes || file.modified !== project.files[index]?.modified)
      const structural = files.length !== project.files.length ||
        files.some((file, index) => file.path !== project.files[index]?.path || file.kind !== project.files[index]?.kind)
      if (changed) {
        project.files = files
        if (structural) this.renderFiles()
        this.run(() => this.refreshIndex())
      }
      let external = changed
      for (const [path, buffer] of this.buffers) {
        if (buffer.text !== buffer.saved) continue
        if (!files.some(file => file.path === path && file.kind === 'text')) continue
        const revisionBeforeRead = buffer.revision
        const disk = await api.read(project.id, path).catch(() => undefined)
        if (!disk || disk.revision === buffer.revision || this.project !== project ||
            buffer.revision !== revisionBeforeRead || buffer.text !== buffer.saved) continue
        this.reloadBuffer(path, buffer, disk)
        external = true
      }
      if (external) {
        this.dirtyBuild = true
        this.renderOutline()
        this.updateStatus()
        this.makeCheckpointSoon()
        this.scheduleBuild(figureChanged && !!this.preview)
      }
      if (figureChanged && this.active && files.some(file => file.path === this.active && isGraphic(file))) {
        const asset = files.find(file => file.path === this.active)!
        if (earlier.get(asset.path)?.modified !== asset.modified) {
          this.revAsset()
          this.showAsset(project, asset, this.openRequest)
        }
      }
    } finally { this.refreshBusy = false }
  }

  private reloadBuffer(path: string, buffer: Buffer, disk: { text: string; revision: string }) {
    buffer.revision = disk.revision
    buffer.saved = buffer.text = disk.text
    if (this.editor.active === path) {
      this.editor.replace(disk.text, false)
      if (this.mode === 'visual' && this.active === path) this.visual.show(disk.text)
    } else this.editor.forget(path)
  }

  private async sources() {
    const project = this.project
    if (!project) return []
    await this.flush()
    const result = await api.index(project.id)
    if (this.project !== project) return []
    if (result.truncated) throw Error('The project index is too large for a safe whole-project edit.')
    return result.files
  }

  private async applyEdits(edits: IndexedFile[], label: string) {
    const project = this.project
    if (!project || !edits.length) return
    if (this.applyingEdits) throw Error('A project edit is already being applied.')
    this.applyingEdits = true
    const mode = this.mode
    this.setMode('source')
    this.editor.setLocked(true)
    try {
      await this.flush()
      await api.checkpoint(project.id, label)
      const revisions = await api.saveBatch(project.id, edits)
      for (const edit of edits) {
        const buffer = this.buffers.get(edit.path)
        if (!buffer) continue
        buffer.text = buffer.saved = edit.text
        buffer.revision = revisions[edit.path]
        if (this.editor.active === edit.path) this.editor.replace(edit.text)
        else this.editor.forget(edit.path)
      }
      await this.refreshFiles()
      this.renderOutline()
      this.updateStatus()
    } finally {
      this.editor.setLocked(false)
      if (mode === 'visual') this.setMode('visual')
      this.applyingEdits = false
    }
  }

  private async refreshFiles() {
    if (!this.project) return
    this.project.files = await api.list(this.project.id)
    this.renderFiles()
    this.run(() => this.refreshIndex())
    this.makeCheckpointSoon()
    this.dirtyBuild = true
    this.scheduleBuild()
  }

  private renderFiles() {
    const project = this.project
    if (!project) return
    const children = new Map<string, Entry[]>()
    for (const file of project.files) {
      const folder = dirname(file.path)
      const list = children.get(folder) || []
      list.push(file)
      children.set(folder, list)
    }
    const render = (folder: string, depth: number): string =>
      (children.get(folder) || []).sort((a, b) => Number(b.kind === 'dir') - Number(a.kind === 'dir') ||
        basename(a.path).localeCompare(basename(b.path), undefined, { numeric: true })).map(file => {
        const directory = file.kind === 'dir', opened = !this.collapsed.has(file.path), root = project.settings.main === file.path
        return `<div class="tree-row ${this.active === file.path ? 'active' : ''}" role="treeitem"
          ${directory ? `aria-expanded="${opened}"` : `aria-selected="${this.active === file.path}"`} aria-level="${depth + 1}"
          style="--indent:${depth}" data-path="${esc(file.path)}">
          <button type="button" class="tree-open" data-action="${directory ? 'folder' : 'file'}" title="${esc(file.path)}">
            <span class="tree-chevron">${directory ? icon(opened ? 'chevron-down' : 'chevron-right', 11) : ''}</span>
            ${this.fileIcon(file.path, directory ? opened ? 'folder-open' : 'folder' : '')}
            <span class="tree-label">${esc(basename(file.path))}</span>${root ? '<span class="root-dot" title="Main document"></span>' : ''}
          </button>
          ${button('file-menu', 'File options', 'ellipsis', 'tree-more')}
        </div>${directory && opened ? render(file.path, depth + 1) : ''}`
      }).join('')
    node('tree').innerHTML = render('', 0) || '<p class="empty-sidebar">No files in this project.</p>'
  }

  private fileIcon(path: string, folder?: string) {
    const isTex = /\.(tex|sty|cls|tikz)$/i.test(path), isBib = /\.bib$/i.test(path)
    const glyph = folder || (isTex ? 'file-code-2' : isBib ? 'book-open' : /\.(png|jpe?g|svg|webp)$/i.test(path) ? 'image' : 'file-text')
    return `<span class="file-glyph ${isTex ? 'tex' : isBib ? 'bib' : ''}">${icon(glyph, 15)}</span>`
  }

  private renderTabs() {
    node('tabs').innerHTML = this.tabs.map(path => {
      const buffer = this.buffers.get(path)
      const isDirty = buffer && buffer.text !== buffer.saved
      return `<div class="tab ${path === this.active ? 'active' : ''}" data-path="${esc(path)}">
        <button type="button" role="tab" aria-selected="${path === this.active}" data-action="tab" title="${esc(path)}">
          ${this.fileIcon(path)}<span>${esc(basename(path))}</span>
        </button>
        ${isDirty ? `<button type="button" class="icon-button tab-close" data-action="close-tab"
          aria-label="Close ${esc(basename(path))}" title="Unsaved changes"><span class="dirty-dot"></span></button>` :
          button('close-tab', `Close ${basename(path)}`, 'x', 'tab-close')}
        </div>`
    }).join('')
    node('tabs').querySelector('.tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }

  private renderOutline() {
    const list = node('outline')
    list.hidden = !prefs.outline
    const header = actionButton('toggle-outline')
    header.setAttribute('aria-expanded', String(prefs.outline))
    header.innerHTML = `${icon(prefs.outline ? 'chevron-down' : 'chevron-right', 13)} <span>Outline</span>`
    if (!prefs.outline) return
    const file = this.buffers.get(this.active)
    const document = this.editor.active === this.active ? this.editor.current?.state.doc.toString() : undefined
    const headings = file ? this.manuscript.file(this.active, document ?? file.text).sections : []
    const base = Math.min(...headings.map(heading => heading.level))
    list.innerHTML = headings.map(({ title, line, level, words }, index) =>
      `<button type="button" class="outline-item" data-action="outline-jump" data-line="${line}" data-section="${index}" draggable="true"
       style="--indent:${level - base}" title="${esc(title)} · line ${line} · ${words} words. Drag to move.">${icon('align-left', 13)} <span>${esc(title)}</span></button>`).join('') ||
      '<p class="empty-sidebar">No headings in this file.</p>'
    this.markOutline()
  }

  private moveSection(from: number, to: number) {
    const source = this.editor.current?.state.doc.toString()
    if (this.applyingEdits || !source || !this.active || this.editor.active !== this.active) return
    const file = this.manuscript.file(this.active, source)
    const reordered = reorderSections(source, file, from, to)
    if (reordered === undefined) { if (from !== to) toast('Move sections within the same parent heading.'); return }
    this.setMode('source')
    this.editor.replace(reordered)
    this.renderOutline()
  }

  private markOutline() {
    const offset = this.editor.position().line
    const headings = [...node('outline').querySelectorAll<HTMLButtonElement>('[data-line]')]
    const current = headings.reverse().find(item => Number(item.dataset.line) <= offset)
    for (const heading of headings) heading.classList.toggle('current', heading === current)
  }

  private updateStatus() {
    const location = this.editor.position()
    const active = this.buffers.has(this.active)
    node('cursor-status').textContent = active ? `Ln ${location.line}, Col ${location.column}` : 'Ln –, Col –'
    node('word-count').textContent = active ? `${new Intl.NumberFormat().format(this.editor.wordCount())} words` : ''
    node('language-status').textContent = /\.bib$/i.test(this.active) ? 'BibTeX'
      : /\.(tex|sty|cls|tikz|ltx)$/i.test(this.active) ? 'LaTeX' : this.active ? active ? 'Plain text' : 'Asset' : ''
    this.markOutline()
    this.updateSave()
  }

  private updateTools() {
    const text = this.buffers.has(this.active)
    actionButton('visual').disabled = !(text && /\.tex$/i.test(this.active))
    for (const action of ['source', 'undo', 'redo', 'bold', 'italic', 'find', 'go-line']) actionButton(action).disabled = !text
    for (const action of ['section', 'list', 'table', 'insert-image']) actionButton(action).disabled = !text || this.mode === 'visual'
    actionButton('sync-forward').disabled = !text || !this.preview
    actionButton('symbols').disabled = !text
  }

  private setMode(mode: Mode) {
    const buffer = this.buffers.get(this.active)
    if (mode === 'visual' && (!buffer || !/\.tex$/i.test(this.active))) return
    if (mode === 'visual' && this.mode !== 'visual') this.visual.show(buffer!.text)
    else if (mode === 'source') this.visual.close()
    this.mode = mode
    node('source-editor').hidden = !buffer || mode !== 'source'
    node('visual-editor').hidden = !buffer || mode !== 'visual'
    for (const name of ['source', 'visual'] as const) {
      const button = actionButton(name)
      button.classList.toggle('active', name === mode)
      button.setAttribute('aria-pressed', String(name === mode))
    }
    this.updateTools()
  }

  private setLayout(layout: Layout) {
    this.layout = layout
    node('workspace').dataset.layout = layout
    actionButton('focus-pdf').innerHTML = icon(layout === 'pdf' ? 'minimize' : 'maximize')
    if (layout !== 'pdf' && this.mode === 'source') this.editor.current?.requestMeasure()
  }

  private setPanel(panel: Panel, reveal = false) {
    const workspace = node('workspace')
    const hide = !reveal && panel === this.panel && !workspace.classList.contains('sidebar-hidden')
    workspace.classList.toggle('sidebar-hidden', hide)
    this.panel = panel
    for (const name of ['files', 'project-search', 'history', 'manuscript'] as const) {
      const id = name === 'project-search' ? 'search-panel' : `${name}-panel`
      node(id).hidden = name !== panel
      actionButton(name).classList.toggle('selected', !hide && name === panel)
      actionButton(name).setAttribute('aria-pressed', String(!hide && name === panel))
    }
    if (hide) return
    if (panel === 'project-search') { input('project-query').focus(); input('project-query').select(); this.scheduleSearch() }
    if (panel === 'history') this.run(() => this.showHistory())
    if (panel === 'manuscript') this.manuscript.render()
  }

  private applyPreferences() {
    document.documentElement.dataset.theme = prefs.dark ? 'dark' : 'light'
    document.documentElement.style.setProperty('--editor-size', `${prefs.font}px`)
    document.documentElement.style.setProperty('--sidebar-width', `${prefs.sidebar}px`)
    document.documentElement.style.setProperty('--editor-share', `${prefs.split}fr`)
    document.documentElement.style.setProperty('--pdf-share', `${1 - prefs.split}fr`)
    actionButton('theme').innerHTML = icon(prefs.dark ? 'sun' : 'moon')
    this.editor.configure(prefs)
  }

  private persistPreferences() { localStorage.setItem('underleaf.preferences', JSON.stringify(prefs)) }

  private async createEntry(directory: boolean, folder = this.selectedFolder) {
    const project = this.project
    if (!project) return this.newProject()
    const data = await form(directory ? 'New folder' : 'New file',
      field('Project-relative path', 'path', folder ? folder + '/' : directory ? '' : 'untitled.tex', 'text', 'required'),
      'Create', { mount: view => {
        const input = $<HTMLInputElement>('input', view)
        setTimeout(() => input.setSelectionRange(folder ? folder.length + 1 : 0, input.value.length), 0)
      } })
    if (!data) return
    const path = String(data.get('path')).trim()
    await api.add(project.id, path, directory)
    if (folder) this.collapsed.delete(folder)
    await this.refreshFiles()
    if (!directory) await this.openFile(path)
    else { this.selectedFolder = path; this.renderFiles() }
  }

  private async importFiles(paths?: string[], folder = this.selectedFolder) {
    const project = this.project
    if (!project) return
    if (paths?.length === 1 && /\.zip$/i.test(paths[0])) {
      const archive = paths[0]
      if (!await confirm('Import ZIP project', `Extract ${basename(archive)} into a new project folder?`, 'Choose location')) return
      const destination = await api.chooseDestination('Name the extracted project folder', stem(archive))
      if (destination) await this.changeProject(() => api.import(archive, destination))
      return
    }
    const picked = paths || await api.chooseFiles('Import assets or source files')
    if (!picked?.length) return
    const imported = await api.importFiles(project.id, picked, folder)
    this.collapsed.delete(folder)
    await this.refreshFiles()
    toast(`Imported ${imported.length} ${imported.length === 1 ? 'file' : 'files'}`)
  }

  private async renameFile(path: string) {
    const project = this.project
    if (!project) return
    const response = await form('Rename or move', field('Project-relative path', 'path', path, 'text', 'required'), 'Move')
    const next = String(response?.get('path') || '').trim()
    if (!next || next === path) return
    await this.flush()
    await api.move(project.id, path, next)
    const remap = (name: string) => name === path || name.startsWith(path + '/') ? next + name.slice(path.length) : name
    this.editor.rename(path, next)
    this.active = remap(this.active)
    this.selectedFolder = remap(this.selectedFolder)
    this.tabs = this.tabs.map(remap)
    this.buffers = new Map([...this.buffers].map(([key, value]) => [remap(key), value]))
    this.collapsed = new Set([...this.collapsed].map(remap))
    project.settings.main = remap(project.settings.main)
    this.renderTabs()
    await this.refreshFiles()
    node('pdf-name').textContent = project.settings.main ? stem(project.settings.main) + '.pdf' : 'PDF'
    toast(`Moved to ${next}`)
  }

  private async trashFile(path: string) {
    const project = this.project
    if (!project || !await confirm('Move to project trash', `Move “${path}” to the project’s local trash folder?`, 'Move to trash', true)) return
    await this.flush()
    await api.checkpoint(project.id)
    const ticket = await api.trash(project.id, path)
    const remove = (name: string) => name === path || name.startsWith(path + '/')
    for (const tab of this.tabs.filter(remove)) {
      this.editor.forget(tab)
      this.buffers.delete(tab)
    }
    this.tabs = this.tabs.filter(tab => !remove(tab))
    const previousMain = project.settings.main
    if (remove(previousMain)) {
      project.settings.main = ''
      project.settings = await api.settings(project.id, project.settings)
      node('pdf-name').textContent = project.settings.main ? stem(project.settings.main) + '.pdf' : 'PDF'
    }
    if (remove(this.selectedFolder)) this.selectedFolder = ''
    await this.refreshFiles()
    if (remove(this.active)) {
      if (this.tabs.length) await this.openFile(this.tabs.at(-1)!)
      else this.showEmpty()
    }
    toast(`Moved ${basename(path)} to trash`, false, { label: 'Undo', run: () => this.run(async () => {
      if (this.project !== project) return
      await api.restore(project.id, path, ticket)
      if (!project.settings.main && previousMain) {
        project.settings.main = previousMain
        await api.settings(project.id, project.settings)
      }
      await this.refreshFiles()
      toast('Restored')
    }) })
  }

  private fileMenu(path: string, anchor: HTMLElement, point?: { x: number; y: number }) {
    const file = this.project?.files.find(file => file.path === path)
    if (!file) return
    const rows: MenuRow[] = []
    const row = (label: string, icon: string, task: () => Promise<unknown> | unknown, extra: Partial<MenuRow> = {}) =>
      rows.push({ label, icon, action: () => this.run(task), ...extra })
    if (file.kind === 'dir') {
      row('New file here', 'file-plus-2', () => this.createEntry(false, path))
      row('New folder here', 'folder-plus', () => this.createEntry(true, path))
      row('Import into folder', 'upload', () => this.importFiles(undefined, path))
    } else {
      row('Open', 'file-text', () => this.openFile(path))
      if (/\.tex$/i.test(path)) row('Set as main document', 'play', () => this.changeSettings({ main: path }))
      if (/\.(pdf|png|jpe?g|svg|eps|webp)$/i.test(path)) {
        row('Insert image reference', 'image', () => this.insertImage(path))
        row('Regenerate figure…', 'refresh-cw', () => this.manuscript.figure(path))
        row('Configure figure script…', 'settings', () => this.manuscript.figure(path, true))
      }
    }
    row('Rename or move', 'arrow-right', () => this.renameFile(path), { separator: true })
    row('Move to trash', 'trash-2', () => this.trashFile(path), { danger: true })
    this.menu.open(anchor, rows, point)
  }

  private scheduleBuild(figure = false) {
    this.pendingFigureBuild ||= figure
    clearTimeout(this.pendingCompile)
    if ((!this.project?.settings.autoCompile && !this.pendingFigureBuild) ||
      !this.project?.settings.main || !this.dirtyBuild) return
    this.pendingCompile = window.setTimeout(() => this.run(() => this.compile()), this.pendingFigureBuild ? 350 : 850)
  }

  private trackBuild(project: Project, work: () => Promise<void>) {
    if (this.building) return this.building
    clearTimeout(this.pendingCompile)
    this.pendingFigureBuild = false
    this.buildStatus = 'Compiling…'
    this.buildError = ''
    const task = work().catch(error => {
      this.dirtyBuild = false
      this.buildStatus = 'Build failed'
      this.buildError = errorText(error)
      if (!this.preview) this.pdfPlaceholder('PDF preview unavailable', this.buildError)
      this.openDock('issues')
    }).finally(() => {
      this.building = undefined
      this.showBuildStatus()
      this.updateTools()
      if (this.dirtyBuild && project === this.project && !this.switching) this.scheduleBuild()
    })
    this.building = task
    this.showBuildStatus()
    return task
  }

  private focusInclude(project: Project) {
    const view = this.editor.current
    if (!view) return undefined
    const position = view.state.selection.main.head
    if (this.active === project.settings.main) {
      return this.manuscript.file(this.active, view.state.doc.toString()).commands.find(cmd =>
        cmd.name === 'include' && cmd.from <= position && position <= cmd.to)?.args[0]?.text.trim().replace(/\.tex$/i, '')
    }
    return this.manuscript.index.includeAt(project.settings.main, this.active, position)
  }

  private async compile(clean = false, initial = false, options?: BuildOptions) {
    const project = this.project
    if (!project || (!initial && this.switching)) return
    return this.trackBuild(project, async () => {
      await this.flush()
      this.dirtyBuild = false
      if (!this.preview) this.pdfPlaceholder('Compiling document…', '')
      const scoped = !clean && !options?.profile && project.settings.focusIncludes ? this.focusInclude(project) : undefined
      const result = await api.compile(project.id, clean, { include: scoped, ...options })
      await this.acceptBuild(project, result)
    })
  }

  private async acceptBuild(project: Project, result: Build) {
    if (project !== this.project) return
    this.build = result
    this.buildStatus = result.cancelled ? 'Build stopped' : result.ok ?
      `Compiled in ${result.elapsedMs < 1000 ? `${result.elapsedMs} ms` : `${(result.elapsedMs / 1000).toFixed(1)} s`}` : 'Build failed'
    if (result.include && result.ok) this.buildStatus = 'Focused · ' + result.include
    const status = node('build-status')
    status.title = result.runner === 'latexmk-fallback' ? 'Snapshots unavailable for this build. Compiled with latexmk.' :
      result.runner === 'tenkana' ? 'Compiled through Tenkana' : 'Compiled with latexmk'
    if (result.preview) {
      const bytes = await api.pdf(project.id, result.preview)
      if (project !== this.project) return
      await this.pdf.load(bytes)
      this.preview = result.preview
      node('pdf-empty').hidden = true
      const pdfQuery = $<HTMLInputElement>('#pdf-search input')
      if (!node('pdf-search').hidden && pdfQuery.value) {
        this.run(async () => { await this.pdf.find(pdfQuery.value); this.updatePdfSearch() })
      }
    }
    if (!result.ok && !result.cancelled) this.openDock('issues')
    if (!this.preview) this.pdfPlaceholder(result.cancelled ? 'Build stopped' : 'No PDF was generated', 'Open the build log to see compiler output.')
    this.editor.refreshIssues()
    this.renderDock()
    this.manuscript.build(result)
  }

  private async compileFocused() {
    const project = this.project
    if (!project) return
    await this.refreshIndex()
    const include = this.focusInclude(project)
    if (!include) { toast('Place the cursor on an include or open an included chapter.'); return }
    return this.compile(false, false, { include })
  }

  private parallelProfiles() {
    const project = this.project
    if (!project) return
    return this.trackBuild(project, async () => {
      await this.flush()
      this.dirtyBuild = false
      const names = ['draft', 'final'] as const
      const results = await Promise.allSettled(names.map(profile => api.compile(project.id, false, { profile, snapshots: false })))
      if (this.project !== project) return
      const available = results.flatMap((result, index) => result.status === 'fulfilled' ? [{ profile: names[index], build: result.value }] : [])
      const preferred = available.find(item => item.profile === 'final' && item.build.ok)
        || available.find(item => item.build.ok) || available.at(-1)
      if (preferred) await this.acceptBuild(project, preferred.build)
      else this.buildStatus = 'Build failed'
      const view = dialog('Build profiles', results.map((result, index) => {
        const name = names[index] === 'draft' ? 'Draft' : 'Final'
        const summary = result.status === 'rejected' ? errorText(result.reason) : result.value.cancelled ? 'Stopped' :
          result.value.ok ? `Compiled · ${result.value.elapsedMs} ms` : 'Build failed'
        return `<div class="profile-result"><div><strong>${name}</strong><small>${esc(summary)}</small></div>
          ${result.status === 'fulfilled' && result.value.preview ? `<button type="button" class="secondary" data-profile="${names[index]}">Preview</button>` : ''}</div>`
      }).join(''))
      $('.modal-body', view).addEventListener('click', event => {
        const selected = (event.target as Element).closest<HTMLElement>('[data-profile]')?.dataset.profile
        const result = available.find(item => item.profile === selected)
        if (!result) return
        view.close()
        this.run(async () => {
          await this.acceptBuild(project, result.build)
          this.showBuildStatus()
          this.updateTools()
        })
      })
    })
  }

  private pdfPlaceholder(title: string, detail: string) {
    const nodeEmpty = node('pdf-empty')
    nodeEmpty.querySelector('strong')!.textContent = title
    nodeEmpty.querySelector('p')!.textContent = detail
    nodeEmpty.hidden = false
  }

  private showBuildStatus() {
    const compiling = !!this.building
    const compileButton = node('compile')
    compileButton.innerHTML = `${icon(compiling ? 'square' : 'play', 15)}<span>${compiling ? 'Stop' : 'Compile'}</span>`
    compileButton.title = compiling ? 'Stop compilation' : 'Compile document (Ctrl+Enter)'
    const status = node('build-status')
    status.innerHTML = `${icon(compiling ? 'refresh-cw' : this.buildStatus === 'Build failed' ? 'circle-alert' : this.build?.ok ? 'circle-check' : 'terminal', 13)}
      <span>${esc(this.buildStatus)}</span>`
    status.classList.toggle('danger-text', this.buildStatus === 'Build failed')
    const logs = actionButton('build-log')
    const issues = this.build?.diagnostics.filter(issue => issue.severity !== 'info').length || 0
    logs.innerHTML = icon('terminal') + (issues ? `<span class="log-badge" aria-hidden="true">${issues}</span>` : '')
    logs.classList.toggle('danger-text', this.buildStatus === 'Build failed')
  }

  private openDock(tab = this.dock) {
    if (this.layout === 'pdf') this.setLayout('split')
    node('build-dock').hidden = false
    this.dock = tab
    this.renderDock()
  }

  private renderDock() {
    const box = node('dock-content')
    const issues = this.build?.diagnostics || []
    node('problem-count').textContent = issues.length ? String(issues.length) : ''
    for (const tab of ['issues', 'raw-log', 'outputs'] as const) actionButton(tab).classList.toggle('active', this.dock === tab)
    if (this.dock === 'raw-log') {
      box.innerHTML = `<pre class="log-content">${esc(this.build?.log || this.buildError || 'No build log yet.')}</pre>`
      return
    }
    if (this.dock === 'outputs') {
      box.innerHTML = this.build?.outputs.map(name => `<button type="button" class="issue-row" data-action="export-output"
        data-name="${esc(name)}" title="Save ${esc(name)}">${icon('download', 14)}<strong>${esc(name)}</strong></button>`).join('') ||
        '<p class="side-summary">Compile a project to see its output files.</p>'
      return
    }
    const error = this.buildError ? `<div class="issue-row issue-error">${icon('circle-alert', 15)}<strong>${esc(this.buildError)}</strong></div>` : ''
    box.innerHTML = error + issues.map((issue, index) => {
      const content = `${icon(issue.severity === 'info' ? 'activity' : 'circle-alert', 15)}
        <span><strong>${esc(issue.message)}</strong>${issue.path ? `<small>${esc(issue.path)}${issue.line ? ' · line ' + issue.line : ''}</small>` : ''}</span>`
      const cls = `issue-row issue-${issue.severity}`
      return issue.path ? `<button type="button" class="${cls}" data-action="goto-issue" data-index="${index}">${content}</button>`
        : `<div class="${cls}">${content}</div>`
    }).join('') || `<p class="side-summary">${this.build?.ok ? 'The last build reported no problems.' : 'Build diagnostics appear here.'}</p>`
  }

  private updatePdf(page: number, total: number, scale: number) {
    actionButton('pdf-outline').disabled = !total
    const fit = this.pdf?.zoomMode || 'width'
    input('pdf-page').value = total ? String(page) : '–'
    input('pdf-page').disabled = !total
    node('page-total').textContent = total ? String(total) : '–'
    node('zoom-value').innerHTML = `${fit === 'width' ? 'Fit width' : fit === 'page' ? 'Fit page' : Math.round(scale * 100) + '%'} ${icon('chevron-down', 12)}`
    node('pdf-scale').textContent = total ? `${Math.round(scale * 100)}%` : ''
    const compact = actionButton('manuscript-budget')
    const target = this.project?.settings.pageTarget || 0
    compact.hidden = !target || !total || !!this.build?.include
    compact.textContent = `${total} / ${target} pages`
    compact.classList.toggle('over', total > target)
    compact.title = 'Open manuscript page budget'
    node('pdf-renderer').textContent = total ? 'Double-click the PDF to jump to source' : 'SyncTeX'
    actionButton('prev-page').disabled = page <= 1
    actionButton('next-page').disabled = page >= total
    for (const action of ['zoom-in', 'zoom-out', 'export-pdf', 'find-pdf', 'sync-backward'])
      actionButton(action).disabled = !total
  }

  private updatePdfSearch() {
    const query = $<HTMLInputElement>('#pdf-search input')
    node('pdf-search-count').textContent = query.value ? `${this.pdf.hitNumber} / ${this.pdf.hitCount}` : ''
  }

  private async exportPdf() {
    if (!this.project || !this.preview) return
    const destination = await api.chooseDestination('Export PDF', stem(this.project.settings.main) + '.pdf', ['pdf'])
    if (destination) {
      await api.exportPdf(this.project.id, this.preview, destination)
      toast('PDF exported')
    }
  }

  private async exportOutput(name: string) {
    if (!this.project || !name) return
    const destination = await api.chooseDestination(`Save ${name}`, name)
    if (destination) {
      await api.exportOutput(this.project.id, name, destination, this.build?.cacheKey)
      toast(`Saved ${name}`)
    }
  }

  private async forward() {
    if (!this.project || !this.preview || !this.buffers.has(this.active)) return
    if (this.layout === 'source') this.setLayout('split')
    const { line, column } = this.editor.position()
    const location = await api.forward(this.project.id, this.preview, this.active, line, column)
    this.pdf.showLocation(location)
  }

  private async backward(page: number, x: number, y: number) {
    if (!this.project || !this.preview) return
    const location = await api.backward(this.project.id, this.preview, page, x, y)
    await this.openFile(location.path, location.line, location.column)
  }

  private makeCheckpointSoon(delay = 5000) {
    clearTimeout(this.pendingHistory)
    const project = this.project
    if (!project) return
    this.pendingHistory = window.setTimeout(() => this.run(async () => {
      if (this.project !== project) return
      this.snapshots = await api.checkpoint(project.id)
      if (this.panel === 'history') this.renderHistory()
    }), delay)
  }

  private async showHistory() {
    if (!this.project) return
    this.snapshots = await api.history(this.project.id)
    this.renderHistory()
  }

  private renderHistory() {
    const format = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    node('history-items').innerHTML = this.snapshots.map((snapshot, index) => `<button type="button" class="history-item"
      data-action="snapshot" data-index="${index}">
      ${icon(snapshot.label ? 'check' : 'clock-3', 15)} <span><strong>${esc(snapshot.label || 'Automatic checkpoint')}</strong>
      <small>${format.format(snapshot.timestamp)} · ${Object.keys(snapshot.files).length} files</small></span></button>`).join('') ||
      '<p class="empty-sidebar">Checkpoints will appear here as you edit.</p>'
  }

  private async checkpoint() {
    if (!this.project) return
    const result = await form('Name this checkpoint', field('Name', 'label', '', 'text', 'required maxlength="120"'), 'Save checkpoint')
    const label = String(result?.get('label') || '').trim()
    if (!label) return
    await this.flush()
    this.snapshots = await api.checkpoint(this.project.id, label)
    this.renderHistory()
    toast('Checkpoint saved')
  }

  private async compare(snapshot: Snapshot) {
    const project = this.project
    if (!project) return
    const list = Object.keys(snapshot.files)
    if (!list.length) { toast('There are no text files in this checkpoint.'); return }
    const view = dialog(snapshot.label || 'Automatic checkpoint',
      select('Compare file', 'path', list.map(path => [path, path]), list.includes(this.active) ? this.active : list[0]) +
      '<div class="diff-view" aria-label="File differences"></div><div class="modal-actions"><button type="button" class="primary" data-restore>Restore this file</button></div>',
      true)
    const choice = $<HTMLSelectElement>('select', view)
    const diff = $('.diff-view', view)
    let query = 0
    const load = async () => {
      const generation = ++query, path = choice.value
      const old = await api.version(project.id, snapshot.id, path)
      const current = this.buffers.get(path)?.text ?? await api.read(project.id, path).then(file => file.text).catch(() => '')
      if (generation !== query) return
      if (current === old) { diff.innerHTML = '<p class="side-summary">This file matches the checkpoint.</p>'; return }
      const computed = diffLines(old, current, { maxEditLength: 30000 })
      diff.innerHTML = computed?.map(part => `<pre class="${part.added ? 'added' : part.removed ? 'removed' : ''}">${esc(part.value)}</pre>`).join('') ||
        '<p class="side-summary">This diff is too large to display.</p>'
    }
    choice.onchange = () => this.run(load)
    $('[data-restore]', view).onclick = () => this.run(async () => {
      const path = choice.value
      view.close()
      if (!await confirm('Restore file', `Restore ${path} to this checkpoint?`, 'Restore')) return
      if (this.project !== project) return
      await this.flush()
      await api.checkpoint(project.id)
      const old = await api.version(project.id, snapshot.id, path)
      if (!project.files.some(entry => entry.path === path)) {
        const pieces = path.split('/')
        let parent = ''
        for (const part of pieces.slice(0, -1)) {
          parent += (parent ? '/' : '') + part
          if (!project.files.some(entry => entry.path === parent)) await api.add(project.id, parent, true)
        }
        await api.add(project.id, path, false)
        await this.refreshFiles()
      }
      await this.openFile(path, 1)
      this.editor.replace(old)
      await this.flush()
      toast('File restored')
    })
    await load()
  }

  private scheduleSearch() {
    clearTimeout(this.pendingSearch)
    this.pendingSearch = window.setTimeout(() => this.run(() => this.search()), 180)
  }

  private async search() {
    const project = this.project, generation = ++this.searchRequest
    this.criteria.query = input('project-query').value
    node('search-results').replaceChildren()
    const summary = node('search-summary')
    if (!project || !this.criteria.query) { summary.textContent = ''; return }
    summary.textContent = 'Searching…'
    try {
      const index = await api.index(project.id)
      if (this.project !== project || generation !== this.searchRequest) return
      const files = index.files.map(file => ({ ...file, text: this.buffers.get(file.path)?.text ?? file.text }))
      const found = gather(files, this.criteria)
      this.matches = found.matches
      summary.textContent = `${found.count} ${found.count === 1 ? 'match' : 'matches'}${found.capped ? ' · showing first 1,000' : ''}${index.truncated ? ' · index limit reached' : ''}`
      let previous = ''
      node('search-results').innerHTML = found.matches.map((match, index) => {
        const header = match.path !== previous ? `<div class="result-file">${this.fileIcon(match.path)}${esc(match.path)}</div>` : ''
        previous = match.path
        const start = Math.max(0, match.column - 30)
        const snippet = match.text.slice(start, start + 140)
        const at = match.column - start - 1
        return header + `<button type="button" class="result-row" data-action="search-match" data-index="${index}">
          <span>${match.line}</span><code>${esc(snippet.slice(0, at))}<mark>${esc(snippet.slice(at, at + match.length))}</mark>${esc(snippet.slice(at + match.length))}</code></button>`
      }).join('')
    } catch (error) { if (generation === this.searchRequest) summary.textContent = errorText(error) }
  }

  private async replaceProject() {
    const project = this.project
    if (!project || !input('project-query').value) return
    await this.flush()
    const criteria = { ...this.criteria, query: input('project-query').value }
    const data = await api.index(project.id)
    const replacement = input('project-replacement').value
    const edits: IndexedFile[] = changes(data.files, criteria, replacement)
    if (!edits.length) { toast('No changes to apply'); return }
    if (!await confirm('Replace across project', `Apply replacements in ${edits.length} ${edits.length === 1 ? 'file' : 'files'}?`, 'Replace all')) return
    if (this.project !== project) return
    await api.checkpoint(project.id, 'Before project replace')
    let saved = 0
    try {
      for (const edit of edits) {
        const revision = await api.save(project.id, edit.path, edit.text, edit.revision)
        const buffer = this.buffers.get(edit.path)
        if (buffer) {
          buffer.text = buffer.saved = edit.text
          buffer.revision = revision
          if (this.editor.active === edit.path) {
            this.editor.replace(edit.text)
            if (this.mode === 'visual') this.visual.show(edit.text)
          } else this.editor.forget(edit.path)
        }
        saved++
      }
    } finally {
      if (saved) {
        await this.refreshFiles()
        this.renderOutline()
        this.updateStatus()
        this.scheduleSearch()
        toast(`Updated ${saved} of ${edits.length} ${edits.length === 1 ? 'file' : 'files'}`)
      }
    }
  }

  private async changeSettings(change: Partial<Settings>) {
    const project = this.project
    if (!project) return
    const previous = project.settings
    if (this.building) await this.building
    const settings = await api.settings(project.id, { ...previous, ...change })
    project.settings = settings
    node('pdf-name').textContent = settings.main ? stem(settings.main) + '.pdf' : 'PDF'
    this.renderFiles()
    if (previous.main !== settings.main || previous.engine !== settings.engine) {
      this.preview = undefined
      this.pdf.clear()
      this.build = undefined
      this.manuscript.clearBuild()
      this.buildStatus = 'Ready'
      this.showBuildStatus()
      this.pdfPlaceholder('PDF preview', 'Compile your project to see the typeset document.')
      this.dirtyBuild = true
    }
    if (settings.autoCompile) this.scheduleBuild()
    else clearTimeout(this.pendingCompile)
    this.updatePdf(this.pdf.page, this.pdf.total, this.pdf.zoomScale)
    this.manuscript.render()
    this.run(() => this.manuscript.lint())
  }

  private async settings() {
    const project = this.project
    const config = project?.settings
    const files = project?.files.filter(file => file.kind === 'text' && /\.tex$/i.test(file.path)) || []
    const fields = (config ? '<h3>Compiler</h3>' +
      select('Main document', 'main', [['', 'Auto-detect'], ...files.map(file => [file.path, file.path] as [string, string])], config.main) +
      select('Engine', 'engine', Object.entries(engineNames), config.engine) +
      toggle('Compile after saving changes', 'autoCompile', config.autoCompile) +
      toggle('Stop on the first error', 'haltOnError', config.haltOnError) +
      toggle('Draft compile (skip graphics)', 'draft', config.draft) +
      toggle('Enable TeX shell escape for this project', 'shellEscape', config.shellEscape) +
      toggle('Use Tenkana snapshots when available', 'snapshots', config.snapshots) +
      toggle('Focus compile on the include at the cursor', 'focusIncludes', config.focusIncludes) +
      '<h3>Local authoring tools</h3>' +
      toggle('Run ChkTeX while editing', 'lintChktex', config.lintChktex) +
      toggle('Run local LanguageTool while editing', 'lintLanguage', config.lintLanguage) +
      field('LanguageTool language', 'lang', config.language || 'en-US', 'text', 'maxlength="15"') +
      `<div class="library-field">${field('Bibliography PDF folder', 'library', config.bibliographyDirectory || '')}
       <button type="button" class="secondary" data-browse="library">Browse</button></div>` +
      `<div class="library-field">${field('LanguageTool installation folder', 'ltdir', config.languageToolDirectory || '')}
       <button type="button" class="secondary" data-browse="ltdir">Browse</button></div>` : '') +
      '<h3>Editor</h3>' +
      toggle('Wrap long lines', 'wrap', prefs.wrap) + toggle('Show line numbers', 'lineNumbers', prefs.lineNumbers) +
      toggle('Show completions as you type', 'completion', prefs.completion) + toggle('Check LaTeX structure', 'syntax', prefs.syntax) +
      toggle('Check English spelling', 'spelling', prefs.spelling) + toggle('Dark theme', 'dark', prefs.dark) +
      field('Source font size', 'font', String(prefs.font), 'number', 'min="10" max="25" required')
    const result = await form('Settings', fields, 'Save settings', { mount: view => {
      for (const [name, title] of [['library', 'Choose the local bibliography PDF folder'], ['ltdir', 'Choose the extracted LanguageTool installation']]) {
        view.querySelector(`[data-browse="${name}"]`)?.addEventListener('click', () => this.run(async () => {
          const folder = await api.chooseDirectory(title)
          if (folder) $<HTMLInputElement>(`input[name="${name}"]`, view).value = folder
        }))
      }
    } })
    if (!result) return
    for (const key of ['wrap', 'lineNumbers', 'completion', 'syntax', 'spelling', 'dark'] as const) prefs[key] = result.has(key)
    prefs.font = Number(result.get('font')) || 13
    this.applyPreferences()
    this.persistPreferences()
    if (config && this.project === project) await this.changeSettings({
      main: String(result.get('main')), engine: String(result.get('engine')), autoCompile: result.has('autoCompile'),
      haltOnError: result.has('haltOnError'), shellEscape: result.has('shellEscape'), draft: result.has('draft'),
      snapshots: result.has('snapshots'), focusIncludes: result.has('focusIncludes'),
      lintChktex: result.has('lintChktex'), lintLanguage: result.has('lintLanguage'),
      language: String(result.get('lang') || 'en-US'), bibliographyDirectory: String(result.get('library') || ''),
      languageToolDirectory: String(result.get('ltdir') || ''),
    })
  }

  private async goLine() {
    if (!this.buffers.has(this.active)) return
    const data = await form('Go to line', field('Line number', 'line', String(this.editor.position().line), 'number',
      `required min="1" max="${this.editor.current?.state.doc.lines || 1}"`), 'Go')
    if (!data) return
    this.setMode('source')
    this.editor.go(Number(data.get('line')))
  }

  private shortcuts() {
    dialog('Keyboard shortcuts', [
      ['Quick open', 'Ctrl P'], ['Open folder', 'Ctrl O'], ['Save', 'Ctrl S'], ['Compile', 'Ctrl Enter'],
      ['Find and replace in file', 'Ctrl F'], ['Search project', 'Ctrl Shift F'], ['Find in PDF', 'Ctrl Shift G'],
      ['Go to line', 'Ctrl Shift L'], ['Project history', 'Ctrl Shift H'], ['Close tab', 'Ctrl W'],
      ['Jump to PDF', 'Ctrl Alt J'], ['Jump to source', 'Double-click PDF'],
      ['Follow a citation, label or file', 'Ctrl Click / F12'], ['Show completions', 'Ctrl Space'],
      ['Toggle line comment', 'Ctrl /'], ['Indent or unindent', 'Tab / Shift Tab'], ['Undo or redo', 'Ctrl Z / Ctrl Y'],
      ['Bold or italic', 'Ctrl B / Ctrl I'], ['Settings', 'Ctrl ,'],
    ].map(([label, key]) => `<div class="key-row"><span>${label}</span>${shortcut(key)}</div>`).join(''))
  }

  private symbolPicker() {
    const modal = dialog('Math and symbols', `<div class="modal-actions" style="justify-content:start;margin-top:0">
      <button type="button" class="secondary" data-math="inline">Inline math</button>
      <button type="button" class="secondary" data-math="display">Display math</button></div>
      <div class="symbol-grid">${symbols.map(([glyph, command], index) =>
        `<button type="button" data-symbol="${index}" title="${esc(command)}"><span>${glyph}</span><small>\\${esc(command)}</small></button>`).join('')}</div>`)
    modal.querySelector('.modal-body')!.addEventListener('click', event => {
      const button = (event.target as HTMLElement).closest<HTMLElement>('[data-math], [data-symbol]')
      if (!button) return
      modal.close()
      if (button.dataset.symbol !== undefined) {
        const command = '\\' + symbols[Number(button.dataset.symbol)][1]
        if (this.mode === 'visual') this.visual.equation(command)
        else this.editor.insert(command)
      } else if (this.mode === 'source') {
        if (button.dataset.math === 'display') this.editor.wrap('\\[\n  ', '\n\\]')
        else this.editor.wrap('$', '$')
      } else {
        this.run(async () => {
          const answer = await form('Inline equation', field('LaTeX expression', 'math', 'E = mc^2', 'text', 'required'), 'Insert equation')
          if (answer) this.visual.equation(String(answer.get('math')))
        })
      }
    })
  }


  private insertImage(path?: string) {
    if (!this.project || !this.buffers.has(this.active)) return
    const insert = (image: string) => {
      this.setMode('source')
      this.editor.insert(`\\begin{figure}[htbp]\n  \\centering\n  \\includegraphics[width=0.8\\linewidth]{${image}}\n  \\caption{Caption}\n\\end{figure}\n`)
    }
    if (path) return insert(path)
    const files = this.project.files.filter(file => /\.(pdf|png|jpe?g|svg|eps)$/i.test(file.path))
    if (files.length) quickOpen('Insert image', 'Filter images', files, item => basename(item.path), item => dirname(item.path), item => insert(item.path))
    else this.run(async () => {
      const project = this.project
      if (!project) return
      const picked = await api.chooseFiles('Import image into project')
      if (!picked?.length) return
      const [image] = await api.importFiles(project.id, picked, '')
      await this.refreshFiles()
      if (image) insert(image)
    })
  }

  private action(action: string, anchor?: HTMLElement): Promise<unknown> | unknown {
    if (this.applyingEdits) return
    const data = anchor?.dataset || {}
    const path = anchor?.closest<HTMLElement>('[data-path]')?.dataset.path
    const project = this.project
    const row = (label: string, glyph: string, task: () => unknown, extra: Partial<MenuRow> = {}): MenuRow =>
      ({ label, icon: glyph, action: () => this.run(task), ...extra })
    switch (action) {
      case 'project':
        if (anchor) this.menu.open(anchor, [
          row('New project…', 'file-plus-2', () => this.newProject()),
          row('Open folder…', 'folder-open', () => this.openFolder(), { key: 'Ctrl O' }),
          row('Import ZIP project…', 'upload', () => this.importProject()),
          row('Templates…', 'book-open', () => this.templateLibrary(), { separator: true }),
          ...(project ? [row('Export project as ZIP…', 'file-archive', () => this.exportProject())] : []),
          ...(project?.recent.slice(1).map((recent, index) =>
            row(recent.name, 'clock-3', () => this.openFolder(recent.path), { separator: index === 0 })) || []),
        ])
        return
      case 'open-project': return this.openFolder()
      case 'settings': return this.settings()
      case 'keys': return this.shortcuts()
      case 'theme': prefs.dark = !prefs.dark; this.applyPreferences(); this.persistPreferences(); return
      case 'quick': {
        if (!project) return
        const items = [
          ...project.files.filter(file => file.kind !== 'dir').map(file =>
            ({ name: basename(file.path), detail: dirname(file.path), category: 'File', path: file.path, line: undefined, column: undefined })),
          ...this.manuscript.index.jumps(),
        ]
        return quickOpen('Quick open', 'Find files, labels, sections, cite keys, and macros', items,
          item => item.name, item => item.category + (item.detail ? ' · ' + item.detail : ''),
          item => this.run(() => this.openFile(item.path, item.line, item.column)))
      }
      case 'layout':
        if (anchor) this.menu.open(anchor, ([
          ['split', 'Side by side', 'layout-panel-left'], ['source', 'Editor only', 'panel-left'], ['pdf', 'PDF only', 'panel-right'],
        ] as [Layout, string, string][]).map(([key, label, glyph]) =>
          row(label, key === this.layout ? 'check' : glyph, () => this.setLayout(key))))
        return
      case 'focus-pdf': return this.setLayout(this.layout === 'pdf' ? 'split' : 'pdf')
      case 'files': return this.setPanel('files')
      case 'project-search': return this.setPanel('project-search', !anchor)
      case 'history': return this.setPanel('history', !anchor)
      case 'manuscript': return this.setPanel('manuscript', !anchor)
      case 'manuscript-tab': return this.manuscript.pickTab(data.tab as 'overview' | 'checks' | 'tasks' | 'symbols')
      case 'manuscript-jump': return this.manuscript.jump(Number(data.index))
      case 'manuscript-budget': this.setPanel('manuscript', true); return this.manuscript.pickTab('overview')
      case 'budgets': return this.manuscript.budgets()
      case 'run-prose-checks': return this.manuscript.lint(true)
      case 'toggle-replace': node('replace-fields').hidden = !node('replace-fields').hidden; return
      case 'replace-project': return this.replaceProject()
      case 'case':
      case 'word':
      case 'regex': {
        const name = action === 'case' ? 'caseSensitive' : action === 'word' ? 'wholeWord' : 'regex'
        this.criteria[name] = !this.criteria[name]
        anchor?.setAttribute('aria-pressed', String(this.criteria[name]))
        return this.scheduleSearch()
      }
      case 'search-match': {
        const found = this.matches[Number(data.index)]
        if (found) return this.openFile(found.path, found.line, found.column, found.length)
        return
      }
      case 'checkpoint': return this.checkpoint()
      case 'snapshot': {
        const snapshot = this.snapshots[Number(data.index)]
        if (snapshot) return this.compare(snapshot)
        return
      }
      case 'new-file': return this.createEntry(false)
      case 'new-folder': return this.createEntry(true)
      case 'import-files': return this.importFiles()
      case 'folder':
        if (path) {
          this.selectedFolder = path
          if (this.collapsed.has(path)) this.collapsed.delete(path)
          else this.collapsed.add(path)
          this.renderFiles()
        }
        return
      case 'file':
      case 'tab': if (path) return this.openFile(path); return
      case 'file-menu': if (path && anchor) this.fileMenu(path, anchor); return
      case 'close-tab': if (path) return this.closeFile(path); return
      case 'close-current': if (this.active) return this.closeFile(this.active); return
      case 'toggle-outline': prefs.outline = !prefs.outline; this.persistPreferences(); return this.renderOutline()
      case 'outline-jump': if (this.active) return this.openFile(this.active, Number(data.line)); return
      case 'go-line': return this.goLine()
      case 'source': this.setMode('source'); this.editor.focus(); return
      case 'visual': return this.setMode('visual')
      case 'undo': return this.mode === 'visual' ? this.visual.history(false) : this.editor.undo()
      case 'redo': return this.mode === 'visual' ? this.visual.history(true) : this.editor.redo()
      case 'bold': return this.mode === 'visual' ? this.visual.mark('bold') : this.editor.wrap('\\textbf{', '}')
      case 'italic': return this.mode === 'visual' ? this.visual.mark('italic') : this.editor.wrap('\\textit{', '}')
      case 'section': return this.editor.wrap('\\section{', '}')
      case 'list': return this.editor.wrap('\\begin{itemize}\n  \\item ', '\n\\end{itemize}')
      case 'table': this.setMode('source'); return this.manuscript.table()
      case 'rename-symbol': return this.manuscript.rename()
      case 'regenerate-figure': if (path) return this.manuscript.figure(path); return
      case 'writing-tools':
        if (anchor) this.menu.open(anchor, [
          row('Rename project symbol…', 'text-cursor', () => this.manuscript.rename(), { key: 'F2' }),
          row('Smart paste…', 'clipboard', () => { this.setMode('source'); return this.manuscript.smartPaste() }),
          row('Table grid…', 'table-2', () => { this.setMode('source'); this.manuscript.table() }),
          row('LaTeX scratchpad…', 'terminal', () => this.manuscript.scratchpad(), { separator: true }),
          row('TikZ preview…', 'image', () => this.manuscript.tikz()),
        ])
        return
      case 'symbols': return this.symbolPicker()
      case 'insert-image': return this.insertImage()
      case 'save': return this.flush()
      case 'save-state': if (this.conflicts.has(this.active)) return this.resolveConflict(this.active); return
      case 'find':
        if (this.buffers.has(this.active)) { this.setMode('source'); this.editor.search() }
        return
      case 'compile':
        if (!project) return
        if (this.building) return api.cancel(project.id)
        return this.compile()
      case 'build-menu':
        if (anchor && project) this.menu.open(anchor, [
          row('Build final PDF', 'play', () => this.compile(false, false, { profile: 'final' })),
          row('Build draft PDF', 'image', () => this.compile(false, false, { profile: 'draft' })),
          row('Build draft and final in parallel', 'files', () => this.parallelProfiles()),
          row('Compile include at cursor', 'file-code-2', () => this.compileFocused(), { separator: true }),
          row('Compile with snapshots', 'clock-3', () => this.compile(false, false, { snapshots: true })),
          row('Compile from scratch', 'refresh-cw', () => this.compile(true)),
          row('Auto compile', project.settings.autoCompile ? 'check' : 'play',
            () => this.changeSettings({ autoCompile: !project.settings.autoCompile })),
          row('Draft compile', project.settings.draft ? 'check' : 'image',
            () => this.changeSettings({ draft: !project.settings.draft })),
          row('Stop on first error', project.settings.haltOnError ? 'check' : 'circle-alert',
            () => this.changeSettings({ haltOnError: !project.settings.haltOnError })),
          row(`Compiler · ${engineNames[project.settings.engine]}`, 'settings', () => this.settings(), { separator: true }),
        ])
        return
      case 'build-log':
        if (node('build-dock').hidden || this.layout === 'pdf') this.openDock()
        else node('build-dock').hidden = true
        return
      case 'issues':
      case 'raw-log':
      case 'outputs': return this.openDock(action)
      case 'close-dock': node('build-dock').hidden = true; return
      case 'goto-issue': {
        const issue = this.build?.diagnostics[Number(data.index)]
        if (issue?.path) return this.openFile(issue.path, issue.line || 1)
        return
      }
      case 'pdf-outline': return this.pdf.bookmarks().then(items => {
        if (!items.length) { toast('This PDF has no bookmarks.'); return }
        quickOpen('PDF bookmarks', 'Filter bookmarks', items, item => item.name,
          item => item.level ? 'Subsection' : '', item => this.run(() => this.pdf.visit(item.destination)))
      })
      case 'pdf-tools':
        if (anchor) this.menu.open(anchor, [
          row('Outline overfull boxes', this.manuscript.overlayEnabled('boxes') ? 'check' : 'square', () => this.manuscript.overlay('boxes')),
          row('Float reference arrows', this.manuscript.overlayEnabled('floats') ? 'check' : 'arrow-up-right', () => this.manuscript.overlay('floats')),
          row('Copy LaTeX source of selection', 'clipboard', () => this.manuscript.copySource(), { separator: true }),
          row('Page budget', 'list-tree', () => this.setPanel('manuscript', true)),
        ])
        return
      case 'copy-source': return this.manuscript.copySource()
      case 'export-pdf': return this.exportPdf()
      case 'export-output': return this.exportOutput(data.name || '')
      case 'sync-forward': return this.forward()
      case 'sync-backward': return this.pdf.jumpToSource()
      case 'prev-page': return this.pdf.go(this.pdf.page - 1)
      case 'next-page': return this.pdf.go(this.pdf.page + 1)
      case 'zoom-out': return this.pdf.zoom(1 / 1.15)
      case 'zoom-in': return this.pdf.zoom(1.15)
      case 'zoom-menu':
        if (anchor) this.menu.open(anchor, [
          row('Fit width', this.pdf.zoomMode === 'width' ? 'check' : 'maximize', () => this.pdf.fit('width')),
          row('Fit page', this.pdf.zoomMode === 'page' ? 'check' : 'file-text', () => this.pdf.fit('page')),
          ...[50, 75, 100, 125, 150, 200].map(value =>
            row(value + '%', this.pdf.zoomMode === 'custom' && this.pdf.zoomScale === value / 100 ? 'check' : 'zoom-in',
              () => this.pdf.setZoom(value / 100), { separator: value === 50 })),
        ])
        return
      case 'find-pdf':
        if (!this.pdf.total) return
        if (this.layout === 'source') this.setLayout('split')
        node('pdf-search').hidden = false
        $<HTMLInputElement>('#pdf-search input').focus()
        $<HTMLInputElement>('#pdf-search input').select()
        return
      case 'close-pdf-find':
        node('pdf-search').hidden = true
        $<HTMLInputElement>('#pdf-search input').value = ''
        return this.pdf.find('')
      case 'prev-hit': this.pdf.nextHit(-1); return this.updatePdfSearch()
      case 'next-hit': this.pdf.nextHit(1); return this.updatePdfSearch()
    }
  }
}

void new Underleaf().start()
