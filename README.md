# Underleaf

Underleaf is an offline LaTeX desktop editor for Linux. It opens ordinary
project folders, edits files in place, and calls the TeX distribution already
installed on your computer. The desktop host, project operations, compiler
runner, SyncTeX, and history are written in Rust. The embedded interface uses
CodeMirror, ProseMirror, and PDF.js.

## Install

On Debian or Ubuntu, install the `Underleaf_0.1.0_amd64.deb` package and TeX Live.
These packages cover the included examples and the three available compilers.

```sh
sudo apt install latexmk texlive-latex-extra texlive-fonts-recommended texlive-xetex texlive-luatex biber
sudo apt install ./Underleaf_0.1.0_amd64.deb
```

Open **Underleaf** from the app launcher, or run `underleaf`. It opens the
bundled example, **The Shape of Type**, on first launch. Use the project menu
to open an existing folder, import an Overleaf ZIP, or start a project from a
template. Set the main document and compiler in **Settings**.

## Templates

Open **Project → Templates** to import a ZIP into the library or save a copy
of the current project. Saved templates appear in the **New project**
template picker. From the library, use **New project** to make a standalone
copy, or use the folder button to add the template to a new subfolder of
the open project. The template and its copies can be edited independently.
Saved templates carry the selected main document and compiler. Imported
ZIP templates use automatic main-document detection.

## Editing workflows

| Task | Underleaf |
| --- | --- |
| Organize a project | Create, move, import, and trash files and folders. Drag files from the desktop to import them. Export the project as a ZIP. |
| Edit LaTeX | Open multiple tabs with independent undo, syntax highlighting, folding, structure checks, and optional English spelling. Use the toolbar for formatting, tables, symbols, and figures. |
| Navigate | Use the file outline, quick open, go to line, or Ctrl-click on a citation, cross-reference, or included filename. Completions use local commands, labels, and bibliography keys. |
| Edit prose visually | Edit supported paragraphs and headings with bold, italics, and inline math. Use **Edit source** on protected TeX blocks. |
| Find and replace | Search one file or the whole project with case, whole-word, or regex options. Project replacement creates a checkpoint first. |
| Build | Run pdfLaTeX, XeLaTeX, or LuaLaTeX through latexmk, including BibTeX and Biber when installed. Use automatic compilation, clean builds, draft builds that skip graphics, stop on first error, and cancellable builds. Click a file-backed problem to jump to its line. |
| Work with the PDF | Select and search text, use bookmarks and internal links, change zoom and page, and export the PDF. Use **Ctrl+Alt+J** for source to PDF or double-click the PDF to go back to source. |
| Recover revisions | Name checkpoints, inspect line diffs, and restore an individual file. Automatic text checkpoints also run after edits settle. |

**Ctrl+P** opens a file, **Ctrl+Enter** compiles, and **Ctrl+Shift+F** searches
the project. The question-mark button lists the other shortcuts.

## Local behavior and scope

- Existing UTF-8 files stay in the project directory. Underleaf detects changes
  from other editors and asks which version to keep when an unsaved edit
  conflicts with disk.
- Build output, settings, and text checkpoints live in the app data directory
  (typically `~/.local/share/local.underleaf.latex`). The most recent 120
  automatic checkpoints and all named checkpoints are retained per project.
  The project trash lives in the project's `.underleaf-trash` folder.
- LaTeX runs with the installed engine and packages. TeX shell escape can be
  enabled per project for documents that need it. Underleaf invokes latexmk
  without loading project or user `latexmkrc` scripts.
- Visual mode handles a subset of LaTeX. Lists, tables, custom macros, and
  complex environments remain editable through their source. History covers
  editable text files. Images and other binary assets travel with the project ZIP.
- Source editing supports files up to 4 MiB each. Project search, completion
  indexing, and text snapshots share a 48 MiB index budget.
- The package targets Linux amd64. Other operating systems have not been tested.

See [PLAN.md](PLAN.md) for the editing-parity target and acceptance criteria.

## Build from source

You need a current Rust toolchain, Node.js 22, TeX Live, and the
[Tauri Linux prerequisites](https://v2.tauri.app/start/prerequisites/#linux).
On Debian or Ubuntu, the development dependencies can be installed with:

```sh
sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev
npm ci
npm run desktop
```

Run `npm run build` for the frontend production build and `npm run package`
for the desktop executable and Debian package in `src-tauri/target/release`.

## Credits

[Hokondrak](https://github.com/Hokondrak) conceived Underleaf and shaped its
local LaTeX editing and manuscript workflows.
