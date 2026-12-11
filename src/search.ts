import type { IndexedFile } from './api'

export interface Criteria { query: string; regex: boolean; caseSensitive: boolean; wholeWord: boolean }
export interface Match { path: string; line: number; column: number; text: string; length: number }
export interface SearchResult { matches: Match[]; count: number; capped: boolean }

export function matcher(criteria: Criteria) {
  let needle = criteria.regex ? criteria.query : criteria.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (criteria.wholeWord) needle = `(?<![\\p{L}\\p{N}_])(?:${needle})(?![\\p{L}\\p{N}_])`
  return new RegExp(needle, criteria.caseSensitive ? 'gmu' : 'gimu')
}

export function gather(files: IndexedFile[], criteria: Criteria): SearchResult {
  const expression = matcher(criteria)
  const matches: Match[] = []
  let count = 0
  for (const file of files) {
    let line = 1, start = 0, end = file.text.indexOf('\n')
    for (const match of file.text.matchAll(expression)) {
      count++
      if (matches.length >= 1000) continue
      const position = match.index!
      while (end !== -1 && end < position) {
        start = end + 1
        end = file.text.indexOf('\n', start)
        line++
      }
      matches.push({ path: file.path, line, column: position - start + 1,
        text: file.text.slice(start, end === -1 ? undefined : end).replace(/\r$/, ''), length: match[0].length })
    }
  }
  return { matches, count, capped: count > matches.length }
}

export function changes(files: IndexedFile[], criteria: Criteria, replacement: string) {
  const expression = matcher(criteria)
  return files.flatMap(file => {
    const text = criteria.regex ? file.text.replace(expression, replacement) : file.text.replace(expression, () => replacement)
    return text === file.text ? [] : [{ ...file, text }]
  })
}
