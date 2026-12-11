import { Schema, type Mark, type Node } from 'prosemirror-model'
import { EditorState, type Transaction } from 'prosemirror-state'
import { EditorView } from 'prosemirror-view'
import { history, redo, undo } from 'prosemirror-history'
import { keymap } from 'prosemirror-keymap'
import { baseKeymap, toggleMark } from 'prosemirror-commands'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import { codeOnly, groupAt } from './latex'

const BS = '\\'
const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { content: 'inline*', group: 'block', toDOM: () => ['p', 0], parseDOM: [{ tag: 'p' }] },
    heading: { attrs: { level: { default: 1 } }, content: 'inline*', group: 'block',
      toDOM: node => [`h${node.attrs.level}`, 0], parseDOM: [1, 2, 3].map(level => ({ tag: 'h' + level, attrs: { level } })) },
    text: { group: 'inline' },
    math: { attrs: { value: {} }, group: 'inline', inline: true, atom: true, toDOM: node => {
      const element = document.createElement('span')
      element.className = 'visual-math'
      element.title = node.attrs.value
      element.contentEditable = 'false'
      katex.render(node.attrs.value, element, { throwOnError: false, trust: false, strict: 'ignore' })
      return element
    } },
  },
  marks: {
    bold: { toDOM: () => ['strong', 0], parseDOM: [{ tag: 'strong' }, { tag: 'b' }] },
    italic: { toDOM: () => ['em', 0], parseDOM: [{ tag: 'em' }, { tag: 'i' }] },
  },
})

interface Chunk { value: string; replacement?: string; start: number; view?: EditorView; trusted?: boolean }

const literal: Record<string, string> = { '%': '%', '&': '&', '#': '#', '_': '_', '$': '$', '{': '{', '}': '}', '~': ' ' }
const format: Record<string, 'bold' | 'italic'> = { textbf: 'bold', textit: 'italic', emph: 'italic' }
const headings = ['section', 'subsection', 'subsubsection']

function parseInline(text: string, marks: Mark[] = []): Node[] | null {
  const content: Node[] = []
  let pending = ''
  const flush = () => {
    if (pending) content.push(schema.text(pending.replace(/[\t\r\n ]+/g, ' '), marks))
    pending = ''
  }
  for (let cursor = 0; cursor < text.length; cursor++) {
    const letter = text[cursor]
    if (letter === '%') return null
    if (letter === BS) {
      const tag = text.slice(cursor + 1).match(/^([a-zA-Z]+)\{/)
      if (tag && format[tag[1]]) {
        const group = groupAt(text, cursor + tag[1].length + 1)
        if (!group) return null
        const children = parseInline(group.value, [...marks, schema.marks[format[tag[1]]].create()])
        if (!children) return null
        flush()
        content.push(...children)
        cursor = group.end - 1
      } else if (text[cursor + 1] in literal) {
        pending += literal[text[++cursor]]
      } else return null
    } else if (letter === '$') {
      const match = text.slice(cursor).match(/^\$([^$\n]+)\$/)
      if (!match) return null
      flush()
      content.push(schema.nodes.math.create({ value: match[1] }, null, marks))
      cursor += match[0].length - 1
    } else if ('{}#&_^'.includes(letter)) return null
    else pending += letter
  }
  flush()
  return content
}

function parseBlock(text: string) {
  const trimmed = text.trim()
  const name = trimmed.match(/^\\(section|subsection|subsubsection)\{/)
  const group = name && groupAt(trimmed, name[0].length - 1)
  if (name && group?.end !== trimmed.length) return null
  const children = parseInline(group ? group.value : trimmed)
  if (!children) return null
  return schema.nodes.doc.create({}, [
    name ? schema.nodes.heading.create({ level: headings.indexOf(name[1]) + 1 }, children)
      : schema.nodes.paragraph.create({}, children),
  ])
}

function esc(value: string) {
  return value.replace(/[\\$%&#_{}^~ ]/g, character => {
    if (character === BS) return '\\textbackslash{}'
    if (character === '^') return '\\textasciicircum{}'
    if (character === '~') return '\\textasciitilde{}'
    if (character === ' ') return '~'
    return BS + character
  })
}

function serialize(doc: Node) {
  const blocks: string[] = []
  doc.forEach(block => {
    let source = ''
    block.forEach(part => {
      let value = part.type === schema.nodes.math ? `$${part.attrs.value}$` : esc(part.text || '')
      for (const mark of [...part.marks].reverse()) value = `\\text${mark.type.name === 'bold' ? 'bf' : 'it'}{${value}}`
      source += value
    })
    if (block.type === schema.nodes.heading) source = `\\${headings[block.attrs.level - 1]}{${source}}`
    blocks.push(source)
  })
  return blocks.join('\n\n')
}

function split(source: string): Chunk[] {
  const clean = codeOnly(source)
  const start = clean.match(/\\begin\s*\{document\}/)
  const end = clean.match(/\\end\s*\{document\}/)
  const from = start ? start.index! + start[0].length : 0
  const to = Math.max(from, end?.index ?? source.length)
  const chunks: Chunk[] = []
  if (from) chunks.push({ value: source.slice(0, from), start: 0 })
  let last = from, depth = 0
  const matcher = /\\(begin|end)\s*\{[^{}]+\}|\n[\t \r]*\n(?:[\t \r]*\n)*/g
  for (const match of clean.slice(from, to).matchAll(matcher)) {
    if (match[1]) {
      depth = Math.max(0, depth + (match[1] === 'begin' ? 1 : -1))
      continue
    }
    if (depth !== 0) continue
    const index = from + match.index!
    if (index > last) chunks.push({ value: source.slice(last, index), start: last, trusted: true })
    chunks.push({ value: source.slice(index, index + match[0].length), start: index })
    last = index + match[0].length
  }
  if (last < to) chunks.push({ value: source.slice(last, to), start: last, trusted: true })
  if (to < source.length) chunks.push({ value: source.slice(to), start: to })
  return chunks
}

export class VisualEditor {
  private chunks: Chunk[] = []
  private active?: EditorView

  constructor(private parent: HTMLElement, private change: (source: string) => void, private openSource: (line: number) => void) {}

  close() {
    for (const chunk of this.chunks) chunk.view?.destroy()
    this.chunks = []
    this.active = undefined
    this.parent.replaceChildren()
  }

  show(source: string) {
    this.close()
    this.chunks = split(source)
    for (const chunk of this.chunks) {
      const value = chunk.value
      if (!value.trim()) continue
      const model = chunk.trusted ? parseBlock(value) : null
      if (!model) {
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'visual-raw'
        const code = document.createElement('code')
        code.textContent = value.trim().split('\n').find(row => !row.trim().startsWith('%')) || value.trim()
        const label = document.createElement('span')
        label.textContent = 'Edit source ↗'
        button.append(code, label)
        button.addEventListener('click', () => {
          const index = this.chunks.indexOf(chunk)
          const line = this.chunks.slice(0, index).reduce((count, item) =>
            count + (item.replacement ?? item.value).split('\n').length - 1, 1)
          this.openSource(line)
        })
        this.parent.append(button)
        continue
      }
      const holder = document.createElement('div')
      holder.className = 'visual-block'
      this.parent.append(holder)
      const state = EditorState.create({ schema, doc: model, plugins: [
        history(), keymap({ 'Mod-z': undo, 'Mod-Shift-z': redo, 'Mod-y': redo,
          'Mod-b': toggleMark(schema.marks.bold), 'Mod-i': toggleMark(schema.marks.italic) }), keymap(baseKeymap),
      ] })
      chunk.view = new EditorView(holder, {
        state, attributes: { 'aria-label': 'Visual LaTeX block', spellcheck: 'true' },
        handleDOMEvents: { focus: view => { this.active = view; return false } },
        dispatchTransaction: (transaction: Transaction) => {
          const view = chunk.view!
          view.updateState(view.state.apply(transaction))
          if (!transaction.docChanged) return
          const prefix = value.match(/^\s*/)?.[0] || ''
          const suffix = value.match(/\s*$/)?.[0] || ''
          chunk.replacement = view.state.doc.eq(model) ? undefined : prefix + serialize(view.state.doc) + suffix
          this.change(this.chunks.map(item => item.replacement ?? item.value).join(''))
        },
      })
    }
    if (!this.parent.childNodes.length) {
      const empty = document.createElement('button')
      empty.type = 'button'
      empty.className = 'visual-raw'
      empty.textContent = 'Add text in the source editor'
      empty.onclick = () => this.openSource(1)
      this.parent.append(empty)
    }
  }

  mark(name: 'bold' | 'italic') {
    const view = this.active
    if (!view) return
    toggleMark(schema.marks[name])(view.state, view.dispatch)
    view.focus()
  }
  history(redoing: boolean) {
    const view = this.active
    if (!view) return
    ;(redoing ? redo : undo)(view.state, view.dispatch)
    view.focus()
  }
  equation(value: string) {
    const view = this.active
    if (!view) return
    view.dispatch(view.state.tr.replaceSelectionWith(schema.nodes.math.create({ value })))
    view.focus()
  }
}
