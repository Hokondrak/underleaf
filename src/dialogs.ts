import { escapeHtml } from './api'
import { icon } from './icons'
import { $, button } from './ui'

const modal = () => $<HTMLDialogElement>('#modal')

export function dialog(title: string, content: string, wide = false) {
  const view = modal()
  if (view.open) view.close()
  view.classList.toggle('wide', wide)
  view.innerHTML = `<div class="modal-heading"><h2>${escapeHtml(title)}</h2>${button('dismiss-modal', 'Close dialog', 'x')}</div>
    <div class="modal-body">${content}</div>`
  view.setAttribute('aria-label', title)
  view.querySelector('[data-action="dismiss-modal"]')?.addEventListener('click', () => view.close())
  view.showModal()
  return view
}

export function form(
  title: string, fields: string, submit: string,
  options: { wide?: boolean; danger?: boolean; mount?: (view: HTMLDialogElement) => void } = {},
): Promise<FormData | undefined> {
  const view = dialog(title, `<form>${fields}<div class="modal-actions">
    <button class="secondary" type="button" data-dismiss>Cancel</button>
    <button class="${options.danger ? 'danger' : 'primary'}" type="submit">${escapeHtml(submit)}</button>
    </div></form>`, options.wide)
  options.mount?.(view)
  const form = $<HTMLFormElement>('form', view)
  return new Promise(resolve => {
    const finish = (result?: FormData) => {
      view.removeEventListener('close', onClose)
      resolve(result)
    }
    const onClose = () => { if (!view.open) finish() }
    form.addEventListener('submit', event => {
      event.preventDefault()
      const result = new FormData(form)
      view.close()
      finish(result)
    })
    view.querySelector('[data-dismiss]')?.addEventListener('click', () => { view.close(); finish() })
    view.addEventListener('close', onClose)

    const focus = view.querySelector<HTMLInputElement | HTMLTextAreaElement>('input:not([type=checkbox]), textarea')
    if (focus) { focus.focus(); focus.select() }
  })
}

export const field = (label: string, name: string, value = '', type = 'text', extra = '') =>
  `<label class="field">${escapeHtml(label)}<input name="${name}" type="${type}" value="${escapeHtml(value)}" ${extra}></label>`

export const toggle = (label: string, name: string, checked: boolean) =>
  `<label class="field-row"><span>${escapeHtml(label)}</span><input type="checkbox" name="${name}" ${checked ? 'checked' : ''}></label>`

export const select = (label: string, name: string, values: [string, string][], chosen = '') =>
  `<label class="field">${escapeHtml(label)}<select name="${name}">${values.map(([value, name]) =>
    `<option value="${escapeHtml(value)}" ${value === chosen ? 'selected' : ''}>${escapeHtml(name)}</option>`).join('')}</select></label>`

export async function confirm(title: string, message: string, submit: string, danger = false) {
  return !!await form(title, `<p>${escapeHtml(message)}</p>`, submit, { danger })
}

export function toast(message: string, error = false, action?: { label: string; run: () => void }) {
  const node = document.createElement('div')
  node.className = 'toast' + (error ? ' error' : '')
  node.innerHTML = `${icon(error ? 'circle-alert' : 'circle-check', 16)}<span>${escapeHtml(message)}</span>
    ${action ? `<button type="button" class="toast-action">${escapeHtml(action.label)}</button>` : ''}
    ${button('dismiss-toast', 'Dismiss message', 'x')}`
  node.querySelector('[data-action="dismiss-toast"]')?.addEventListener('click', () => node.remove())
  node.querySelector('.toast-action')?.addEventListener('click', () => { node.remove(); action?.run() })
  $('#toasts').append(node)
  setTimeout(() => node.remove(), action || error ? 14000 : 5500)
}

export function quickOpen<T>(title: string, placeholder: string, items: T[],
  label: (item: T) => string, detail: (item: T) => string, pick: (item: T) => void) {
  const view = dialog(title, `<input type="search" aria-label="${escapeHtml(placeholder)}" placeholder="${escapeHtml(placeholder)}" style="width:100%">
    <div class="quick-list"></div>`)
  const input = $<HTMLInputElement>('input', view)
  const list = $('.quick-list', view)
  let filtered: T[] = [], selected = 0
  const draw = () => {
    list.innerHTML = filtered.map((item, index) => `<button type="button" class="quick-item ${index === selected ? 'chosen' : ''}" data-quick="${index}">
      ${icon('file-text', 15)}<span>${escapeHtml(label(item))}</span><small>${escapeHtml(detail(item))}</small></button>`).join('') ||
      '<p>No matching files.</p>'
  }
  const filter = () => {
    const terms = input.value.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean)
    const score = (text: string, term: string) => {
      const exact = text.indexOf(term)
      if (exact >= 0) return 80 - Math.min(exact, 60) + (text === term ? 60 : 0)
      let at = 0, first = -1, last = -1
      for (const letter of term) {
        const match = text.indexOf(letter, at)
        if (match < 0) return -1
        if (first < 0) first = match
        last = match
        at = match + 1
      }
      return Math.max(1, 21 - (last - first - term.length + 1) - first)
    }
    const scored = items.map(item => {
      const title = label(item).toLocaleLowerCase(), subtitle = detail(item).toLocaleLowerCase()
      const ranks = terms.map(term => Math.max(score(title, term), score(subtitle, term) - 14))
      return { item, score: ranks.some(rank => rank < 0) ? -1 : ranks.reduce((sum, rank) => sum + rank, 0) }
    })
    filtered = scored.filter(item => item.score >= 0).sort((a, b) => b.score - a.score).slice(0, 100).map(row => row.item)
    selected = 0
    draw()
  }

  const choose = (index: number) => {
    const item = filtered[index]
    if (item === undefined) return
    view.close()
    pick(item)
  }
  list.onclick = event => {
    const target = (event.target as HTMLElement).closest<HTMLElement>('[data-quick]')
    if (target) choose(Number(target.dataset.quick))
  }
  input.addEventListener('input', filter)
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter') { choose(selected); event.preventDefault() }
    if (['ArrowDown', 'ArrowUp'].includes(event.key) && filtered.length) {
      selected = (selected + (event.key === 'ArrowDown' ? 1 : -1) + filtered.length) % filtered.length
      draw()
      list.querySelector('.chosen')?.scrollIntoView({ block: 'nearest' })
      event.preventDefault()
    }
  })
  filter()
  input.focus()
}
