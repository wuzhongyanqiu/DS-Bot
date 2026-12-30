import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { call } from './api.js'
import { t } from './i18n.js'
import { chatLinks, imageType } from '../shared/chat-files.js'

async function requestFile(sessionId, ref, signal) {
  const chunks = []
  let offset = 0
  let hash
  for (;;) {
    const part = await call('chat-file', { sessionId, ...ref, offset, hash }, signal)
    if (hash && hash !== part.hash) throw new Error('Changed attachment')
    hash = part.hash
    const bytes = Uint8Array.from(atob(part.data), c => c.charCodeAt(0))
    chunks.push(bytes)
    offset += bytes.byteLength
    if (part.next === null) {
      if (offset !== part.size) throw new Error('Incomplete attachment')
      const picture = /^image\/(png|jpeg|gif|webp)$/.test(part.mime)
      const blob = new Blob(chunks, { type: picture ? part.mime : 'application/octet-stream' })
      const text = /\.(md|markdown|txt|csv|tsv|html?|json|svg)$/i.test(part.name) ? await blob.slice(0, 200000).text() : null
      return { blob, name: part.name, picture, text }
    }
    if (part.next !== offset || !bytes.length) throw new Error('Incomplete attachment')
  }
}

// Use a modal dialog so the download is a real, user-initiated navigation
// even on mobile Safari. Never put a local path in an href or image src.
export function ChatFile({ sessionId, link, attachmentId, name, label, children }) {
  const [active, setActive] = useState(false)
  const [visible, setVisible] = useState(false)
  const [file, setFile] = useState(null)
  const [error, setError] = useState(false)
  const trigger = useRef(null)
  const dialog = useRef(null)
  const thumb = !!imageType(name ?? '')
  useEffect(() => {
    if (!thumb || !trigger.current) return
    if (typeof IntersectionObserver === 'undefined') { setVisible(true); return }
    const observer = new IntersectionObserver(entries => setVisible(entries.some(e => e.isIntersecting)))
    observer.observe(trigger.current)
    return () => observer.disconnect()
  }, [thumb])
  const load = active || (visible && thumb)
  useEffect(() => {
    if (!load) return
    const controller = new AbortController()
    let url
    setError(false)
    void requestFile(sessionId, link ? { link } : { attachmentId }, controller.signal).then(next => {
      if (controller.signal.aborted) return
      url = URL.createObjectURL(next.blob)
      setFile({ ...next, url })
    }, () => { if (!controller.signal.aborted) setError(true) })
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
      setFile(null)
    }
  }, [sessionId, link, attachmentId, load])
  useEffect(() => { if (active) dialog.current?.showModal() }, [active])
  return h(Fragment, null,
    h('button', { ref: trigger, type: 'button', className: 'bt-chat-file', onClick: () => setActive(true) },
      thumb && file?.picture ? h('img', { src: file.url, alt: label ?? name }) : children ?? label ?? name),
    active ? h('dialog', { ref: dialog, className: 'bt-file-view', onClose: () => setActive(false), 'aria-label': name },
      h('div', { className: 'bt-file-bar' },
        h('strong', null, file?.name ?? name),
        file ? h('a', { href: file.url, download: file.name }, t('Download')) : null,
        h('button', { type: 'button', onClick: () => dialog.current.close() }, t('Close'))),
      error ? h('p', { role: 'alert' }, t('This file cannot be read here'))
        : !file ? h('p', null, t('Loading…'))
          : file.picture ? h('img', { src: file.url, alt: name })
            : file.text !== null ? h('pre', null, file.text, file.blob.size > 200000 ? '…' : '') : null) : null)
}

export function chatMarkdown(text, sessionId, render) {
  const links = chatLinks(text)
  if (links.length === 0) return render(text)
  const parts = []
  let offset = 0
  const add = end => {
    if (end > offset) parts.push(h(Fragment, { key: 'text-' + offset }, render(text.slice(offset, end))))
  }
  for (const ref of links) {
    add(ref.start)
    parts.push(h(ChatFile, { key: ref.start + ref.path, sessionId, link: ref.path, name: ref.name, label: ref.label }))
    offset = ref.end
  }
  add(text.length)
  return parts
}

export const CHAT_FILE_CSS = `
@media (hover:none){
  .bt-chat-file{min-height:44px;scroll-margin-block:90px}
  /* A dialog returns focus to its trigger. A sticky touch hover or that
     focus must not float the reply toolbar over the last download. */
  .bt-msg>.bt-msg-line:has(.bt-chat-file)>.bt-tools:not([data-open]):not(:focus-within){visibility:hidden;opacity:0;pointer-events:none}
}
.bt-chat-file{display:inline-block;vertical-align:middle;max-width:100%;font:inherit;text-align:start;overflow-wrap:anywhere;padding:6px 0;border:0;background:none;color:inherit;text-decoration:underline;text-underline-offset:3px;cursor:pointer}
.bt-chat-file img{display:block;max-width:100%;max-height:38dvh;object-fit:contain;border-radius:8px}
.bt-file-view{box-sizing:border-box;width:min(94vw,740px);max-height:88dvh;padding:16px;background:var(--bt-card);color:var(--bt-ink);border:1px solid var(--bt-line-2);border-radius:16px;overscroll-behavior:contain}
.bt-file-view img{display:block;max-width:100%;max-height:70dvh;margin:auto;object-fit:contain}
.bt-file-view pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:14px}
.bt-file-bar{display:flex;align-items:center;gap:12px;position:sticky;top:0;background:var(--bt-card);padding:0 0 10px}
.bt-file-bar strong{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-file-bar button,.bt-file-bar a{background:var(--bt-hover);border:none;color:inherit;border-radius:8px;padding:10px;font:inherit;cursor:pointer}
`
