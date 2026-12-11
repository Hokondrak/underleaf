import { basename, dirname } from './api'

const BS = '\\'

export interface Heading { title: string; level: number; offset: number; line: number; path: string }
export interface Target { name: string; path: string; line: number; detail?: string }
export interface SourceData { headings: Heading[]; labels: Target[]; citations: Target[]; commands: string[] }

const headingLevels = ['book', 'part', 'chapter', 'section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph']
const blank = (text: string) => text.replace(/[^\r\n]/g, ' ')
const escaped = (source: string, at: number) => {
  let index = at
  while (index > 0 && source[index - 1] === BS) index--
  return (at - index) % 2 === 1
}

export function codeOnly(text: string): string {
  return text.replace(/\\begin\{(verbatim\*?|lstlisting|minted)\}[\s\S]*?\\end\{\1\}|\\verb\*?([^\s\w]).*?\2|%[^\r\n]*/g,
    (match, _environment, _delimiter, offset: number) => {
      if (match.startsWith('%') && escaped(text, offset)) {
        const rest = match.slice(1).search(/(?<!\\)%/)
        return rest === -1 ? match : match.slice(0, rest + 1) + blank(match.slice(rest + 1))
      }
      return blank(match)
    })
}

export function groupAt(source: string, index: number, left = '{', right = '}') {
  if (source[index] !== left) return null
  let level = 1
  for (let cursor = index + 1; cursor < source.length; cursor++) {
    if (escaped(source, cursor)) continue
    if (source[cursor] === left) level++
    if (source[cursor] === right && --level === 0) {
      return { value: source.slice(index + 1, cursor), end: cursor + 1 }
    }
  }
  return null
}

export function structure(source: string, path: string): SourceData {
  const clean = codeOnly(source)
  const headings: Heading[] = [], labels: Target[] = [], citations: Target[] = [], commands: string[] = []
  let previousOffset = 0, line = 1
  const getLine = (offset: number) => {
    line += clean.slice(previousOffset, offset).split('\n').length - 1
    previousOffset = offset
    return line
  }
  if (/\.bib$/i.test(path)) {
    for (const match of clean.matchAll(/@(?!comment\b|string\b|preamble\b)([a-z]+)\s*[{(]\s*([^,\s]+)\s*,/gi)) {
      const currentLine = getLine(match.index!)
      const end = clean.slice(match.index! + match[0].length).search(/\n\s*@/)
      const body = clean.slice(match.index! + match[0].length, end < 0 ? undefined : match.index! + match[0].length + end)
      const title = body.match(/\btitle\s*=\s*(?:\{([^}]+)\}|"([^"]+)")/i)
      citations.push({ name: match[2], line: currentLine, path, detail: title?.[1] || title?.[2] || basename(path) })
    }
    return { headings, labels, citations, commands }
  }
  for (const match of clean.matchAll(/\\([a-zA-Z@]+)\*?\s*/g)) {
    const command = match[1]
    let at = match.index! + match[0].length
    const index = headingLevels.indexOf(command)
    if (index >= 0 && clean[at] === '[') {
      at = groupAt(clean, at, '[', ']')?.end ?? at
      while (/\s/.test(clean[at] || 'x')) at++
    }
    const group = groupAt(clean, at)
    const currentLine = getLine(match.index!)
    if (index >= 0 && group) {
      const title = group.value.replace(/\\[a-zA-Z]+\*?/g, '').replace(/[{}]/g, '').replace(/\s+/g, ' ').trim()
      headings.push({ title: title || group.value, level: index, path, line: currentLine, offset: match.index! })
    } else if (command === 'label' && group) {
      labels.push({ name: group.value, path, line: currentLine, detail: headings.at(-1)?.title || basename(path) })
    } else if (command === 'bibitem' && group) {
      citations.push({ name: group.value, path, line: currentLine, detail: basename(path) })
    } else if (/^(?:newcommand|renewcommand|providecommand|DeclareMathOperator|def)$/.test(command)) {
      const name = (group?.value || clean.slice(at)).match(/^\\[a-zA-Z@]+/)
      if (name) commands.push(name[0].slice(1))
    }
  }
  return { headings, labels, citations, commands }
}

export const commands = [
  'abstract', 'addbibresource', 'appendix', 'author', 'bibliography', 'bibliographystyle',
  'boldsymbol', 'caption', 'captionof', 'chapter', 'cite', 'citeauthor', 'citep', 'citet',
  'cline', 'color', 'colorbox', 'date', 'documentclass', 'emph', 'eqref', 'fbox', 'footnote',
  'frac', 'graphicspath', 'hfill', 'hline', 'href', 'hspace', 'include', 'includegraphics',
  'includeonly', 'input', 'item', 'label', 'left', 'limits', 'linewidth', 'maketitle', 'mathbb',
  'mathbf', 'mathcal', 'mathrm', 'mathsf', 'mathit', 'mathop', 'multicolumn', 'newcommand',
  'newpage', 'noindent', 'nocite', 'pageref', 'paragraph', 'parencite', 'part', 'phantom',
  'printbibliography', 'quad', 'qquad', 'ref', 'renewcommand', 'right', 'rule', 'section', 'setlength',
  'small', 'sqrt', 'subparagraph', 'subsection', 'subsubsection', 'tableofcontents', 'tag',
  'text', 'textbf', 'textcite', 'textcolor', 'textit', 'textsc', 'textsf', 'texttt', 'textwidth',
  'title', 'today', 'underline', 'url', 'usepackage', 'vfill', 'vspace',
]
export const environments = [
  'abstract', 'aligned', 'align', 'align*', 'array', 'bmatrix', 'cases', 'center',
  'description', 'document', 'enumerate', 'equation', 'equation*', 'figure', 'flushleft',
  'flushright', 'frame', 'gather', 'itemize', 'lstlisting', 'minipage', 'multline',
  'pmatrix', 'quote', 'table', 'tabular', 'thebibliography', 'theorem', 'tikzpicture',
  'verbatim', 'vmatrix',
]
export const packages = [
  'amsmath', 'amssymb', 'amsthm', 'array', 'babel', 'biblatex', 'booktabs',
  'caption', 'cleveref', 'enumitem', 'fancyhdr', 'fontspec', 'geometry', 'graphicx',
  'hyperref', 'listings', 'longtable', 'mathtools', 'microtype', 'minted', 'natbib',
  'pgfplots', 'siunitx', 'subcaption', 'tabularx', 'tikz', 'unicode-math', 'xcolor', 'xparse',
]
export const symbols: [string, string][] = [
  ['α', 'alpha'], ['β', 'beta'], ['γ', 'gamma'], ['δ', 'delta'], ['ε', 'varepsilon'],
  ['θ', 'theta'], ['λ', 'lambda'], ['μ', 'mu'], ['π', 'pi'], ['ρ', 'rho'],
  ['σ', 'sigma'], ['τ', 'tau'], ['φ', 'varphi'], ['ψ', 'psi'], ['ω', 'omega'],
  ['Γ', 'Gamma'], ['Δ', 'Delta'], ['Θ', 'Theta'], ['Λ', 'Lambda'], ['Π', 'Pi'],
  ['Σ', 'Sigma'], ['Φ', 'Phi'], ['Ω', 'Omega'], ['∞', 'infty'], ['∑', 'sum'],
  ['∏', 'prod'], ['∫', 'int'], ['∂', 'partial'], ['∇', 'nabla'], ['√', 'sqrt'],
  ['±', 'pm'], ['×', 'times'], ['·', 'cdot'], ['≤', 'leq'], ['≥', 'geq'],
  ['≠', 'ne'], ['≈', 'approx'], ['≡', 'equiv'], ['∈', 'in'], ['∉', 'notin'],
  ['⊂', 'subset'], ['⊆', 'subseteq'], ['∪', 'cup'], ['∩', 'cap'], ['∅', 'emptyset'],
  ['→', 'to'], ['↦', 'mapsto'], ['⇒', 'Rightarrow'], ['∀', 'forall'], ['∃', 'exists'],
]

export function targetPath(source: string, target: string, paths: string[]): string | undefined {
  const variants = (path: string) => [path, ...['.tex', '.bib', '.pdf', '.png', '.jpg', '.jpeg', '.svg', '.eps'].map(ext => path + ext)]
  const normalize = (path: string) => {
    const parts: string[] = []
    for (const part of path.split('/')) {
      if (part === '..') parts.pop()
      else if (part && part !== '.') parts.push(part)
    }
    return parts.join('/')
  }
  const folder = dirname(source)
  return [...variants(normalize(target)), ...variants(normalize(`${folder}/${target}`))]
    .find(path => paths.includes(path))
}

export function syntaxIssues(source: string) {
  const filtered = codeOnly(source)
  const tokens = /\\(begin|end)\s*\{([^{}]+)\}|\\[^\p{L}\s]|[{}]/gu
  const unclosed: { token: string; index: number; length: number }[] = []
  const issues: { from: number; to: number; message: string }[] = []
  for (const match of filtered.matchAll(tokens)) {
    const index = match.index!
    if (match[1] === 'begin' || match[0] === '{') {
      unclosed.push({ token: match[2] || '{', index, length: match[0].length })
    } else if (match[1] === 'end' || match[0] === '}') {
      const close = match[2] || '{'
      if (unclosed.at(-1)?.token === close) unclosed.pop()
      else issues.push({ from: index, to: index + match[0].length, message: `Unmatched ${match[0]}` })
    }
  }
  for (const { token, index, length } of unclosed) {
    issues.push({ from: index, to: index + length, message: token === '{' ? 'Unclosed brace' : `Unclosed ${token} environment` })
  }
  return issues.slice(0, 100)
}

export function proseText(source: string) {
  return codeOnly(source)
    .replace(/\$\$[\s\S]*?\$\$|\$[^$\n]*\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g, blank)
    .replace(/\\(?:begin|end|\w*(?:cite|ref)\w*|label|input|include\w*|url|usepackage|documentclass|bibliography\w*)\*?\s*(?:\[[^\]]*\]\s*)?\{[^}]*\}/g, blank)
    .replace(/\\[a-zA-Z]+\*?/g, blank)
}
