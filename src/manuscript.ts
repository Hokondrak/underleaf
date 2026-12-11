import { basename, type Entry, type IndexedFile } from './api'
import { codeOnly, groupAt, proseText, structure, targetPath } from './latex'

export type SymbolKind = 'label' | 'cite' | 'macro'
export interface Span { from: number; to: number }
export interface Site extends Span { path: string; line: number; column: number }
export interface Argument extends Span { text: string }
export interface Command extends Span { name: string; star: boolean; args: Argument[]; options: Argument[] }
export interface Occurrence extends Site { kind: SymbolKind; name: string; declaration: boolean }
export interface Environment extends Span { name: string; body: Span }
export interface Bibliography { key: string; type: string; site: Occurrence; fields: Record<string, string>; raw: Record<string, string> }
export interface Macro { definition: string; body: string; arity: number; option?: string; site: Occurrence }
export interface Section extends Site { title: string; level: number; words: number }
export interface Note extends Site { category: string; title: string; message: string }
export interface MarkedMath extends Span { body: string; display: boolean; environment?: boolean }
export interface Float extends Site { label: string; type: string; content: Site }
export interface Jump extends Site { name: string; category: string; detail: string }

const macroDefinitions = /^(newcommand|renewcommand|providecommand|DeclareRobustCommand|DeclareMathOperator|def|gdef|edef|xdef)$/
const references = /^(?:[cC]ref|[cC]pageref|[cC]refrange|[cC]pagerefrange|ref|pageref|eqref|[aA]utoref|nameref|vref|vpageref|subref|hyperref)$/
const citations = /^(?:no)?(?:[a-zA-Z]*cite(?:t|p|s|alt|alp|author|date|year|title|num|url)?|cite[a-zA-Z]+)$/i
const citeByArgument = /^(?:cites|parencites|textcites|autocites|footcites|smartcites)$/i
const texFile = /\.(?:tex|sty|cls|ltx|tikz|dtx|ins|def)$/i
const floats = /^(?:figure|table|equation|align|gather|multline|flalign|alignat|subfigure|subtable)(?:\*)?$/
const wordPattern = /\p{L}[\p{L}\p{M}]*(?:[’'-][\p{L}\p{M}]+)*/gu
const commandName = /\\(?:[A-Za-z@]+|[^\s])/g

export function commandsIn(source: string, clean = codeOnly(source)): Command[] {
  const commands: Command[] = []
  for (const match of clean.matchAll(commandName)) {
    const from = match.index!
    const name = match[0].slice(1)
    if (!/^[a-zA-Z@]+$/.test(name)) continue
    let at = from + match[0].length
    const star = clean[at] === '*'
    if (star) at++
    const options: Argument[] = [], args: Argument[] = []
    const skip = () => { while (/\s/.test(clean[at] || 'x')) at++ }
    skip()
    if (/^(?:newcommand|renewcommand|providecommand|DeclareMathOperator|DeclareRobustCommand|[egx]?def)$/.test(name)
        && clean[at] === '\\') {
      const token = clean.slice(at).match(/^\\[a-zA-Z@]+/)
      if (token) {
        args.push({ from: at, to: at + token[0].length, text: token[0] })
        at += token[0].length
        if (/def$/.test(name)) while (/[#1-9\s]/.test(clean[at] || 'x')) at++
      }
    }
    for (let count = 0; count < 12; count++) {
      skip()
      const left = clean[at]
      if (left !== '[' && left !== '{') break
      const group = argumentGroup(clean, at, left)
      if (!group) break
      ;(left === '[' ? options : args).push({ from: at + 1, to: group.end - 1, text: source.slice(at + 1, group.end - 1) })
      at = group.end
      if (name === 'begin' || name === 'end') break
    }
    commands.push({ name, star, from, to: at, options, args })
  }
  return commands
}

function argumentGroup(text: string, at: number, left: string) {
  if (left === '{') return groupAt(text, at)
  let depth = 1
  for (let index = at + 1; index < text.length; index++) {
    if (text[index] === '\\') { index++; continue }
    if (text[index] === '{') {
      const group = groupAt(text, index)
      if (!group) return null
      index = group.end - 1
    } else if (text[index] === '[') depth++
    else if (text[index] === ']' && --depth === 0) return { end: index + 1, value: text.slice(at + 1, index) }
  }
  return null
}

export function pairedEnvironments(commands: Command[]): Environment[] {
  const open: Command[] = [], pairs: Environment[] = []
  for (const command of commands) {
    if (command.name === 'begin' && command.args.length) open.push(command)
    if (command.name === 'end' && command.args[0]?.text === open.at(-1)?.args[0]?.text) {
      const begin = open.pop()
      if (begin) pairs.push({ name: begin.args[0].text, from: begin.from, to: command.args[0].to + 1,
        body: { from: begin.args[0].to + 1, to: command.from } })
    }
  }
  return pairs
}

function items(argument?: Argument): Argument[] {
  if (!argument) return []
  return [...argument.text.matchAll(/[^,\s]+/g)].map(match =>
    ({ from: argument.from + match.index!, to: argument.from + match.index! + match[0].length, text: match[0] }))
}

export function mathIn(text: string): MarkedMath[] {
  return [...codeOnly(text).matchAll(/\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|(?<!\\)\$\$[\s\S]+?(?<!\\)\$\$|(?<![\\$])\$(?!\$)(?:\\.|[^$\n])+?(?<!\\)\$(?!\$)/g)].map(match => {
    const start = match.index!, length = match[0].length, n = match[0].startsWith('\\') || match[0].startsWith('$$') ? 2 : 1
    return { from: start, to: start + length, body: text.slice(start + n, start + length - n),
      display: match[0].startsWith('\\[') || match[0].startsWith('$$') }
  })
}

function bibText(text: string) {
  return text.replace(/[{}]/g, '').replace(/\\&/g, '&').replace(/\s+/g, ' ').trim()
}

function bibliographyOf(source: string, site: (span: Span) => Site): Bibliography[] {
  const bibliography: Bibliography[] = []
  const head = /@([a-z]+)\s*([{(])\s*([^\s,}=()]+)\s*,/gi
  let match: RegExpExecArray | null
  while ((match = head.exec(source))) {
    const [, type, opening, key] = match
    if (/^(comment|string|preamble)$/i.test(type)) continue
    const start = head.lastIndex
    const keyStart = match.index + match[0].lastIndexOf(key)
    const fields: Record<string, string> = {}, raw: Record<string, string> = {}
    let at = start
    const field = /([a-zA-Z][\w-]*)\s*=\s*/y
    while (at < source.length) {
      while (/[\s,]/.test(source[at] || 'x')) at++
      field.lastIndex = at
      const named = field.exec(source)
      if (!named) break
      at = field.lastIndex
      const pieces: string[] = []
      do {
        while (/\s/.test(source[at] || 'x')) at++
        if (source[at] === '#') { at++; continue }
        const quote = source[at]
        if (quote === '{') {
          const group = groupAt(source, at)
          if (!group) break
          pieces.push(group.value)
          at = group.end
        } else if (quote === '"') {
          let end = at + 1
          while (end < source.length && source[end] !== '"') {
            if (source[end] === '\\') end++
            if (source[end] === '{') end = (groupAt(source, end)?.end ?? end + 1) - 1
            end++
          }
          if (end === source.length) break
          pieces.push(source.slice(at + 1, end))
          at = end + 1
        } else {
          const bare = source.slice(at).match(/^[^\s,#})]+/)
          if (!bare) break
          pieces.push(bare[0])
          at += bare[0].length
        }
        while (/\s/.test(source[at] || 'x')) at++
      } while (source[at] === '#')
      raw[named[1].toLowerCase()] = pieces.join('')
      fields[named[1].toLowerCase()] = bibText(pieces.join(''))
    }
    if (source[at] === (opening === '{' ? '}' : ')')) head.lastIndex = at + 1
    bibliography.push({ key, type: type.toLowerCase(), fields, raw,
      site: { ...site({ from: keyStart, to: keyStart + key.length }), name: key, kind: 'cite', declaration: true } })
  }
  return bibliography
}

function lineLookup(source: string, path: string) {
  const starts = [0]
  for (let offset = source.indexOf('\n'); offset >= 0; offset = source.indexOf('\n', offset + 1)) starts.push(offset + 1)
  return (span: Span): Site => {
    let low = 0, high = starts.length
    while (high - low > 1) {
      const index = (low + high) >>> 1
      if (starts[index] <= span.from) low = index
      else high = index
    }
    return { ...span, path, line: low + 1, column: span.from - starts[low] + 1 }
  }
}

export function countWords(text: string) { return [...text.matchAll(wordPattern)].length }

export class ManuscriptFile {
  readonly site: (span: Span) => Site
  readonly commands: Command[]
  readonly environments: Environment[]
  readonly math: MarkedMath[]
  readonly occurrences: Occurrence[] = []
  readonly bibliography: Bibliography[]
  readonly macros = new Map<string, Macro>()
  readonly sections: Section[]
  readonly floats: Float[] = []
  readonly tasks: Note[] = []
  readonly prose: string
  readonly start: number
  readonly end: number

  constructor(readonly path: string, readonly text: string) {
    this.site = lineLookup(text, path)
    const tex = texFile.test(path)
    const clean = tex ? codeOnly(text) : ''
    this.commands = tex ? commandsIn(text, clean) : []
    this.environments = pairedEnvironments(this.commands)
    this.math = tex ? mathIn(text).concat(this.environments.filter(env =>
      /^(?:equation|align|gather|multline|flalign|alignat)\*?$/.test(env.name)).map(env =>
      ({ from: env.from, to: env.to, body: text.slice(env.from, env.to), display: true, environment: true }))) : []
    const document = this.environments.find(env => env.name === 'document')
    this.start = document?.body.from ?? 0
    this.end = document?.body.to ?? text.length
    this.prose = tex ? proseText(text) : ''
    const headings = tex ? structure(text, path).headings.filter(head => head.offset >= this.start && head.offset < this.end) : []
    this.sections = headings.map((heading, index) => {
      const next = headings.slice(index + 1).find(item => item.level <= heading.level)
      const stop = next?.offset ?? this.end
      const lineStart = text.lastIndexOf('\n', heading.offset - 1) + 1
      const from = text.slice(lineStart, heading.offset).trim() ? heading.offset : lineStart
      const nextStart = next ? text.lastIndexOf('\n', next.offset - 1) + 1 : stop
      const to = next && !text.slice(nextStart, next.offset).trim() ? nextStart : stop
      const directEnd = headings[index + 1]?.offset ?? this.end
      const headingEnd = this.commands.find(command => command.from === heading.offset)?.args[0]?.to
      return { title: heading.title, level: heading.level, ...this.site({ from, to }),
        words: countWords(this.prose.slice(Math.min((headingEnd ?? heading.offset) + 1, directEnd), directEnd)) }
    })
    this.bibliography = /\.bib$/i.test(path) ? bibliographyOf(text, this.site) : []
    this.occurrences.push(...this.bibliography.map(entry => entry.site))
    if (tex || /\.bib$/i.test(path)) {
      const verbatim = [...text.matchAll(/\\begin\{(verbatim\*?|lstlisting|minted)\}[\s\S]*?\\end\{\1\}/g)]
      for (const match of text.matchAll(/(?<!\\)%[^\r\n]*?\b(TODO|FIXME)\b[\s:–-]*([^\r\n]*)/gi)) {
        if (verbatim.some(literal => match.index! > literal.index! && match.index! < literal.index! + literal[0].length)) continue
        this.tasks.push({ ...this.site({ from: match.index!, to: match.index! + match[0].length }),
          category: 'Tasks', title: '% ' + match[1].toUpperCase(), message: match[2].trim() || 'Task' })
      }
    }
    if (!tex) return

    const declaredMacros = new Set<number>()
    for (const command of this.commands) {
      const declare = command.name === 'label' || command.name === 'bibitem'
      const kind = command.name === 'label' || references.test(command.name) ? 'label'
        : command.name === 'bibitem' || citations.test(command.name) ? 'cite' : undefined
      if (kind) {
        const argumentsToRead = command.name === 'hyperref' ? command.options.slice(0, 1)
          : citeByArgument.test(command.name) || /refrange$/i.test(command.name) ? command.args
          : command.args.slice(0, 1)
        for (const argument of argumentsToRead) {
          for (const item of items(argument)) {
            const occurrence: Occurrence = { ...this.site(item), kind, declaration: declare, name: item.text }
            this.occurrences.push(occurrence)
            if (kind !== 'label' || !declare) continue
            const float = this.environments.find(environment => floats.test(environment.name)
              && environment.body.from <= command.from && environment.body.to >= command.to)
            if (float) {
              const content = this.commands.find(row => /^(?:includegraphics|caption)$/.test(row.name)
                && row.from >= float.body.from && row.from < float.body.to)
              const start = content?.from ?? float.body.from + 1
              this.floats.push({ label: item.text, type: float.name, ...this.site(float),
                content: this.site({ from: start, to: start + 1 }) })
            }
          }
        }
      }
      if (macroDefinitions.test(command.name)) {
        const [declaration, body] = command.args
        if (declaration && body && /^\\[A-Za-z@]+$/.test(declaration.text.trim())) {
          const leader = declaration.text.indexOf('\\'), macro = declaration.text.trim().slice(1)
          const from = declaration.from + leader + 1
          const occurrence: Occurrence = { ...this.site({ from, to: from + macro.length }), kind: 'macro', name: macro, declaration: true }
          declaredMacros.add(from)
          const parameter = text.slice(declaration.to, body.from).match(/#([1-9])/g)?.at(-1)?.slice(1)
          this.macros.set(macro, { site: occurrence, body: body.text, definition: text.slice(command.from, body.to + 1),
            arity: Number(command.options[0]?.text || parameter || 0), option: command.options[1]?.text })
          this.occurrences.push(occurrence)
        }
      }
      if (/^(?:todo|fixme|fxnote|fxwarning)$/i.test(command.name)) {
        this.tasks.push({ ...this.site(command), category: 'Tasks', title: '\\' + command.name,
          message: command.args[0]?.text.trim() || 'Task' })
      }
    }
    for (const command of this.commands) {
      const from = command.from + 1
      if (declaredMacros.has(from)) continue
      this.occurrences.push({ ...this.site({ from, to: from + command.name.length }),
        kind: 'macro', name: command.name, declaration: false })
    }

  }

  get preamble() {
    const document = this.environments.find(env => env.name === 'document')
    return document ? this.text.slice(0, document.from) : ''
  }

  get words() { return countWords(this.prose.slice(this.start, this.end)) }

  symbolAt(position: number): Occurrence | undefined {
    return this.occurrences.find(item => item.from <= position && position < item.to && item.kind !== 'macro')
      ?? this.occurrences.find(item => item.from - 1 <= position && position < item.to && item.kind === 'macro')
  }
}

export class Manuscript {
  readonly files = new Map<string, ManuscriptFile>()
  private byKind: Record<SymbolKind, Map<string, Occurrence[]>> = { label: new Map(), cite: new Map(), macro: new Map() }

  update(sources: Pick<IndexedFile, 'path' | 'text'>[]) {
    const paths = new Set(sources.map(source => source.path))
    for (const path of this.files.keys()) if (!paths.has(path)) this.files.delete(path)
    for (const { path, text } of sources) {
      if (this.files.get(path)?.text !== text) this.files.set(path, new ManuscriptFile(path, text))
    }
    this.byKind = { label: new Map(), cite: new Map(), macro: new Map() }
    for (const file of this.files.values()) for (const item of file.occurrences) {
      const group = this.byKind[item.kind].get(item.name) || []
      group.push(item)
      this.byKind[item.kind].set(item.name, group)
    }
  }

  occurrences(kind: SymbolKind, name: string) { return this.byKind[kind].get(name) || [] }
  macro(name: string) { return [...this.files.values()].map(file => file.macros.get(name)).find(Boolean) }
  bibliography(key: string) { return [...this.files.values()].flatMap(file => file.bibliography).find(entry => entry.key === key) }
  float(name: string) { return [...this.files.values()].flatMap(file => file.floats).find(item => item.label === name) }

  jumps(): Jump[] {
    const jumps: Jump[] = []
    for (const file of this.files.values()) {
      for (const entry of file.sections) jumps.push({ ...entry, name: entry.title, category: 'Section', detail: file.path })
      for (const entry of file.occurrences.filter(item => item.declaration)) jumps.push({ ...entry,
        name: (entry.kind === 'macro' ? '\\' : '') + entry.name,
        category: { label: 'Label', cite: 'Bib key', macro: 'Macro' }[entry.kind], detail: file.path })
    }
    return jumps
  }

  document(main: string) {
    const paths = [...this.files.keys()]
    const visited = new Map<string, string | undefined>()
    const visit = (path: string, chapter?: string) => {
      if (visited.has(path)) return
      visited.set(path, chapter)
      const file = this.files.get(path)
      if (!file) return
      for (const cmd of file.commands) {
        const argument = cmd.args[0]?.text.trim()
        if (!argument || !['input', 'include', 'subfile'].includes(cmd.name)) continue
        const destination = targetPath(path, argument, paths)
        if (destination) visit(destination, cmd.name === 'include' ? argument.replace(/\.tex$/i, '') : chapter)
      }
    }
    if (main) visit(main)
    return visited
  }

  ordered<T extends Site>(main: string, sites: T[]): T[] {
    const children = [...this.files.keys()]
    const byPath = new Map<string, T[]>()
    for (const item of sites) {
      const group = byPath.get(item.path) || []
      group.push(item)
      byPath.set(item.path, group)
    }
    const ordered: T[] = [], visited = new Set<string>()
    const visit = (path: string) => {
      if (visited.has(path)) return
      visited.add(path)
      const file = this.files.get(path)
      const links = file?.commands.flatMap(command => {
        if (!command.args[0] || !['input', 'include', 'subfile'].includes(command.name)) return []
        const target = targetPath(path, command.args[0].text.trim(), children)
        return target ? [{ from: command.from, target }] : []
      }) || []
      const items = byPath.get(path) || []
      for (const item of [...links, ...items].sort((a, b) => a.from - b.from)) {
        if ('target' in item && typeof item.target === 'string') visit(item.target)
        else ordered.push(item as T)
      }
    }
    visit(main)
    return ordered
  }

  includeAt(main: string, path: string, offset: number) {
    if (path === main) {
      const include = this.files.get(path)?.commands.find(cmd => cmd.name === 'include' && cmd.from <= offset && offset <= cmd.to)
      return include?.args[0]?.text.trim().replace(/\.tex$/i, '')
    }
    return this.document(main).get(path)
  }

  rename(kind: SymbolKind, old: string, replacement: string, index: IndexedFile[]) {
    const next = replacement.trim().replace(kind === 'macro' ? /^\\/ : /$^/, '')
    if (!(kind === 'macro' ? /^[a-zA-Z@]+$/ : /^[\w:.\-+/@]+$/).test(next))
      throw Error(kind === 'macro' ? 'Use letters for a macro name.' : 'Use a key without spaces, braces, or commas.')
    if (next === old) return []
    const from = this.occurrences(kind, old)
    if (!from.some(item => item.declaration)) throw Error('The project does not define this symbol.')
    if (this.occurrences(kind, next).length) throw Error(`“${next}” already appears in the project.`)
    return index.flatMap(file => {
      const matches = from.filter(item => item.path === file.path).sort((a, b) => b.from - a.from)
      if (!matches.length) return []
      let text = file.text
      for (const match of matches) {
        if (text.slice(match.from, match.to) !== old) throw Error('The source changed. Search again before renaming.')
        text = text.slice(0, match.from) + next + text.slice(match.to)
      }
      return [{ ...file, text }]
    })
  }
}

const knownPackages: Record<string, RegExp> = {
  amsmath: /\\(?:begin\{(?:align|gather|split|multline|cases|aligned|[bpvBV]?matrix)|text\{|eqref\{|dfrac\{|tfrac\{|DeclareMathOperator)/,
  graphicx: /\\(?:includegraphics|graphicspath|rotatebox|scalebox|resizebox)\b/,
  booktabs: /\\(?:toprule|midrule|bottomrule|cmidrule|addlinespace|specialrule)\b/,
  tikz: /\\(?:begin\{tikzpicture|tikz\b|tikzset\b|usetikzlibrary\b)/,
  siunitx: /\\(?:qty|si|SI|num|unit|sisetup|ang|DeclareSIUnit|begin\{tabular\}\{[^}]*S)\b/,
  xcolor: /\\(?:definecolor|colorlet|textcolor|colorbox|fcolorbox|color)\b/,
  enumitem: /\\(?:setlist|newlist|restartlist)\b|\\begin\{(?:itemize|enumerate|description)\}\[/,
}

export function inspect(manuscript: Manuscript, entries: Entry[], main: string): { checks: Note[]; tasks: Note[]; symbols: Note[] } {
  const checks: Note[] = [], symbols: Note[] = []
  const files = [...manuscript.files.values()]
  const document = manuscript.document(main)
  const ordered = [...document.keys()].flatMap(path => manuscript.files.get(path) || [])
  const sources = ordered.length ? ordered : files.filter(file => texFile.test(file.path))
  const paths = entries.filter(entry => entry.kind !== 'dir').map(entry => entry.path)
  const note = (site: Site, category: string, title: string, message: string) => ({ ...site, category, title, message })
  const acronyms = new Map<string, Site>()
  const definitions = new Map<string, Site>()
  const symbolIndex = new Map<string, Note>()
  const proseTokens = new Map<string, Site>()
  const knownGraphicsPaths = sources.flatMap(file => file.commands.filter(cmd => cmd.name === 'graphicspath')
    .flatMap(cmd => [...(cmd.args[0]?.text ?? '').matchAll(/\{([^{}]+)\}/g)].map(match => match[1])))
  const body = sources.map(file => file.text.slice(file.start, file.end)).join('\n')
  for (const file of files) {
    for (const entry of file.bibliography) {
      const group = manuscript.occurrences('cite', entry.key).filter(item => item.declaration)
      if (group.length > 1) checks.push(note(entry.site, 'Bibliography', 'Duplicate key', entry.key))
      const requirements: Record<string, string[]> = { article: ['author', 'title', 'journal', 'year'],
        book: ['author', 'title', 'publisher', 'year'], inproceedings: ['author', 'title', 'booktitle', 'year'],
        incollection: ['author', 'title', 'booktitle', 'publisher', 'year'], thesis: ['author', 'title', 'institution', 'year'] }
      for (const name of requirements[entry.type] || ['title']) {
        if (entry.fields[name] || name === 'year' && entry.fields.date || name === 'author' && entry.fields.editor
          || name === 'journal' && entry.fields.journaltitle) continue
        checks.push(note(entry.site, 'Bibliography', 'Missing BibTeX field', `${entry.key} · ${name}`))
      }
      const raw = entry.raw.title || ''
      const unprotected = raw.replace(/\{[^{}]*\}|\\[a-zA-Z]+/g, ' ').match(/\b(?:[A-Z][A-Z0-9]{1,}|[A-Za-z]+[A-Z][A-Za-z]+)\b/)
      if (unprotected) checks.push(note(entry.site, 'Bibliography', 'Unprotected capital letters', `Brace ${unprotected[0]} in the title of ${entry.key}.`))
    }
    for (const item of file.occurrences) {
      if (item.kind === 'macro' || item.name === '*') continue
      const related = manuscript.occurrences(item.kind, item.name)
      if (item.declaration && item.kind === 'label' && !related.some(other => !other.declaration))
        checks.push(note(item, 'References', 'Unused label', item.name))
      if (item.declaration && item.kind === 'label' && related.filter(other => other.declaration).length > 1)
        checks.push(note(item, 'References', 'Duplicate label', item.name))
      if (!item.declaration && !related.some(other => other.declaration))
        checks.push(note(item, item.kind === 'label' ? 'References' : 'Bibliography', `Undefined ${item.kind === 'label' ? 'reference' : 'citation'}`, item.name))
    }
    for (const cmd of file.commands) {
      if (cmd.name === 'includegraphics') {
        const target = cmd.args[0]?.text.trim()
        if (target && !/[\\#]/.test(target) && ![target, ...knownGraphicsPaths.map(prefix => prefix + target)]
            .some(candidate => targetPath(file.path, candidate, paths))) {
          checks.push(note(file.site(cmd), 'Figures', 'Missing figure', target))
        }
      }
      if (cmd.name === 'usepackage') {
        for (const item of items(cmd.args[0])) {
          const evidence = knownPackages[item.text]
          if (evidence && !evidence.test(codeOnly(body)) && !sources.some(source => source.path !== file.path && evidence.test(codeOnly(source.text))))
            checks.push(note(file.site(item), 'Packages', 'Possibly unused package', item.text))
        }
      }
      if (references.test(cmd.name) && /(?:\b[Ff]ig(?:ure)?\.?|\b(?:Section|Table|Equation|Chapter|Appendix|Eq\.)) +$/.test(file.text.slice(Math.max(0, cmd.from - 25), cmd.from)))
        checks.push(note(file.site(cmd), 'Style', 'Missing nonbreaking space', 'Use ~ before the reference.'))
    }
  }
  for (const file of sources) {
    const text = file.prose.slice(file.start, file.end)
    for (const match of text.matchAll(/\b(?:dataset|data set|Figure)\b|\bFig\.|\b[A-Z][A-Z0-9]{1,7}\b/g)) {
      const word = match[0], from = file.start + match.index!
      const here = file.site({ from, to: from + word.length })
      if (/^[A-Z][A-Z0-9]+$/.test(word)) {
        const prefix = file.text.slice(Math.max(0, from - 150), from)
        if (/\(\s*$/.test(prefix) && /\)\b|\)/.test(file.text.slice(from + word.length, from + word.length + 2))
          && /\b[a-zA-Z]+\s+[a-zA-Z]+\s*\(\s*$/.test(prefix)) definitions.set(word, here)
        else if (!acronyms.has(word)) acronyms.set(word, here)
      } else if (!proseTokens.has(word)) proseTokens.set(word, here)
    }
    for (const expression of file.math) {
      for (const match of expression.body.matchAll(/\\(?:alpha|beta|gamma|delta|epsilon|theta|lambda|mu|nu|pi|rho|sigma|tau|phi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Sigma|Phi|Psi|Omega)\b|(?<![\p{L}\\])\p{L}(?!\p{L})/gu)) {
        const symbol = match[0]
        const site = file.site(expression)
        const context = file.text.slice(Math.max(file.start, expression.from - 42), expression.to + 55)
        const defined = /\b(?:where|let|denotes|is defined|represents|stands for)\b|(?::=|\\coloneqq)/i.test(context)
        const existing = symbolIndex.get(symbol)
        if (!existing) symbolIndex.set(symbol, note(site, 'Symbols', symbol, defined ? 'Defined at first appearance' : 'First appearance · no nearby definition detected'))
        else if (defined && existing.message.startsWith('First appearance'))
          existing.message = `First appearance · later definition near ${basename(site.path)}:${site.line}`
      }
    }
  }
  for (const [name, first] of acronyms) {
    const definition = definitions.get(name)
    if (definition && ((document.size && [...document.keys()].indexOf(first.path) < [...document.keys()].indexOf(definition.path))
        || first.path === definition.path && first.from < definition.from))
      checks.push(note(first, 'Style', 'Acronym used before definition', name))
  }
  for (const [left, right] of [['dataset', 'data set'], ['Fig.', 'Figure']]) {
    const spot = proseTokens.get(right)
    if (proseTokens.has(left) && spot) checks.push(note(spot, 'Style', 'Inconsistent wording', `“${left}” and “${right}”`))
  }
  symbols.push(...symbolIndex.values())
  return { checks, tasks: files.flatMap(file => file.tasks), symbols }
}

export function expandMacro(macro: Macro, command?: Command) {
  if (!command || macro.arity === 0) return macro.body
  const args = command.args.map(arg => arg.text)
  if (macro.option !== undefined) args.unshift(command.options[0]?.text || macro.option)
  return macro.body.replace(/#([1-9])/g, (original, index) => args[Number(index) - 1] ?? original)
}
