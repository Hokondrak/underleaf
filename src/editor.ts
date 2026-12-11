import { Compartment, EditorSelection, EditorState, Prec, Text, Transaction } from '@codemirror/state'
import { EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars,
  hoverTooltip, keymap, lineNumbers, rectangularSelection } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentLess, indentMore, insertTab, redo, toggleComment, undo } from '@codemirror/commands'
import { HighlightStyle, StreamLanguage, bracketMatching, foldGutter, foldKeymap, foldService, indentUnit, syntaxHighlighting } from '@codemirror/language'
import { acceptCompletion, autocompletion, nextSnippetField, prevSnippetField, closeBrackets, closeBracketsKeymap, completionKeymap, snippet, snippetCompletion,
  type CompletionContext } from '@codemirror/autocomplete'
import { highlightSelectionMatches, openSearchPanel, searchKeymap } from '@codemirror/search'
import { forceLinting, lintGutter, lintKeymap, linter, type Diagnostic } from '@codemirror/lint'
import { stex } from '@codemirror/legacy-modes/mode/stex'
import { tags } from '@lezer/highlight'
import { alignBlock, mathContext } from './authoring'
import type { Span } from './manuscript'
import type NSpell from 'nspell'
import type { BuildIssue } from './api'
import { codeOnly, commands, environments, packages, proseText, structure, symbols, syntaxIssues, targetPath,
  type Target } from './latex'

export interface EditorPreferences { wrap: boolean; spelling: boolean; syntax: boolean; completion: boolean; lineNumbers: boolean }
export interface EditorEvents {
  changed: (path: string, text: string) => void
  selection: () => void
  navigate: (path: string, line?: number) => void
  paths: () => string[]
  issues: () => BuildIssue[]
  inspect?: (path: string, text: string, position: number) => { span: Span; dom: HTMLElement } | undefined
  paste?: (path: string, data: DataTransfer, range: Span) => boolean
}

const tex = StreamLanguage.define({ ...stex, languageData: { ...stex.languageData, commentTokens: { line: '%' } } })
const bib = StreamLanguage.define({
  token(stream) {
    if (stream.match(/%.*/)) return 'comment'
    if (stream.match(/@[a-z]+/i)) return 'keyword'
    if (stream.match(/[a-z_][\w-]*(?=\s*=)/i)) return 'propertyName'
    if (stream.match(/\d+/)) return 'number'
    if (stream.match(/"[^"]*"/)) return 'string'
    if (stream.match(/[{}(),#=]/)) return 'punctuation'
    stream.next()
    return null
  },
  languageData: { commentTokens: { line: '%' } },
})
const colors = HighlightStyle.define([
  { tag: [tags.keyword, tags.atom], color: 'var(--code-command)' },
  { tag: [tags.name, tags.tagName, tags.propertyName], color: 'var(--code-command)' },
  { tag: [tags.processingInstruction, tags.meta], color: 'var(--code-command)' },
  { tag: [tags.variableName, tags.attributeName], color: 'var(--code-value)' },
  { tag: [tags.comment, tags.lineComment], color: 'var(--code-comment)', fontStyle: 'italic' },
  { tag: [tags.string, tags.number, tags.special(tags.string)], color: 'var(--code-value)' },
  { tag: [tags.bracket, tags.punctuation, tags.operator], color: 'var(--code-brace)' },
  { tag: [tags.emphasis], fontStyle: 'italic' },
  { tag: [tags.strong], fontWeight: '700' },
  { tag: [tags.invalid], color: 'var(--red)' },
])

const snippets = [
  snippetCompletion('\\begin{${itemize}}\n  \\item ${Item}\n\\end{${itemize}}\n${}', { label: 'itemize', type: 'snippet', detail: 'bulleted list' }),
  snippetCompletion('\\begin{${enumerate}}\n  \\item ${Item}\n\\end{${enumerate}}\n${}', { label: 'enumerate', type: 'snippet', detail: 'numbered list' }),
  snippetCompletion('\\begin{${equation}}\n  ${E = mc^2}\n  \\label{eq:${name}}\n\\end{${equation}}\n${}', { label: 'equation', type: 'snippet', detail: 'numbered equation' }),
  snippetCompletion('\\begin{figure}[htbp]\n  \\centering\n  \\includegraphics[width=0.8\\linewidth]{${file}}\n  \\caption{${Caption}}\n  \\label{fig:${name}}\n\\end{figure}\n${}', { label: 'figure', type: 'snippet', detail: 'image and caption' }),
  snippetCompletion('\\frac{${numerator}}{${denominator}}${}', { label: 'frac', type: 'snippet', detail: 'fraction' }),
  snippetCompletion('\\sqrt{${value}}${}', { label: 'sqrt', type: 'snippet', detail: 'square root' }),
  ...['chapter', 'section', 'subsection', 'textbf', 'textit', 'emph', 'label', 'ref', 'cite', 'includegraphics'].map(command =>
    snippetCompletion(`\\${command}{\${}}`, { label: command, type: 'keyword' })),
]

function isTex(path: string) { return /\.(tex|sty|cls|ltx|tikz|dtx|ins|def)$/i.test(path) }
const preferenceExtensions = (prefs: EditorPreferences) => [
  prefs.wrap ? EditorView.lineWrapping : [],
  prefs.lineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : [],
]
const foldCache = new WeakMap<Text, Map<number, number>>()
const latexFolds = foldService.of((state, from, to) => {
  let ranges = foldCache.get(state.doc)
  if (!ranges) {
    ranges = new Map()
    foldCache.set(state.doc, ranges)
    const source = state.doc.toString()
    const stack: { name: string; offset: number }[] = []
    const clean = codeOnly(source)
    for (const match of clean.matchAll(/\\(begin|end)\s*\{([^{}]+)\}/g)) {
      if (match[1] === 'begin') stack.push({ name: match[2], offset: match.index! })
      else if (stack.at(-1)?.name === match[2]) {
        const opening = stack.pop()!
        const start = state.doc.lineAt(opening.offset), end = state.doc.lineAt(match.index!)
        if (end.number - start.number >= 2 && !clean.slice(end.from, match.index!).trim()) {
          ranges.set(start.from, state.doc.line(end.number - 1).to)
        }
      }
    }
    const headings = structure(source, '').headings
    const limit = clean.lastIndexOf('\\end{document}')
    for (let index = 0; index < headings.length; index++) {
      const current = headings[index]
      const next = headings.slice(index + 1).find(item => item.level <= current.level)
      const stop = next?.line || (limit < 0 ? state.doc.lines + 1 : state.doc.lineAt(limit).number)
      if (stop - current.line > 1) ranges.set(state.doc.line(current.line).from, state.doc.line(stop - 1).to)
    }
  }
  const end = ranges.get(from)
  return end !== undefined && end > to ? { from: to, to: end } : null
})

const words = (text: string) => text.match(/\b[A-Za-z]+(?:['’][A-Za-z]+)?\b/g) || []

function editorText(value: string) { return Text.of(value.split(/\r\n?|\n/)) }

export class SourceEditor {
  private view?: EditorView
  private path = ''
  private states = new Map<string, EditorState>()
  private scroll = new Map<string, number>()
  private configuration = new Compartment()
  private language = new Compartment()
  private editable = new Compartment()
  private locked = false
  private suggestions = new Compartment()
  private indexed = new Map<string, ReturnType<typeof structure>>()
  private dictionary?: NSpell
  private loadingDictionary?: Promise<void>

  constructor(private parent: HTMLElement, private prefs: EditorPreferences, private events: EditorEvents) {}

  get current() { return this.view }
  get active() { return this.path }

  private lint = (view: EditorView): Diagnostic[] => {
    const text = view.state.doc.toString()
    const possible = this.prefs.syntax && isTex(this.path) ? syntaxIssues(text)
      .map<Diagnostic>(item => ({ ...item, severity: 'warning', source: 'LaTeX syntax' })) : []
    for (const issue of this.events.issues()) {
      if (issue.path !== this.path || !issue.line || issue.line > view.state.doc.lines) continue
      const line = view.state.doc.line(issue.line)
      possible.push({ from: line.from, to: line.to, severity: issue.severity, source: 'Compiler', message: issue.message })
    }
    if (!this.prefs.spelling || !this.dictionary || (!isTex(this.path) && !/\.(md|txt)$/i.test(this.path))) return possible
    const dict = this.dictionary
    const body = isTex(this.path) ? proseText(text) : text
    const from = body.indexOf('\\begin{document}')
    const checks: Diagnostic[] = []
    for (const match of body.matchAll(/\b[A-Za-z]{3,}(?:'[A-Za-z]+)?\b/g)) {
      const word = match[0], at = match.index!
      if (at < from || /[A-Z].*[A-Z]/.test(word) || dict.correct(word)) continue
      checks.push({ from: at, to: at + word.length, severity: 'info', source: 'Spelling', message: `Check “${word}”`,
        actions: [
          ...dict.suggest(word).slice(0, 3).map(name => ({
            name, apply: (editor: EditorView, from: number, to: number) => editor.dispatch({ changes: { from, to, insert: name } }),
          })),
          { name: 'Add to dictionary', apply: (editor: EditorView) => {
            dict.add(word)
            const saved = new Set(JSON.parse(localStorage.getItem('underleaf.words') || '[]') as string[])
            saved.add(word)
            localStorage.setItem('underleaf.words', JSON.stringify([...saved]))
            forceLinting(editor)
          } },
        ],
      })
      if (checks.length >= 70) break
    }
    return possible.concat(checks)
  }

  private loadDictionary() {
    if (!this.prefs.spelling || this.loadingDictionary) return
    this.loadingDictionary = Promise.all([import('nspell'), import('../node_modules/dictionary-en/index.aff?raw'), import('../node_modules/dictionary-en/index.dic?raw')])
      .then(([nspell, aff, dic]) => {
        this.dictionary = nspell.default(aff.default, dic.default)
        for (const word of JSON.parse(localStorage.getItem('underleaf.words') || '[]') as string[]) this.dictionary.add(word)
        this.refreshIssues()
      }).catch(() => { this.loadingDictionary = undefined })
  }

  private complete = (context: CompletionContext) => {
    if (!isTex(this.path)) return null
    const line = context.state.doc.lineAt(context.pos)
    const prefix = context.state.sliceDoc(line.from, context.pos)
    if (!codeOnly(prefix).trimEnd() && prefix.includes('%')) return null
    const argument = prefix.match(/\\([A-Za-z]+)\*?(?:\[[^\]]*\])*\s*\{([^{}]*)$/)
    if (argument) {
      const tail = argument[2].split(',').at(-1)!.trimStart()
      const from = context.pos - tail.length
      const name = argument[1].toLowerCase()
      if (name.includes('cite') || name.includes('ref') && name !== 'addbibresource') {
        const list = name.includes('cite') ? this.targets('citations') : this.targets('labels')
        return { from, options: list.map(target => ({
          label: target.name, type: 'variable', detail: target.detail, info: target.path,
        })) }
      }
      if (/^(begin|end)$/.test(name)) {
        const options = environments.map(label => ({ label, type: 'class' }))
        if (name === 'end') {
          const recent = prefix.match(/\\begin\{([^}]+)\}/g)?.at(-1)?.slice(7, -1)
          if (recent) options.unshift({ label: recent, type: 'class' })
        }
        return { from, options }
      }
      if (name === 'usepackage') return { from, options: packages.map(label => ({ label, type: 'namespace' })) }
      if (/^(input|include|includegraphics|bibliography|addbibresource)$/.test(name)) {
        const pattern = name === 'includegraphics' ? /\.(pdf|png|jpe?g|svg|eps)$/i
          : /bib/.test(name) ? /\.bib$/i : /\.tex$/i
        return { from, options: this.events.paths().filter(path => pattern.test(path)).map(path => ({
          label: /^(input|include|bibliography)$/.test(name) ? path.replace(/\.(tex|bib)$/i, '') : path, type: 'text',
        })) }
      }
    }
    const match = context.matchBefore(/\\[a-zA-Z@]*/)
    if (!match && !context.explicit) return null
    const names = new Set([...commands, ...symbols.map(([, name]) => name), ...this.targets('commands')])
    return {
      from: match?.from ?? context.pos,
      options: [
        ...snippets.map(option => ({ ...option, label: '\\' + option.label })),
        ...[...names].filter(name => !snippets.some(option => option.label === name))
          .map(name => ({ label: '\\' + name, type: 'keyword' })),
      ],
    }
  }

  private targets(kind: 'commands'): string[]
  private targets(kind: 'labels' | 'citations'): Target[]
  private targets(kind: 'commands' | 'labels' | 'citations'): (string | Target)[] {
    const seen = new Set<string>()
    const result: (string | Target)[] = []
    for (const data of this.indexed.values()) {
      for (const entry of data[kind]) {
        const name = typeof entry === 'string' ? entry : entry.name
        if (!seen.has(name)) {
          seen.add(name)
          result.push(entry)
        }
      }
    }
    return result
  }

  setIndex(files: { path: string; text: string }[]) {
    this.indexed = new Map(files.map(file => [file.path, structure(file.text, file.path)]))
    for (const [path, state] of this.states) this.indexed.set(path, structure(state.doc.toString(), path))
  }

  private follow(view: EditorView, position: number) {
    const line = view.state.doc.lineAt(position)
    for (const match of line.text.matchAll(/\\([A-Za-z]+)\*?(?:\[[^\]]*\])*\s*\{([^{}]+)\}/g)) {
      const start = line.from + match.index!
      if (position < start || position > start + match[0].length) continue
      const key = match[2].split(',').find(value => {
        const from = start + match[0].indexOf(value)
        return position >= from && position <= from + value.length
      })?.trim() || match[2].split(',')[0].trim()
      const kind = match[1].toLowerCase()
      if (kind.includes('cite') || /ref$/.test(kind)) {
        const target = this.targets(kind.includes('cite') ? 'citations' : 'labels').find(item => item.name === key)
        if (target) { this.events.navigate(target.path, target.line); return true }
      }
      if (/^(input|include|includegraphics|bibliography|addbibresource)$/.test(kind)) {
        const path = targetPath(this.path, key, this.events.paths())
        if (path) { this.events.navigate(path); return true }
      }
    }
    return false
  }

  show(path: string, text?: string) {
    const old = this.view
    if (old && this.path) {
      this.states.set(this.path, old.state)
      this.scroll.set(this.path, old.scrollDOM.scrollTop)
    }
    this.path = path
    const previous = this.states.get(path)
    const state = previous || EditorState.create({
      doc: text || '',
      extensions: [
        EditorState.lineSeparator.of(text?.includes('\r\n') ? '\r\n' : '\n'),
        EditorState.allowMultipleSelections.of(true),
        EditorState.tabSize.of(2),
        indentUnit.of('  '),
        this.configuration.of(preferenceExtensions(this.prefs)),
        this.editable.of([EditorView.editable.of(!this.locked), EditorState.readOnly.of(this.locked)]),
        this.language.of(isTex(path) ? tex : /\.bib$/i.test(path) ? bib : []),
        this.suggestions.of(autocompletion({ override: [this.complete], activateOnTyping: this.prefs.completion })),
        syntaxHighlighting(colors), history(), bracketMatching(), closeBrackets(), highlightActiveLine(),
        highlightSpecialChars(), drawSelection(), rectangularSelection(), highlightSelectionMatches(), lintGutter(),
        linter(this.lint, { delay: 500 }), latexFolds, foldGutter(),
        Prec.high(keymap.of([
          { key: 'Tab', run: view => nextSnippetField(view) || acceptCompletion(view) ||
            (view.state.selection.main.empty ? insertTab(view) : indentMore(view)) },
          { key: 'Shift-Tab', run: view => prevSnippetField(view) || indentLess(view) }, { key: 'Mod-/', run: toggleComment },
          { key: 'Mod-b', run: () => this.wrap('\\textbf{', '}') },
          { key: 'Mod-i', run: () => this.wrap('\\textit{', '}') },
          { key: 'F12', run: view => this.follow(view, view.state.selection.main.head) },
        ])),
        keymap.of([...closeBracketsKeymap, ...completionKeymap, ...searchKeymap, ...historyKeymap, ...lintKeymap, ...foldKeymap, ...defaultKeymap]),
        EditorView.contentAttributes.of({ 'aria-label': 'LaTeX source editor', spellcheck: 'false' }),
        hoverTooltip((view, position) => {
          if (!isTex(this.path) && !/\.bib$/i.test(this.path)) return null
          const tooltip = this.events.inspect?.(this.path, view.state.doc.toString(), position)
          return tooltip ? { pos: tooltip.span.from, end: tooltip.span.to, above: true,
            create: () => ({ dom: tooltip.dom }) } : null
        }, { hoverTime: 360, hideOnChange: true }),
        EditorView.inputHandler.of((view, from, to, insertion) => {
          if (!isTex(this.path) || !view.state.selection.main.empty || view.state.selection.ranges.length > 1 || from !== to) return false
          const source = view.state.doc.toString()
          if (insertion === '/' && source[from - 1] === '/' && mathContext(source, from - 1)) {
            snippet('\\frac{${1:\\square}}{${2:\\square}}${0}')(view, null, from - 1, to)
            return true
          }
          if (/^\d$/.test(insertion) && mathContext(source, from)) {
            const previous = source.slice(Math.max(0, from - 26), from)
            const existing = previous.match(/(?<![a-zA-Z])([a-zA-Z])_(?:\{(\d+)\}|(\d))$/)
            if (existing) {
              view.dispatch({ changes: { from: from - existing[0].length + 1, to, insert: `_{${existing[2] || existing[3]}${insertion}}` },
                userEvent: 'input.type' })
              return true
            }
            if (/(?<![a-zA-Z\\])[a-zA-Z]$/.test(previous)) {
              view.dispatch({ changes: { from, to, insert: '_' + insertion }, selection: { anchor: from + 2 }, userEvent: 'input.type' })
              return true
            }
          }
          if (insertion === '&') {
            const candidate = source.slice(0, from) + insertion + source.slice(to)
            const aligned = alignBlock(candidate, from + 1)
            if (aligned) {
              view.dispatch({ changes: { from: aligned.span.from, to: aligned.span.to - 1, insert: aligned.text },
                selection: { anchor: aligned.cursor }, userEvent: 'input.type' })
              return true
            }
          }
          return false
        }),
        EditorView.domEventHandlers({
          paste: (event, view) => {
            if (!event.clipboardData || !isTex(this.path)) return false
            const range = view.state.selection.main
            return this.events.paste?.(this.path, event.clipboardData, { from: range.from, to: range.to }) ?? false
          },
          mousedown: (event, view) => {
            if (!event.ctrlKey && !event.metaKey) return false
            const position = view.posAtCoords({ x: event.clientX, y: event.clientY })
            return position !== null && this.follow(view, position)
          },
        }),
        EditorView.updateListener.of(update => {
          if (update.docChanged) this.events.changed(this.path, update.state.sliceDoc())
          if (update.docChanged || update.selectionSet) this.events.selection()
        }),
      ],
    })
    if (!old) this.view = new EditorView({ parent: this.parent, state })
    else old.setState(state)
    this.states.set(path, state)
    this.view!.scrollDOM.scrollTop = this.scroll.get(path) || 0
    this.configure(this.prefs)
  }

  configure(prefs: EditorPreferences) {
    this.prefs = prefs
    this.loadDictionary()
    this.view?.dispatch({ effects: [
      this.configuration.reconfigure(preferenceExtensions(prefs)),
      this.editable.reconfigure([EditorView.editable.of(!this.locked), EditorState.readOnly.of(this.locked)]),
      this.suggestions.reconfigure(autocompletion({ override: [this.complete], activateOnTyping: prefs.completion })),
    ] })
    this.refreshIssues()
  }

  setLocked(locked: boolean) {
    this.locked = locked
    this.view?.dispatch({ effects: this.editable.reconfigure([EditorView.editable.of(!locked), EditorState.readOnly.of(locked)]) })
  }

  refreshIssues() { if (this.view) forceLinting(this.view) }
  focus() { this.view?.focus() }
  search() { if (this.view) openSearchPanel(this.view) }
  undo() { if (this.view) undo(this.view) }
  redo() { if (this.view) redo(this.view) }
  text() { return this.view?.state.sliceDoc() || '' }
  wordCount() {
    const text = this.text()
    const start = text.indexOf('\\begin{document}')
    return words(proseText(start < 0 ? text : text.slice(start + '\\begin{document}'.length))).length
  }

  go(line: number, column = 1, selectLength = 0) {
    if (!this.view) return
    const doc = this.view.state.doc
    const row = doc.line(Math.max(1, Math.min(doc.lines, line)))
    const from = Math.min(row.to, row.from + Math.max(0, column - 1))
    this.view.dispatch({ selection: EditorSelection.single(from, Math.min(row.to, from + selectLength)),
      effects: EditorView.scrollIntoView(from, { y: 'center' }) })
    this.focus()
  }

  position() {
    if (!this.view) return { line: 1, column: 1 }
    const offset = this.view.state.selection.main.head
    const line = this.view.state.doc.lineAt(offset)
    return { line: line.number, column: offset - line.from + 1 }
  }

  replace(text: string, addToHistory = true) {
    if (!this.view) return
    this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: editorText(text) },
      annotations: Transaction.addToHistory.of(addToHistory) })
  }

  wrap(before: string, after = '') {
    if (!this.view) return false
    const state = this.view.state
    this.view.dispatch(state.changeByRange(range => ({
      changes: { from: range.from, to: range.to, insert: editorText(before + state.doc.sliceString(range.from, range.to) + after) },
      range: EditorSelection.range(range.from + before.length, range.to + before.length),
    })))
    this.focus()
    return true
  }

  insert(text: string) {
    if (!this.view) return
    this.view.dispatch(this.view.state.replaceSelection(editorText(text)))
    this.focus()
  }

  edit(span: Span, value: string) {
    if (!this.view) return
    const insert = editorText(value)
    this.view.dispatch({ changes: { ...span, insert }, selection: { anchor: span.from + insert.length },
      scrollIntoView: true, userEvent: 'input' })
    this.focus()
  }

  rename(from: string, to: string) {
    for (const [path, state] of [...this.states]) {
      if (path === from || path.startsWith(from + '/')) {
        const next = to + path.slice(from.length)
        this.states.set(next, state)
        this.states.delete(path)
        if (this.scroll.has(path)) this.scroll.set(next, this.scroll.get(path)!)
        this.scroll.delete(path)
      }
    }
    if (this.path === from || this.path.startsWith(from + '/')) this.path = to + this.path.slice(from.length)
  }

  forget(path: string) {
    this.states.delete(path)
    this.scroll.delete(path)
    if (this.path === path) {
      this.view?.destroy()
      this.view = undefined
      this.path = ''
    }
  }

  reset() {
    this.view?.destroy()
    this.view = undefined
    this.path = ''
    this.states.clear()
    this.scroll.clear()
    this.indexed.clear()
  }
}
