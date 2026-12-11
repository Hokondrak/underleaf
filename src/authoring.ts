import { groupAt } from './latex'
import { commandsIn, pairedEnvironments, type Span } from './manuscript'

const slash = '\\'
export function latexText(value: string) {
  return value.replace(/[\\$%&#_{}^~ ]/g, char => ({
    '\\': '\\textbackslash{}', '^': '\\textasciicircum{}', '~': '\\textasciitilde{}', ' ': '~',
  })[char] ?? slash + char)
}

export interface TableGrid { rows: string[][]; header: boolean; alignment: string }
export interface TableSource extends TableGrid, Span { lineEnding: string }

export function readDelimited(text: string, separator = text.includes('\t') ? '\t' : ',') {
  const cleaned = text.replace(/^\uFEFF/, '')
  const rows: string[][] = []
  let row: string[] = [], cell = '', quoted = false
  for (let cursor = 0; cursor < cleaned.length; cursor++) {
    const char = cleaned[cursor]
    if (char === '"' && (quoted || !cell)) {
      if (quoted && cleaned[cursor + 1] === '"') { cell += '"'; cursor++ }
      else quoted = !quoted
    } else if (!quoted && char === separator) {
      row.push(cell)
      cell = ''
    } else if (!quoted && (char === '\r' || char === '\n')) {
      if (char === '\r' && cleaned[cursor + 1] === '\n') cursor++
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else cell += char
  }
  if (cell || row.length) rows.push([...row, cell])
  if (quoted || rows.length < 1 || rows.length > 200) return undefined
  const width = Math.max(...rows.map(item => item.length))
  if (width > 30 || width === 1 && rows.length === 1) return undefined
  return rows.map(item => Array.from({ length: width }, (_, index) => item[index] || ''))
}

export function asGrid(text: string, separator?: string): TableGrid | undefined {
  const rows = readDelimited(text, separator)
  if (!rows) return undefined
  return { rows: rows.map(row => row.map(cell => latexText(cell.trim().replace(/\r?\n/g, ' ')))),
    header: true, alignment: rows[0].map((_, index) =>
      rows.slice(1).length && rows.slice(1).every(row => /^[-+]?[\d.,]+%?$/.test(row[index].trim())) ? 'r' : 'l').join('') }
}

export function tableLatex(grid: TableGrid, newline = '\n', framed = false) {
  const columns = grid.alignment.length
  const widths = Array.from({ length: columns }, (_, column) => Math.max(0, ...grid.rows.map(row => row[column]?.length || 0)))
  const lines = grid.rows.flatMap((row, index) => {
    const body = Array.from({ length: columns }, (_, column) => (row[column] || '').padEnd(widths[column])).join(' & ').trimEnd()
    return ['  ' + body + ' ' + slash.repeat(2), ...(grid.header && index === 0 && grid.rows.length > 1 ? ['  \\midrule'] : [])]
  })
  const table = [`\\begin{tabular}{${grid.alignment}}`, '  \\toprule', ...lines, '  \\bottomrule', '\\end{tabular}']
  return (framed ? ['\\begin{table}[htbp]', '  \\centering', ...table.map(line => '  ' + line),
    '  \\caption{Caption}', '\\end{table}', ''] : table).join(newline)
}

function cellParts(text: string) {
  const row: string[] = []
  let depth = 0, from = 0
  for (let i = 0; i < text.length; i++) {
    const token = text[i]
    if (token === slash) i++
    else if (token === '{') depth++
    else if (token === '}') depth--
    else if (token === '&' && depth === 0) { row.push(text.slice(from, i)); from = i + 1 }
  }
  row.push(text.slice(from))
  return row
}

export function findTable(source: string, offset: number): TableSource | undefined {
  const env = pairedEnvironments(commandsIn(source)).filter(item => item.name === 'tabular' && item.from <= offset && item.to >= offset).at(0)
  if (!env) return undefined
  let at = env.body.from
  while (/\s/.test(source[at] || 'x')) at++
  const alignment = groupAt(source, at)
  if (!alignment || !/^[lcr]+$/.test(alignment.value)) throw Error('The grid supports plain l, c, and r columns.')
  const body = source.slice(alignment.end, env.body.to)
  if (/(?<!\\)%|\\(?:multicolumn|multirow|begin|end|cline|cmidrule|hline|specialrule)\b|\\\\\s*\[/.test(body))
    throw Error('This table uses formatting that needs the source editor.')
  const header = /\\midrule\b/.test(body)
  const plain = body.replace(/\\(?:toprule|midrule|bottomrule)\b/g, '')
  const rows: string[][] = []
  let depth = 0, start = 0
  for (let index = 0; index < plain.length; index++) {
    if (plain[index] === slash) {
      if (plain[index + 1] === slash && depth === 0) {
        rows.push(cellParts(plain.slice(start, index)).map(cell => cell.trim()))
        start = index + 2
      }
      index++
    } else if (plain[index] === '{') depth++
    else if (plain[index] === '}') depth--
  }
  if (plain.slice(start).trim()) rows.push(cellParts(plain.slice(start)).map(cell => cell.trim()))
  if (!rows.length || rows.some(row => row.length !== alignment.value.length) || rows.length > 200)
    throw Error('The table must have the same number of cells in every row.')
  return { from: env.from, to: env.to, rows, header, alignment: alignment.value,
    lineEnding: source.includes('\r\n') ? '\r\n' : '\n' }
}

export function alignBlock(text: string, position: number): { span: Span; text: string; cursor: number } | undefined {
  const blocks = /\\begin\{(tabular\*?|align\*?|aligned|array)\}(?:\{[^\r\n]*?\}){0,2}[^\S\r\n]*\r?\n|\\end\{(tabular\*?|align\*?|aligned|array)\}/g
  let start = -1, env = '', end = text.length
  for (const match of text.matchAll(blocks)) {
    if (match.index! > position) {
      if (match[2] === env) end = match.index!
      break
    }
    if (match[1]) { env = match[1]; start = match.index! + match[0].length }
    else if (match[2] === env) start = -1
  }
  if (start < 0 || position < start || end - start > 24000) return
  const newline = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.slice(start, end).split(newline)
  const rows = lines.map(line => /(?<!\\)%/.test(line) ? [line] : cellParts(line))
  const widths: number[] = []
  for (const cells of rows) if (cells.length > 1)
    cells.slice(0, -1).forEach((value, i) => { widths[i] = Math.max(widths[i] || 0, i === 0 ? value.trimEnd().length : value.trim().length) })
  if (!widths.length) return
  const formatted = rows.map(cells => cells.length === 1 ? cells[0] :
    cells.map((value, i) => i === cells.length - 1 ? value.trimStart() :
      (i === 0 ? value.trimEnd() : value.trim()).padEnd(widths[i] || 0)).join(' & '))
  let oldOffset = start, newOffset = start, cursor = position
  for (const [index, raw] of lines.entries()) {
    if (position <= oldOffset + raw.length) {
      const prefix = raw.slice(0, position - oldOffset)
      const part = cellParts(prefix).length - 1
      if (part > 0) {
        const boundary = (line: string) => cellParts(line).slice(0, part).reduce((sum, item) => sum + item.length + 1, 0)
        const within = prefix.length - boundary(raw)
        const padding = cellParts(raw)[part].match(/^\s*/)?.[0].length ?? 0
        cursor = newOffset + boundary(formatted[index]) + Math.max(1, within - padding + 1)
        cursor = Math.min(newOffset + formatted[index].length, cursor)
      } else cursor = newOffset + Math.min(prefix.length, formatted[index].length)
      break
    }
    oldOffset += raw.length + newline.length
    newOffset += formatted[index].length + newline.length
  }
  return { span: { from: start, to: end }, text: formatted.join(newline), cursor }
}

export function mathContext(text: string, position: number) {
  const source = text.slice(0, position)
  const line = source.slice(source.lastIndexOf('\n') + 1)
  if (/(?<!\\)%/.test(line)) return false
  if ([...line.matchAll(/(?<!\\)\$/g)].length % 2 === 1) return true
  const delimiters = [...source.matchAll(/\\[\[\]()]|(?<!\\)\$\$|\\(?:begin|end)\{(?:align|gather|equation|multline|aligned|cases|array)\*?\}/g)]
  const last = delimiters.at(-1)?.[0]
  return last === '\\[' || last === '\\(' || last?.startsWith('\\begin') ||
    last === '$$' && delimiters.filter(item => item[0] === '$$').length % 2 === 1
}

const mathGlyphs: Record<string, string> = {
  'π': '\\pi', 'θ': '\\theta', 'α': '\\alpha', 'β': '\\beta', 'γ': '\\gamma', 'λ': '\\lambda', 'μ': '\\mu',
  'σ': '\\sigma', '∞': '\\infty', '∑': '\\sum', '∫': '\\int', '∂': '\\partial', '×': '\\times',
  '⋅': '\\cdot', '·': '\\cdot', '≤': '\\leq', '≥': '\\geq', '≠': '\\ne', '±': '\\pm',
  '→': '\\to', '−': '-', '∈': '\\in', '≈': '\\approx', '⁢': '', ' ': '\\,',
}

export function mathML(element: Element): string {
  const children = [...element.children]
  const part = (index: number) => children[index] ? mathML(children[index]) : ''
  const all = () => children.map(mathML).join(' ')
  switch (element.localName.toLowerCase()) {
    case 'semantics': return part(0)
    case 'annotation': case 'annotation-xml': return ''
    case 'mi': case 'mn': case 'mo': return [...(element.textContent?.trim() || '')].map(char => mathGlyphs[char] ?? char).join('')
    case 'mtext': return `\\text{${latexText(element.textContent || '')}}`
    case 'mfrac': return `\\frac{${part(0)}}{${part(1)}}`
    case 'msqrt': return `\\sqrt{${all()}}`
    case 'mroot': return `\\sqrt[${part(1)}]{${part(0)}}`
    case 'msub': return `{${part(0)}}_{${part(1)}}`
    case 'msup': return `{${part(0)}}^{${part(1)}}`
    case 'msubsup': return `{${part(0)}}_{${part(1)}}^{${part(2)}}`
    case 'munder': return `\\underset{${part(1)}}{${part(0)}}`
    case 'mover': return `\\overset{${part(1)}}{${part(0)}}`
    case 'munderover': return `\\overset{${part(2)}}{\\underset{${part(1)}}{${part(0)}}}`
    case 'mfenced': return (element.getAttribute('open') ?? '(') + children.map(mathML).join(element.getAttribute('separators') || ',') + (element.getAttribute('close') ?? ')')
    case 'mtable': return '\\begin{matrix}' + children.map(mathML).join(' \\\\ ') + '\\end{matrix}'
    case 'mtr': case 'mlabeledtr': return children.map(mathML).join(' & ')
    default: return all()
  }
}

function officeMath(node: Element): string {
  const name = node.localName.split(':').at(-1)?.toLowerCase()
  const children = [...node.children]
  const part = (tag: string) => children.find(item => item.localName.split(':').at(-1)?.toLowerCase() === tag)
  const value = (tag: string) => { const child = part(tag); return child ? officeMath(child) : '' }
  const combine = () => children.map(officeMath).join('')
  switch (name) {
    case 't': return [...(node.textContent || '')].map(char => mathGlyphs[char] ?? char).join('')
    case 'f': return `\\frac{${value('num')}}{${value('den')}}`
    case 'ssub': return `{${value('e')}}_{${value('sub')}}`
    case 'ssup': return `{${value('e')}}^{${value('sup')}}`
    case 'ssubsup': return `{${value('e')}}_{${value('sub')}}^{${value('sup')}}`
    case 'rad': return `\\sqrt${value('deg') ? '[' + value('deg') + ']' : ''}{${value('e')}}`
    case 'd': return '(' + value('e') + ')'
    case 'rpr': case 'fpr': case 'radpr': case 'dpr': return ''
    default: return combine()
  }
}

export function richToLatex(html: string): { text: string; booktabs: boolean } | undefined {
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  if (!parsed.body.firstChild) return
  let booktabs = false
  const walk = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return latexText(node.textContent || '')
    if (!(node instanceof Element)) return ''
    const content = () => [...node.childNodes].map(walk).join('')
    const type = node.localName.toLowerCase()
    if (/^(?:m:)?omath$/.test(type)) return '$' + officeMath(node) + '$'
    if (/^h[1-6]$/.test(type)) return `\\${['section','subsection','subsubsection','paragraph','subparagraph'][Math.min(4, Number(type[1]) - 1)]}{${content().trim()}}\n\n`
    switch (type) {
      case 'script': case 'style': case 'head': return ''
      case 'math': return node.getAttribute('display') === 'block' ? `\\[\n${mathML(node)}\n\\]\n` : '$' + mathML(node) + '$'
      case 'p': case 'div': case 'blockquote': return content().trim() + '\n\n'
      case 'b': case 'strong': return `\\textbf{${content()}}`
      case 'i': case 'em': return `\\emph{${content()}}`
      case 'u': return `\\underline{${content()}}`
      case 'code': return `\\texttt{${content()}}`
      case 'sup': return `\\textsuperscript{${content()}}`
      case 'sub': return `\\textsubscript{${content()}}`
      case 'br': return '\n'
      case 'ul': case 'ol': {
        const env = type === 'ul' ? 'itemize' : 'enumerate'
        return `\\begin{${env}}\n${[...node.children].filter(child => child.localName === 'li').map(child => '  \\item ' + walk(child).trim()).join('\n')}\n\\end{${env}}\n\n`
      }
      case 'a': {
        const href = node.getAttribute('href') || ''
        return /^https?:\/\/[^\s{}\\]+$/.test(href) ? `\\href{${href.replace(/%/g, '\\%')}}{${content()}}` : content()
      }
      case 'table': {
        const rows = [...node.querySelectorAll('tr')].map(tr => [...tr.children].filter(cell => /^(td|th)$/.test(cell.localName))
          .map(cell => walk(cell).trim().replace(/\s*\n\s*/g, ' '))).filter(row => row.length)
        if (!rows.length) return ''
        const size = Math.max(...rows.map(row => row.length))
        booktabs = true
        return '\n' + tableLatex({ rows, alignment: 'l'.repeat(size), header: !!node.querySelector('th') }) + '\n'
      }
      default: return content()
    }
  }
  const text = [...parsed.body.childNodes].map(walk).join('').trim()
  return text ? { text, booktabs } : undefined
}

export function pasteContents(clip: DataTransfer, force = false): { image?: File; text?: string; booktabs?: boolean } | undefined {
  const image = [...clip.items].find(item => item.kind === 'file' && item.type.startsWith('image/'))?.getAsFile()
  if (image) return { image }
  const html = clip.getData('text/html')
  const plain = clip.getData('text/plain')
  const math = clip.getData('application/mathml+xml') || (/^\s*<math\b/.test(plain) ? plain : '')
  if (math) return richToLatex(math)
  const csv = clip.getData('text/csv')
  if (csv || !html && plain.includes('\t') && /[\r\n]/.test(plain)) {
    const grid = asGrid(csv || plain, csv ? ',' : '\t')
    if (grid) return { text: tableLatex(grid, '\n', true), booktabs: true }
  }
  if (html && (force || /<(?:math|table)\b|\bmso-|urn:schemas-microsoft-com/i.test(html))) return richToLatex(html)
  const csvShape = plain.trim().split(/\r?\n/).slice(0, 20)
  const header = csvShape[0]?.split(',')
  const likelyCsv = !html && csvShape.length > 1 && header?.length > 1 && header.every(cell => /^\s*[\w .-]+\s*$/.test(cell))
    && csvShape.every(row => row.split(',').length === header.length)
  if ((force || likelyCsv) && plain.includes(',') && /\r?\n/.test(plain)) {
    const grid = asGrid(plain, ',')
    if (grid) return { text: tableLatex(grid, '\n', true), booktabs: true }
  }
  return undefined
}

export async function clipboardPng(file: File): Promise<number[]> {
  const convert = async () => {
    const bitmap = await createImageBitmap(file)
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const context = canvas.getContext('2d')
    if (!context) { bitmap.close(); throw Error('Could not decode the clipboard image.') }
    context.drawImage(bitmap, 0, 0)
    bitmap.close()
    return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(Error('Could not encode the image.')), 'image/png'))
  }
  const png = file.type === 'image/png' ? file : await convert()
  if (png.size > 16 * 1024 * 1024) throw Error('The clipboard image exceeds 16 MiB.')
  return Array.from(new Uint8Array(await png.arrayBuffer()))
}
