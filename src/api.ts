import { invoke } from '@tauri-apps/api/core'
import { open, save } from '@tauri-apps/plugin-dialog'

export interface Entry { path: string; kind: 'text' | 'dir' | 'asset' | 'link'; bytes: number; modified: string }
export interface TextFile { text: string; revision: string }
export interface IndexedFile extends TextFile { path: string }
export interface Recent { name: string; path: string }
export interface Project {
  id: string; name: string; path: string; files: Entry[]; settings: Settings; recent: Recent[]
}
export interface Settings {
  main: string; engine: string; autoCompile: boolean; haltOnError: boolean; shellEscape: boolean; draft: boolean
  snapshots: boolean; focusIncludes: boolean; pageTarget: number; sectionWordTarget: number
  bibliographyDirectory: string; lintChktex: boolean; lintLanguage: boolean; language: string; languageToolDirectory: string
  figureRecipes: Record<string, FigureRecipe>
}
export interface FigureRecipe { script: string; args: string[] }
export interface BuildOptions { profile?: 'draft' | 'final'; include?: string; snapshots?: boolean }
export interface ToolResult { ok: boolean; output: string }
export interface DiagramPoint { name: string; x: number; y: number }
export interface Fragment { token: string; points: DiagramPoint[]; lower?: [number, number]; upper?: [number, number]; units?: [number, number] }
export interface LanguageMatch { offset: number; length: number; message: string; rule?: { id: string } }
export interface Overfull { path: string; line: number; end: number; excess: number }

export interface BuildIssue {
  severity: 'error' | 'warning' | 'info'; message: string; path?: string; line?: number
}
export interface Build {
  ok: boolean; cancelled: boolean; elapsedMs: number; log: string
  diagnostics: BuildIssue[]; preview?: string; outputs: string[]
  cacheKey: string; runner: 'latexmk' | 'tenkana' | 'latexmk-fallback'; include?: string; overfull: Overfull[]
}
export interface Template { id: string; name: string; source: 'zip' | 'project'; timestamp: number; settings?: Settings }
export interface Snapshot { id: string; timestamp: number; label: string; files: Record<string, string> }
export interface PdfLocation { page: number; x: number; y: number; width: number; height: number }
export interface SourceLocation { path: string; line: number; column: number }

export const api = {
  startup: () => invoke<Project>('startup'),
  open: (path: string) => invoke<Project>('open_project', { path }),
  create: (path: string, template: string) => invoke<Project>('new_project', { path, template }),
  import: (archive: string, destination: string) => invoke<Project>('import_project', { archive, destination }),
  export: (id: string, destination: string) => invoke<void>('export_project', { id, destination }),
  list: (id: string) => invoke<Entry[]>('list_files', { id }),
  index: (id: string) => invoke<{ files: IndexedFile[]; truncated: boolean }>('source_index', { id }),
  read: (id: string, path: string) => invoke<TextFile>('read_text', { id, path }),
  save: (id: string, path: string, text: string, revision: string) =>
    invoke<string>('save_text', { id, edit: { path, text, revision } }),
  add: (id: string, path: string, directory: boolean) => invoke<void>('create_entry', { id, path, directory }),
  move: (id: string, from: string, to: string) => invoke<void>('rename_entry', { id, from, to }),
  trash: (id: string, path: string) => invoke<string>('trash_entry', { id, path }),
  restore: (id: string, path: string, ticket: string) => invoke<void>('restore_entry', { id, path, ticket }),
  importFiles: (id: string, files: string[], directory: string) =>
    invoke<string[]>('import_files', { id, files, directory }),
  asset: (id: string, path: string) => invoke<ArrayBuffer>('read_asset', { id, path }),
  settings: (id: string, settings: Settings) => invoke<Settings>('save_settings', { id, settings }),
  compile: (id: string, clean = false, options?: BuildOptions) => invoke<Build>('compile', { id, clean, options }),
  cancel: (id: string) => invoke<void>('cancel_compile', { id }),
  pdf: (id: string, token: string) => invoke<ArrayBuffer>('preview_pdf', { id, token }),
  exportPdf: (id: string, token: string, destination: string) =>
    invoke<void>('export_pdf', { id, token, destination }),
  exportOutput: (id: string, name: string, destination: string, cacheKey?: string) =>
    invoke<void>('export_output', { id, name, destination, cacheKey }),
  forward: (id: string, token: string, source: string, line: number, column: number) =>
    invoke<PdfLocation>('sync_forward', { id, token, source, line, column }),
  backward: (id: string, token: string, page: number, x: number, y: number) =>
    invoke<SourceLocation>('sync_backward', { id, token, page, x, y }),
  checkpoint: (id: string, label = '') => invoke<Snapshot[]>('checkpoint', { id, label }),
  history: (id: string) => invoke<Snapshot[]>('history_list', { id }),
  version: (id: string, snapshot: string, path: string) => invoke<string>('history_file', { id, snapshot, path }),
  templates: () => invoke<Template[]>('template_list'),
  saveTemplate: (id: string, name: string) => invoke<Template>('template_save', { id, name }),
  importTemplate: (archive: string, name: string) => invoke<Template>('template_import', { archive, name }),
  applyTemplate: (id: string, template: string, path: string) => invoke<void>('template_apply', { id, template, path }),
  removeTemplate: (template: string) => invoke<void>('template_remove', { template }),
  watch: (id: string) => invoke<void>('watch_project', { id }),
  saveBatch: (id: string, edits: IndexedFile[]) => invoke<Record<string, string>>('save_batch', { id, edits }),
  saveFigure: (id: string, bytes: number[]) => invoke<string>('save_figure', { id, bytes }),
  openReferencePdf: (id: string, candidates: string[]) => invoke<void>('open_reference_pdf', { id, candidates }),
  regenerateFigure: (id: string, path: string) => invoke<ToolResult>('regenerate_figure', { id, path }),
  chktex: (id: string, path: string, source: string) => invoke<ToolResult>('chktex', { id, path, source }),
  languageTool: (id: string, text: string, language: string) => invoke<{ matches: LanguageMatch[] }>('language_tool', { id, text, language }),
  fragment: (id: string, preamble: string, body: string, names: string[] = []) =>
    invoke<Fragment>('render_fragment', { id, preamble, body, names }),
  fragmentPdf: (id: string, token: string) => invoke<ArrayBuffer>('fragment_pdf', { id, token }),
  chooseDirectory: (title: string) => open({ title, directory: true, multiple: false }),
  chooseFiles: (title: string) => open({ title, multiple: true }),
  chooseZip: (title = 'Import ZIP project') => open({ title, filters: [{ name: 'ZIP archive', extensions: ['zip'] }] }),
  chooseDestination: (title: string, defaultPath: string, extensions?: string[]) =>
    save({ title, defaultPath, filters: extensions?.length ? [{ name: extensions[0].toUpperCase(), extensions }] : undefined }),
}

export const basename = (path: string) => path.split('/').at(-1) || path
export const dirname = (path: string) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
export const stem = (path: string) => basename(path).replace(/\.[^.]*$/, '')
export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!)
