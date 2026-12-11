# Underleaf implementation plan

## Goal

Build a desktop LaTeX workspace that can replace the everyday Overleaf
editing loop for a single author working with files on their own computer.
Treat useful parity as tasks an author can complete, including with an
existing multi-file document. The percentage is a target, since usage weights
and a definitive list of comparable features are unspecified.

| Area | Local implementation | Acceptance |
| --- | --- | --- |
| Projects | Open folders, import and export ZIP projects, save or import reusable ZIP templates, apply templates to new or existing projects, manage files and folders | Edit a project in place, recreate it from a template, and move a portable copy between machines |
| Source editing | LaTeX and BibTeX highlighting, per-tab undo, snippets, structure checks, spelling, shortcuts, outline, labels, citations, file navigation | Find and edit related sections and use a bibliography without leaving the editor |
| Prose editing | Edit supported body text, headings and formatting in a visual mode, preserve unfamiliar TeX as source blocks | Round-trip a mixed document and make changes to prose without altering protected TeX |
| Search | File find and replace, project-wide literal or regex search and replace, quick file switcher | Find a term in a different file and apply a confirmed batch replacement |
| Compilation | Local latexmk with pdfLaTeX, XeLaTeX and LuaLaTeX, root-file selection, automatic rebuild, clean build, stop on first error, and cancellable builds | Compile a multi-file bibliography project and follow a compiler error back to its line |
| PDF | Embedded selectable pages, zoom, search, PDF export, two-way SyncTeX | Jump from an included source file to its PDF location and back |
| History | Automatic text checkpoints, named project checkpoints, file diff and restore | Recover an older revision after another edit |
| Desktop | Rust/Tauri backend, bundled interface, OS file dialogs and local settings | Launch and compile from an installed Linux application |

Implement the project and compiler services first, then connect source editing
and the PDF loop. Add document navigation, history, and visual editing once the
core loop is working. Verify representative projects and record the coverage
and limitations in the README.

Baseline references: [Overleaf editor](https://docs.overleaf.com/getting-started/how-do-i-use-overleaf/redesigned-overleaf-editor),
[project search](https://docs.overleaf.com/navigating-in-the-editor/searching-within-a-project),
[compilation](https://docs.overleaf.com/getting-started/recompiling-your-project),
[SyncTeX](https://docs.overleaf.com/navigating-in-the-editor/working-with-the-pdf-viewer/moving-between-the-editor-and-pdf),
[history](https://docs.overleaf.com/writing-and-editing/history-and-versioning).

## Manuscript upgrade

| Area | Work | Acceptance |
| --- | --- | --- |
| Source index | Index citations, labels, macros, sections, figures, tasks, and terms from project files | Jump, rename, and check across a multi-file project while excluding comments and verbatim |
| Authoring | Add math snippets, alignment, editable table grids, Word and MathML paste, and image import from the clipboard | Inspect generated LaTeX and undo generated edits in the source editor |
| Preview | Use SyncTeX for reference thumbnails, PDF diagnostics, float links, and PDF-to-source selection; compile fragments with the project preamble | Locate content in a built PDF and preview project-defined commands without changing the manuscript |
| Build | Watch folders, add cursor-scoped includes and parallel build profiles; wrap eligible builds in Tenkana | Keep final builds separate from partial previews and preserve the ordinary latexmk path |
| Local tools | Run configured figure recipes on demand, cache TikZ previews by inputs, and integrate local grammar and TeX linting | Reuse unchanged output and trace lint, node, and build results back to source |

Tenkana snapshots the preamble and selected later checkpoints. The last safe
checkpoint can precede the edited page. SyncTeX maps typeset positions back
to source locations, which can span an entire line or macro invocation.
