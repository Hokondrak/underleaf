import { escapeHtml } from './api'
import { icon } from './icons'

export function button(action: string, label: string, image: string, extra = '') {
  return `<button type="button" class="icon-button ${extra}" data-action="${action}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">${icon(image)}</button>`
}
export const shortcut = (key: string) => `<kbd>${key}</kbd>`
export function $<T extends HTMLElement = HTMLElement>(query: string, context: ParentNode = document): T {
  const node = context.querySelector<T>(query)
  if (!node) throw Error(`Missing view element ${query}`)
  return node
}
export const actionButton = (action: string) => $<HTMLButtonElement>(`[data-action="${action}"]`)
export const brand = `<svg width="28" height="28" viewBox="0 0 32 32" fill="none" aria-hidden="true">
  <rect x="1" y="1" width="30" height="30" rx="8" fill="currentColor"/>
  <path d="M9.5 9.5h8l5 5v8a1 1 0 0 1-1 1h-12a1 1 0 0 1-1-1v-12a1 1 0 0 1 1-1Z" stroke="white" stroke-width="1.45" stroke-linejoin="round"/>
  <path d="M17 9.5v5h5.5M12 17.5h7M12 20.5h4" stroke="white" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`

export const workspace = `
<header class="appbar">
  <div class="brand">${brand}<span>Underleaf</span></div>
  <div class="divider"></div>
  <button type="button" class="project-menu" data-action="project" title="Project menu">
    ${icon('folder-open', 16)} <strong id="project-name">Opening workspace…</strong> ${icon('chevrons-up-down', 13)}
  </button>
  <div class="appbar-spacer"></div>
  <button type="button" class="quick-open" data-action="quick" title="Quick open files and symbols (Ctrl+P)">${icon('search', 15)}<span>Quick open</span>${shortcut('Ctrl P')}</button>
  ${button('layout', 'Change workspace layout', 'layout-panel-left')}
  ${button('settings', 'Settings', 'settings')}
</header>
<main id="workspace">
  <nav class="rail" aria-label="Workspace panels">
    <div class="rail-group">
      ${button('files', 'Project files', 'files', 'rail-button selected')}
      ${button('project-search', 'Search project (Ctrl+Shift+F)', 'search', 'rail-button')}
      ${button('history', 'Project history', 'history', 'rail-button')}
      ${button('manuscript', 'Manuscript overview and checks', 'list-tree', 'rail-button')}
    </div>
    <div class="rail-group rail-bottom">
      ${button('keys', 'Keyboard shortcuts', 'circle-help', 'rail-button')}
      ${button('theme', 'Toggle light or dark theme', 'moon', 'rail-button')}
    </div>
  </nav>
  <aside class="sidebar" id="sidebar" aria-label="Project sidebar">
    <section id="files-panel" class="sidebar-panel">
      <div class="sidebar-header">
        <h2>Files</h2>
        <div class="small-actions">
          ${button('new-file', 'New file', 'file-plus-2')}
          ${button('new-folder', 'New folder', 'folder-plus')}
          ${button('import-files', 'Import files', 'upload')}
        </div>
      </div>
      <div id="tree" class="file-tree" role="tree" aria-label="Project files"></div>
      <div id="outline-panel">
        <button type="button" data-action="toggle-outline" class="outline-header"> ${icon('chevron-down', 13)} <span>Outline</span></button>
        <div id="outline" aria-label="Document outline"></div>
      </div>
    </section>
    <section id="search-panel" class="sidebar-panel" hidden>
      <div class="sidebar-header"><h2>Search project</h2>${button('toggle-replace', 'Show project replacement', 'arrow-down-up')}</div>
      <div class="search-fields">
        <input id="project-query" type="search" placeholder="Search in all files" aria-label="Search in all files">
        <div id="replace-fields" hidden>
          <input id="project-replacement" placeholder="Replace with" aria-label="Project replacement">
          <button type="button" class="secondary" data-action="replace-project">Replace all</button>
        </div>
        <div class="search-filters">
          <button type="button" class="filter-toggle" data-action="case" title="Match case" aria-label="Match case" aria-pressed="false">Aa</button>
          <button type="button" class="filter-toggle" data-action="word" title="Whole word" aria-label="Whole word" aria-pressed="false"><u>ab</u></button>
          <button type="button" class="filter-toggle mono" data-action="regex" title="Regular expression" aria-label="Regular expression" aria-pressed="false">.*</button>
        </div>
      </div>
      <div id="search-summary" class="side-summary"></div>
      <div id="search-results" class="scrollable"></div>
    </section>
    <section id="history-panel" class="sidebar-panel" hidden>
      <div class="sidebar-header"><h2>History</h2>${button('checkpoint', 'Create named checkpoint', 'plus')}</div>
      <div id="history-items" class="scrollable"></div>
    </section>
    <section id="manuscript-panel" class="sidebar-panel" hidden>
      <div class="sidebar-header"><h2>Manuscript</h2>${button('budgets', 'Manuscript targets', 'settings')}</div>
      <div class="manuscript-tabs" role="group" aria-label="Manuscript panels"></div>
      <div id="manuscript-content" class="scrollable"></div>
    </section>
    <div class="side-resize" id="side-resize" role="separator" aria-label="Resize sidebar" aria-orientation="vertical"></div>
  </aside>
  <section class="editor-pane" aria-label="Document editor">
    <div class="tabs-bar"><div id="tabs" role="tablist" aria-label="Open files"></div>${button('go-line', 'Go to line (Ctrl+Shift+L)', 'ellipsis', 'tab-menu')}</div>
    <div class="editor-toolbar" id="editor-toolbar">
      <div class="editor-modes" role="group" aria-label="Editor mode">
        <button type="button" class="active" data-action="source" aria-pressed="true">${icon('code-xml', 15)} Source</button>
        <button type="button" data-action="visual" aria-pressed="false">${icon('file-text', 14)} Visual</button>
      </div>
      <div class="toolbar-sep"></div>
      <div class="format-tools">
        ${button('undo', 'Undo (Ctrl+Z)', 'undo-2')}
        ${button('redo', 'Redo (Ctrl+Y)', 'redo-2')}
        <div class="toolbar-sep"></div>
        ${button('bold', 'Bold (Ctrl+B)', 'bold')}
        ${button('italic', 'Italic (Ctrl+I)', 'italic')}
        ${button('section', 'Insert section', 'align-left')}
        ${button('list', 'Insert list', 'list')}
        ${button('symbols', 'Math and symbols', 'sigma')}
        ${button('table', 'Insert table', 'table-2', 'hide-narrow')}
        ${button('insert-image', 'Insert image', 'image', 'hide-narrow')}
      </div>
      <div class="toolbar-spacer"></div>
      ${button('writing-tools', 'Writing tools', 'ellipsis')}
      ${button('find', 'Find and replace in this file (Ctrl+F)', 'search')}
      ${button('sync-forward', 'Jump to PDF from source (Ctrl+Alt+J)', 'arrow-right')}
    </div>
    <div id="editor-stage">
      <div id="source-editor"></div>
      <div id="visual-editor" hidden></div>
      <div id="asset-view" hidden></div>
      <div class="editor-empty" id="editor-empty" hidden>${icon('file-text', 27)}<p>Open a file to start editing</p><button class="secondary" type="button" data-action="new-file">New file</button></div>
      <div class="editor-empty" id="editor-loading"><p>Opening workspace…</p></div>
    </div>
    <section id="build-dock" hidden aria-label="Build output">
      <div class="dock-bar">
        <div class="dock-tabs">
          <button type="button" data-action="issues" class="active">Problems <span id="problem-count"></span></button>
          <button type="button" data-action="raw-log">Log</button>
          <button type="button" data-action="outputs">Output files</button>
        </div>
        ${button('close-dock', 'Close build output', 'x')}
      </div>
      <div id="dock-content"></div>
    </section>
  </section>
  <div class="split-resize" id="split-resize" role="separator" aria-label="Resize source and PDF" aria-orientation="vertical"></div>
  <section class="preview-pane" aria-label="PDF preview">
    <div class="preview-toolbar">
      <button type="button" class="preview-title" data-action="pdf-outline" title="PDF bookmarks">${icon('file-text', 16)} <strong>PDF Preview</strong></button>
      <div class="toolbar-spacer"></div>
      <div class="compile-group">
        <button type="button" id="compile" data-action="compile" title="Compile document (Ctrl+Enter)">${icon('play', 15)}<span>Compile</span></button>
        <button type="button" data-action="build-menu" title="Compile options" aria-label="Compile options">${icon('chevron-down', 14)}</button>
      </div>
      ${button('build-log', 'Build logs and output', 'terminal')}
      ${button('export-pdf', 'Export PDF', 'download')}
      ${button('focus-pdf', 'Toggle PDF-only view', 'maximize', 'focus-button')}
    </div>
    <div class="pdf-nav">
      <div id="pdf-name" class="pdf-filename">main.pdf</div>
      <div class="pdf-paging">
        ${button('prev-page', 'Previous page', 'chevron-left')}
        <label id="page-entry"><input id="pdf-page" inputmode="numeric" value="–" aria-label="PDF page number"><span>/</span><span id="page-total">–</span></label>
        ${button('next-page', 'Next page', 'chevron-right')}
      </div>
      <div class="toolbar-sep"></div>
      <div class="pdf-zoom">
        ${button('zoom-out', 'Zoom out', 'minus')}
        <button type="button" id="zoom-value" data-action="zoom-menu" aria-label="PDF zoom">Fit width ${icon('chevron-down', 12)}</button>
        ${button('zoom-in', 'Zoom in', 'plus')}
      </div>
      <div class="pdf-tools">
        ${button('find-pdf', 'Find in PDF (Ctrl+Shift+G)', 'search')}
        ${button('sync-backward', 'Jump to source from PDF', 'arrow-left')}
        ${button('pdf-tools', 'PDF tools', 'ellipsis')}
      </div>
    </div>
    <div class="pdf-stage">
      <div id="pdf-scroll" tabindex="0" aria-label="PDF document"><div id="pdf-stack"></div></div>
      <div id="pdf-empty">${icon('file-text', 32)}<strong>PDF preview</strong><p>Compile your project to see the typeset document.</p></div>
      <div id="pdf-search" class="pdf-finder" hidden>
        <input type="search" placeholder="Find in PDF" aria-label="Find in PDF">
        <span id="pdf-search-count"></span>
        ${button('prev-hit', 'Previous match', 'chevron-left')}
        ${button('next-hit', 'Next match', 'chevron-right')}
        ${button('close-pdf-find', 'Close PDF search', 'x')}
      </div>
    </div>
    <div id="pdf-footer"><span id="pdf-renderer">SyncTeX</span><button type="button" class="page-budget-compact" data-action="manuscript-budget" hidden></button><span id="pdf-scale"></span></div>
  </section>
</main>
<footer class="statusbar">
  <div class="status-left"><span class="local-status" title="Files are stored on this computer"><span></span>Local</span>
    <button type="button" class="status-button" id="build-status" data-action="build-log"><span>Ready</span></button></div>
  <div class="status-right">
    <button type="button" class="status-button" data-action="go-line" id="cursor-status">Ln 1, Col 1</button>
    <span id="word-count">0 words</span><span id="language-status">LaTeX</span>
    <button type="button" class="save-state" id="save-state" data-action="save-state" disabled></button>
  </div>
</footer>
<div id="popover" role="menu" hidden></div>
<div id="toasts" aria-live="polite"></div>
<dialog id="modal"></dialog>
`

export interface MenuRow { label: string; icon?: string; key?: string; action: () => void; danger?: boolean; current?: boolean; separator?: boolean }
export class Popover {
  private view = $('#popover')
  private lastAnchor?: HTMLElement
  constructor() {
    document.addEventListener('pointerdown', event => {
      const node = event.target as HTMLElement
      if (!this.view.contains(node) && !this.lastAnchor?.contains(node)) this.close()
    })
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !this.view.hidden) { this.close(); event.preventDefault() }
      if (!this.view.hidden && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
        const options = [...this.view.querySelectorAll('button')]
        if (!options.length) return
        const index = options.indexOf(document.activeElement as HTMLButtonElement)
        options[(index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length].focus()
        event.preventDefault()
      }
    })
  }
  close() {
    this.view.hidden = true
    this.lastAnchor = undefined
  }
  open(anchor: HTMLElement, rows: MenuRow[], point?: { x: number; y: number }) {
    if (!point && this.lastAnchor === anchor && !this.view.hidden) { this.close(); return }
    this.lastAnchor = anchor
    this.view.innerHTML = rows.map((row, i) => `${row.separator ? '<hr>' : ''}
      <button type="button" role="menuitem" class="${row.danger ? 'danger-text' : ''}" data-menu-row="${i}">
        ${icon(row.icon || (row.current ? 'check' : 'file'), 15)}<span>${escapeHtml(row.label)}</span>${row.key ? shortcut(row.key) : ''}
      </button>`).join('')
    this.view.hidden = false
    const box = anchor.getBoundingClientRect()
    this.view.style.left = `${Math.max(6, Math.min(point?.x ?? box.left, innerWidth - this.view.offsetWidth - 8))}px`
    const top = point?.y ?? box.bottom + 5
    this.view.style.top = `${Math.max(6, top + this.view.offsetHeight > innerHeight - 8 ? (point?.y ?? box.top) - this.view.offsetHeight - 5 : top)}px`
    this.view.onclick = event => {
      const row = (event.target as HTMLElement).closest<HTMLElement>('[data-menu-row]')
      if (!row) return
      this.close()
      rows[Number(row.dataset.menuRow)].action()
    }
    this.view.querySelector('button')?.focus()
  }
}
