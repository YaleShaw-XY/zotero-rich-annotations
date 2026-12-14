// Rich Annotations: render markdown + KaTeX inside Zotero's annotation cards.
//
// Data model (kept inside Zotero's own synced fields, so nothing is lost on
// devices without this plugin):
//
//   annotation.comment =
//     %%dsh-rich v1%%
//     title: 图 4.10 的三个区域
//     model: DeepSeek-V4.1-Flash
//     page: 57
//     ---
//     ## 结论
//     低频段蓝正黑负几乎抵消……
//
//     $$ \Delta(\ln A)\big|_T = \sum_{i=1}^{3}\Delta(\ln A)\big|_{i} $$
//
// Without the plugin the comment simply reads as markdown source (the marker
// and the front matter are plain text), so sync never loses or corrupts data.

var RichAnnotations = (function () {
  'use strict'

  const MARK_HEAD = '%%dsh-rich v1%%'
  const PREF_BASE = 'extensions.zotero.rich-annotations.'
  const CARD_CLASS = 'dsh-rich-card'
  const POPUP_CLASS = 'dsh-rich-popup'
  const PLUGIN_ID = 'rich-annotations@dsh.local'
  const TOOLBAR_BUTTON_ID = 'dsh-rich-toolbar'
  // Shared across every hooked document so diagnostics are never overwritten.
  const lastClick = { at: 0, clientX: 0, clientY: 0, target: '', pageIndex: -1, entries: 0, reason: '' }
  // Warm annotation cache: hit-testing must be synchronous so a click can be
  // swallowed before Zotero opens its own annotation popup.
  const annotationCache = { itemID: 0, at: 0, entries: [] }
  let annotationNotifierID = null
  let toolbarListener = null

  async function refreshAnnotationCache(reader) {
    if (!reader) return annotationCache
    const entries = await richAnnotationsFor(reader.itemID)
    annotationCache.itemID = reader.itemID
    annotationCache.at = Date.now()
    annotationCache.entries = entries
    return annotationCache
  }
  const STYLE_ID = 'dsh-rich-style'
  const MIN_ICON_SIZE = 9

  let started = false
  let rootURI = ''
  let pluginVersion = ''
  let decorating = false
  let decorateTimer = null

  // ---------------------------------------------------------------- utilities

  function pref(name, fallback) {
    try {
      const value = Zotero.Prefs.get(PREF_BASE + name)
      if (value === undefined || value === null || value === '') return fallback
      return value
    } catch (e) {
      return fallback
    }
  }

  function prefBool(name, fallback) {
    const value = pref(name, fallback)
    if (typeof value === 'boolean') return value
    return String(value) === 'true'
  }

  function log(...args) {
    try {
      Zotero.debug('[rich-annotations] ' + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
    } catch (e) {
      // ignore
    }
  }

  function escapeHtml(text) {
    return String(text ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  }

  function docFor(win) {
    return win && (win.document || (win.wrappedJSObject && win.wrappedJSObject.document)) || null
  }

  // ------------------------------------------------------------------- model

  /** Parse an annotation comment into { meta, body } or null when unmarked. */
  function parseComment(text) {
    const source = String(text ?? '').replace(/\r\n?/g, '\n')
    if (!source.trimStart().startsWith('%%dsh-rich')) return null
    const lines = source.trimStart().split('\n')
    if (!/^%%dsh-rich\s+v\d+%%\s*$/.test(lines[0].trim())) return null

    const meta = {}
    let i = 1
    while (i < lines.length && lines[i].trim() !== '---' && /^[A-Za-z][\w-]*\s*:/.test(lines[i].trim())) {
      const match = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(lines[i].trim())
      if (match) meta[match[1].toLowerCase()] = match[2]
      i += 1
    }
    if (i < lines.length && lines[i].trim() === '---') i += 1
    else if (Object.keys(meta).length) { /* no separator: treat meta as body */ i = 1 }

    const body = lines.slice(i).join('\n').replace(/^\n+/, '').replace(/\s+$/, '')
    return { meta, body }
  }

  /** Build the comment text for a payload. */
  function buildComment({ meta = {}, body = '' } = {}) {
    const lines = [MARK_HEAD]
    for (const key of ['title', 'model', 'session', 'page', 'source']) {
      if (meta[key] !== undefined && meta[key] !== null && String(meta[key]).length) {
        lines.push(`${key}: ${String(meta[key]).replace(/\s*\n\s*/g, ' ')}`)
      }
    }
    lines.push('---')
    return lines.join('\n') + '\n' + String(body ?? '').replace(/\r\n?/g, '\n').trim()
  }

  // Inline images make the stored comment huge; the editor shows `image-N`
  // tokens instead and swaps the data URLs back on save.
  const DATA_IMAGE = /!\[([^\]]*)\]\((data:image\/[^)\s]+)\)/g

  function collapseImages(text) {
    const store = []
    const out = String(text ?? '').replace(DATA_IMAGE, (match, alt, dataUrl) => {
      const token = `image-${store.length + 1}`
      store.push({ token, dataUrl })
      return `![${alt || token}](${token})`
    })
    return { text: out, store }
  }

  function expandEditorImages(text, store) {
    let out = String(text ?? '')
    for (const entry of store || []) {
      out = out.split(`](${entry.token})`).join(`](${entry.dataUrl})`)
    }
    return out
  }

  // ------------------------------------------------------------------ KaTeX

  function ensureKatex(win) {
    const target = win && (win.wrappedJSObject || win)
    if (!target) return null
    if (target.katex) return target.katex
    try {
      const uri = rootURI + 'content/katex.min.js'
      Services.scriptloader.loadSubScript(uri, target, 'UTF-8')
      log('katex loaded into window')
    } catch (e) {
      Zotero.logError(e)
      return null
    }
    return target.katex || null
  }

  function splitDelimiters(text) {
    const raw = String(text ?? '').trim()
    if (raw.startsWith('$$') && raw.endsWith('$$') && raw.length > 4) {
      return { display: true, latex: raw.slice(2, -2).trim() }
    }
    if (raw.startsWith('$') && raw.endsWith('$') && raw.length > 2) {
      return { display: false, latex: raw.slice(1, -1).trim() }
    }
    return { display: false, latex: raw }
  }

  /** Replace Zotero-style math nodes (pre.math / span.math) with real MathML. */
  function renderMath(win, root) {
    const doc = root.ownerDocument
    const nodes = Array.from(root.querySelectorAll('pre.math, span.math'))
    if (!nodes.length) return
    const katex = ensureKatex(win)
    for (const node of nodes) {
      const { display, latex } = splitDelimiters(node.textContent)
      const holder = doc.createElement(display ? 'div' : 'span')
      holder.className = display ? 'dsh-rich-math-block' : 'dsh-rich-math-inline'
      // Keep the source LaTeX so the WYSIWYG pane can serialize back to markdown.
      holder.setAttribute('data-tex', latex)
      holder.setAttribute('data-math-display', display ? '1' : '0')
      if (!katex) {
        holder.textContent = display ? `$$${latex}$$` : `$${latex}$`
      } else {
        try {
          katex.render(latex, holder, {
            displayMode: display,
            output: 'mathml',
            throwOnError: false,
            strict: 'ignore',
            trust: false,
          })
          // Keep only MathML; the HTML twin would render unstyled without KaTeX CSS.
          for (const htmlPart of Array.from(holder.querySelectorAll('.katex-html'))) htmlPart.remove()
        } catch (e) {
          holder.className += ' dsh-rich-math-error'
          holder.textContent = display ? `$$${latex}$$` : `$${latex}$`
        }
      }
      node.replaceWith(holder)
    }
  }

  function renderMarkdownInto(win, container, markdown) {
    const html = DSHZoteroMarkdown.markdownToHtml(markdown)
    container.innerHTML = html
    renderMath(win, container)
  }

  // ------------------------------------------------------------------ styles

  const CSS = `
.dsh-rich-card{--dsh-border:#d8d8d8;--dsh-muted:#777;box-sizing:border-box;margin:6px 0 4px;border:1px solid var(--dsh-border);border-radius:8px;background:#fbfbfb;font-size:13px;line-height:1.65;overflow:hidden}
.dsh-rich-card *{box-sizing:border-box}
.dsh-rich-head{display:flex;align-items:center;gap:8px;padding:6px 8px;background:#f0f2f5;border-bottom:1px solid var(--dsh-border);flex-wrap:wrap}
.dsh-rich-badge{font-size:11px;color:#1f6feb;background:#e3ecff;border-radius:999px;padding:1px 7px;white-space:nowrap}
.dsh-rich-title{font-weight:600;flex:1 1 120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-rich-meta{color:var(--dsh-muted);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:45%}
.dsh-rich-btn{font-size:11px;padding:2px 7px;border:1px solid #c8cdd4;border-radius:6px;background:#fff;color:#333;cursor:pointer}
.dsh-rich-btn:hover{background:#eef3ff;border-color:#8ab4f8}
.dsh-rich-body{padding:8px 10px;overflow-x:auto}
.dsh-rich-body h1{font-size:16px;margin:8px 0 4px}
.dsh-rich-body h2{font-size:15px;margin:8px 0 4px}
.dsh-rich-body h3{font-size:14px;margin:6px 0 3px}
.dsh-rich-body p{margin:4px 0}
.dsh-rich-body ul,.dsh-rich-body ol{margin:4px 0 4px 18px;padding:0}
.dsh-rich-body code{background:#eee;border-radius:3px;padding:0 3px;font-size:12px}
.dsh-rich-body pre{background:#f3f3f3;border-radius:5px;padding:6px;overflow-x:auto}
.dsh-rich-body img{max-width:100%;height:auto;border-radius:6px;margin:4px 0;border:1px solid #e4e4e4}
.dsh-rich-body table{border-collapse:collapse;margin:6px 0}
.dsh-rich-body th,.dsh-rich-body td{border:1px solid #ddd;padding:2px 6px;font-size:12px}
.dsh-rich-body blockquote{margin:4px 0;padding:2px 8px;border-left:3px solid #cfd8e3;color:#555}
.dsh-rich-src{white-space:pre-wrap;font-family:ui-monospace,Consolas,monospace;font-size:12px;background:#f6f8fa;border-radius:6px;padding:8px;margin:0}
.dsh-rich-math-block{margin:6px 0;overflow-x:auto}
.dsh-rich-math-inline{display:inline-block;vertical-align:middle}
.dsh-rich-math-error{color:#b00020;font-family:ui-monospace,Consolas,monospace}
.dsh-rich-dock{display:flex;gap:6px;align-items:center;padding:4px 8px;border-radius:8px;background:#fff7d6;border:1px solid #ecd98a;margin:6px 0;font-size:12px}
.dsh-rich-popup{position:fixed;z-index:2147483200;width:min(460px,86vw);min-width:260px;min-height:110px;max-height:72vh;max-width:96vw;resize:both;overflow:auto;filter:drop-shadow(0 10px 26px rgba(0,0,0,.28))}
.dsh-rich-popup.dsh-rich-dragging{user-select:none}
.dsh-rich-popup .dsh-rich-head{cursor:move;user-select:none}
.dsh-rich-popup .dsh-rich-head button,.dsh-rich-popup .dsh-rich-head a{cursor:pointer}
.dsh-rich-popup .dsh-rich-card{margin:0;background:#fff;border-radius:10px}

/* editor dialog */
.dsh-rich-overlay{position:fixed;inset:0;z-index:2147483646;background:rgba(20,24,31,.55);display:flex;align-items:center;justify-content:center;font-size:13px}
.dsh-rich-dialog{width:min(860px,94vw);height:min(74vh,760px);min-width:560px;min-height:340px;max-width:96vw;max-height:92vh;display:flex;flex-direction:column;background:#fff;border-radius:12px;box-shadow:0 18px 48px rgba(0,0,0,.35);overflow:hidden;resize:both}
.dsh-rich-dialog-head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid #e4e6ea;background:#f7f8fa}
.dsh-rich-dialog-head strong{font-size:14px}
.dsh-rich-dialog-head .grow{flex:1}
.dsh-rich-input{font:inherit;padding:4px 8px;border:1px solid #ccd2da;border-radius:6px;min-width:120px}
.dsh-rich-tabs{display:flex;gap:4px;padding:8px 12px 0}
.dsh-rich-tab{padding:3px 10px;border-radius:6px;border:1px solid transparent;background:transparent;cursor:pointer;color:#555}
.dsh-rich-tab.active{background:#e8f0fe;border-color:#c3d5fb;color:#1f4fd8}
.dsh-rich-panes{display:flex;gap:10px;padding:10px 12px;overflow:hidden;flex:1;min-height:0}
.dsh-rich-pane{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
.dsh-rich-pane label{font-size:11px;color:#777}
.dsh-rich-textarea{flex:1;min-height:220px;resize:none;font-family:ui-monospace,Consolas,monospace;font-size:12.5px;line-height:1.6;padding:8px;border:1px solid #ccd2da;border-radius:8px}
.dsh-rich-preview{flex:1;min-height:220px;overflow:auto;padding:8px 10px;border:1px solid #e2e5ea;border-radius:8px;background:#fcfcfd}
.dsh-rich-wysiwyg{flex:1;min-height:220px;overflow:auto;padding:10px 12px;border:1px solid #ccd2da;border-radius:8px;background:#fff;outline:none}
.dsh-rich-wysiwyg:focus{border-color:#2f6feb;box-shadow:0 0 0 2px rgba(47,111,235,.12)}
.dsh-rich-wysiwyg img{max-width:100%;height:auto}
.dsh-rich-wysiwyg .math{cursor:default}
.dsh-rich-dialog-head{cursor:move;user-select:none}
.dsh-rich-dialog-head input{cursor:text}
.dsh-rich-dialog-foot{display:flex;gap:8px;align-items:center;padding:10px 12px;border-top:1px solid #e4e6ea;background:#f7f8fa}
.dsh-rich-hint{color:#888;font-size:11px;flex:1}
.dsh-rich-primary{padding:5px 14px;border-radius:6px;border:1px solid #2f6feb;background:#2f6feb;color:#fff;cursor:pointer}
.dsh-rich-secondary{padding:5px 12px;border-radius:6px;border:1px solid #ccd2da;background:#fff;cursor:pointer}
.dsh-rich-danger{padding:5px 12px;border-radius:6px;border:1px solid #e6b4b4;background:#fff5f5;color:#a11;cursor:pointer}
`

  function ensureStyle(doc) {
    if (!doc || doc.getElementById(STYLE_ID)) return
    const style = doc.createElement('style')
    style.id = STYLE_ID
    style.textContent = CSS
    ;(doc.head || doc.documentElement).appendChild(style)
  }

  // ------------------------------------------------------------- annotation

  function annotationItem(id) {
    try {
      const item = Zotero.Items.get(Number(id))
      if (!item || !item.isAnnotation || !item.isAnnotation()) return null
      return item
    } catch (e) {
      return null
    }
  }

  function commentHash(text) {
    let hash = 0
    const source = String(text ?? '')
    for (let i = 0; i < source.length; i++) {
      hash = ((hash << 5) - hash + source.charCodeAt(i)) | 0
    }
    return `${source.length}.${hash}`
  }

  // ------------------------------------------------------------------- cards

  function buildCard(win, item, payload) {
    const doc = docFor(win)
    const card = doc.createElement('div')
    card.className = CARD_CLASS
    card.setAttribute('data-ann-id', String(item.id))
    card.setAttribute('data-hash', commentHash(item.annotationComment))

    const head = doc.createElement('div')
    head.className = 'dsh-rich-head'

    const badge = doc.createElement('span')
    badge.className = 'dsh-rich-badge'
    badge.textContent = '富文本批注'
    head.appendChild(badge)

    const title = doc.createElement('span')
    title.className = 'dsh-rich-title'
    title.textContent = payload.meta.title || 'DSH 批注'
    head.appendChild(title)

    if (payload.meta.model || payload.meta.page) {
      const meta = doc.createElement('span')
      meta.className = 'dsh-rich-meta'
      meta.textContent = [payload.meta.model, payload.meta.page ? `p.${payload.meta.page}` : ''].filter(Boolean).join(' · ')
      head.appendChild(meta)
    }

    const srcBtn = doc.createElement('button')
    srcBtn.className = 'dsh-rich-btn'
    srcBtn.textContent = '源码'
    srcBtn.addEventListener('click', (event) => {
      event.stopPropagation()
      toggleSource(doc, card, payload)
    })
    head.appendChild(srcBtn)

    const editBtn = doc.createElement('button')
    editBtn.className = 'dsh-rich-btn'
    editBtn.textContent = '编辑'
    editBtn.addEventListener('click', (event) => {
      event.stopPropagation()
      openEditor(win, { item })
    })
    head.appendChild(editBtn)

    card.appendChild(head)

    const body = doc.createElement('div')
    body.className = 'dsh-rich-body'
    renderMarkdownInto(win, body, payload.body)
    card.appendChild(body)

    return card
  }

  function toggleSource(doc, card, payload) {
    const body = card.querySelector('.dsh-rich-body')
    if (!body) return
    const showingSource = card.getAttribute('data-mode') === 'source'
    if (showingSource) {
      card.removeAttribute('data-mode')
      body.innerHTML = ''
      renderMarkdownInto(doc.defaultView, body, payload.body)
    } else {
      card.setAttribute('data-mode', 'source')
      body.innerHTML = ''
      const pre = doc.createElement('pre')
      pre.className = 'dsh-rich-src'
      pre.textContent = payload.body
      body.appendChild(pre)
    }
  }

  /** Decorate every annotation card / popup in one document. */
  function decorateDoc(doc) {
    if (!doc || decorating) return 0
    decorating = true
    let count = 0
    try {
      ensureStyle(doc)
      const win = doc.defaultView
      const editors = Array.from(doc.querySelectorAll('div.content[id]'))
      for (const editor of editors) {
        if (!/^\d+$/.test(editor.id || '')) continue
        const comment = editor.closest('.comment')
        if (!comment || !comment.parentNode) continue
        const item = annotationItem(editor.id)
        if (!item) continue
        const payload = parseComment(item.annotationComment)
        const existing = doc.querySelector(`.${CARD_CLASS}[data-ann-id="${item.id}"]`)
        if (!payload) {
          if (existing) {
            existing.remove()
            comment.style.display = ''
          }
          continue
        }
        const hash = commentHash(item.annotationComment)
        if (existing && existing.getAttribute('data-hash') === hash) continue
        if (existing) existing.remove()
        const card = buildCard(win, item, payload)
        comment.parentNode.insertBefore(card, comment.nextSibling)
        comment.style.display = 'none'
        count += 1
      }
    } catch (e) {
      log('decorateDoc failed: ' + (e && e.message))
    } finally {
      decorating = false
    }
    return count
  }

  function scheduleDecorate(win) {
    if (decorateTimer) return
    decorateTimer = setTimeout(() => {
      decorateTimer = null
      for (const reader of readerList()) {
        const docs = readerDocs(reader)
        for (const doc of docs) {
          try { decorateDoc(doc) } catch (e) { /* ignore */ }
        }
      }
    }, 150)
  }

  function startObserver(doc) {
    if (!doc || doc.__dshRichObserver || !doc.defaultView) return
    try {
      const win = doc.defaultView
      const observer = new win.MutationObserver(() => scheduleDecorate(win))
      observer.observe(doc.documentElement, { childList: true, subtree: true })
      doc.__dshRichObserver = observer
    } catch (e) {
      log('observer failed: ' + (e && e.message))
    }
  }

  function stopObserver(doc) {
    if (!doc || !doc.__dshRichObserver) return
    try { doc.__dshRichObserver.disconnect() } catch (e) { /* ignore */ }
    delete doc.__dshRichObserver
  }

  // --------------------------------------------------- icon click -> own popup

  /** Rich annotations of one attachment, resolved through the DB (no stale cache). */
  async function richAnnotationsFor(attachmentID) {
    let ids = []
    try {
      ids = await Zotero.DB.columnQueryAsync(
        'SELECT itemID FROM itemAnnotations WHERE parentItemID=? ORDER BY itemID',
        attachmentID
      )
    } catch (e) {
      return []
    }
    const out = []
    for (const id of ids) {
      const item = Zotero.Items.get(id)
      if (!item || !item.isAnnotation || !item.isAnnotation()) continue
      const payload = parseComment(item.annotationComment)
      if (!payload) continue
      let position = null
      try { position = JSON.parse(item.annotationPosition || '{}') } catch (e) { position = null }
      out.push({ item, payload, position })
    }
    return out
  }

  function pageGeometry(reader, pageIndex) {
    const app = pdfApp(reader)
    let viewBox = [0, 0, 595.32, 841.92]
    if (app) {
      try {
        const viewer = unwrap(app.pdfViewer)
        const pageView = unwrap(viewer.getPageView(pageIndex))
        const box = unwrap(pageView.viewport.viewBox)
        const nums = [Number(box[0]), Number(box[1]), Number(box[2]), Number(box[3])]
        if (nums.every((n) => Number.isFinite(n)) && nums[2] > nums[0] && nums[3] > nums[1]) viewBox = nums
      } catch (e) { /* keep default */ }
    }
    return viewBox
  }

  /** Find the rich annotation whose icon sits under a click in the PDF viewer. */
  function hitTestRich(entries, pageIndex, viewBox, pageRect, clientX, clientY) {
    const [x0, y0, x1, y1] = viewBox
    const pageW = x1 - x0
    const pageH = y1 - y0
    if (!pageRect.width || !pageRect.height) return null
    const scaleX = pageRect.width / pageW
    const scaleY = pageRect.height / pageH
    const pdfX = x0 + (clientX - pageRect.left) / scaleX
    const pdfY = y1 - (clientY - pageRect.top) / scaleY
    const pad = 10
    for (const entry of entries) {
      const position = entry.position
      if (!position || Number(position.pageIndex) !== pageIndex) continue
      for (const rect of position.rects || []) {
        if (!Array.isArray(rect) || rect.length < 4) continue
        if (pdfX >= rect[0] - pad && pdfX <= rect[2] + pad && pdfY >= rect[1] - pad && pdfY <= rect[3] + pad) {
          return entry
        }
      }
    }
    return null
  }

  function closeCardPopup(doc) {
    try {
      const existing = doc.querySelector(`.${POPUP_CLASS}`)
      if (existing) existing.remove()
      if (doc.__dshRichDismiss) {
        doc.removeEventListener('mousedown', doc.__dshRichDismiss, true)
        doc.__dshRichDismiss = null
      }
    } catch (e) { /* ignore */ }
  }

  /** Hide Zotero's own annotation popup; ours carries the rendered content. */
  function hideNativePopup(win) {
    const docs = []
    try {
      if (win && win.document) docs.push(win.document)
      const reader = readerList().find((r) => r._iframeWindow === win) || readerList()[0]
      if (reader) docs.push(...readerDocs(reader))
    } catch (e) { /* ignore */ }
    for (const other of docs) {
      try {
        for (const el of Array.from(other.querySelectorAll('.annotation-popup, .view-popup.annotation-popup'))) {
          el.style.display = 'none'
          el.setAttribute('hidden', 'true')
        }
      } catch (e) { /* ignore */ }
    }
  }

  function showCardPopup(win, item, payload, anchor) {
    const doc = docFor(win)
    if (!doc) return null
    ensureStyle(doc)
    closeCardPopup(doc)
    hideNativePopup(win)
    const popup = doc.createElement('div')
    popup.className = POPUP_CLASS
    const card = buildCard(win, item, payload)
    popup.appendChild(card)
    doc.body.appendChild(popup)

    // Keep the card fully inside the viewer: clamp horizontally, flip above the
    // icon when there is not enough room below, and re-pack after async content
    // (images/formulas) changes the height.
    const place = () => {
      if (!popup.isConnected) return
      const view = doc.defaultView || win
      const vw = view.innerWidth || 1200
      const vh = view.innerHeight || 800
      const width = popup.offsetWidth || 460
      const height = popup.offsetHeight || 240
      const margin = 10
      const gap = 14
      let left = anchor.x + 12
      if (left + width > vw - margin) left = vw - width - margin
      if (left < margin) left = margin
      let top = anchor.y + gap
      if (top + height > vh - margin) {
        const above = anchor.y - height - gap
        top = above >= margin ? above : Math.max(margin, vh - height - margin)
      }
      popup.style.left = Math.round(left) + 'px'
      popup.style.top = Math.round(top) + 'px'
    }
    place()
    try {
      popup.querySelectorAll('img').forEach((img) => {
        if (!img.complete) img.addEventListener('load', place, { once: true })
      })
    } catch (e) { /* ignore */ }

    // Drag the card by its header (buttons/links keep working). Handled in the
    // capture phase on the popup itself so the outside-click dismisser on
    // document never sees the press.
    const head = popup.querySelector('.dsh-rich-head')
    if (head) {
      let drag = null
      const onDown = (event) => {
        if (event.button !== 0) return
        const t = event.target
        if (t && t.closest && t.closest('button, a, input, textarea, select')) return
        const target = t && t.closest ? t.closest('.dsh-rich-head') : null
        if (!target) return
        const rect = popup.getBoundingClientRect()
        drag = { x: event.clientX, y: event.clientY, left: rect.left, top: rect.top }
        popup.classList.add('dsh-rich-dragging')
        doc.addEventListener('pointermove', onMove, true)
        doc.addEventListener('pointerup', onUp, true)
        event.preventDefault()
        event.stopPropagation()
      }
      const onMove = (event) => {
        if (!drag) return
        const view = doc.defaultView || win
        const vw = view.innerWidth || 1200
        const vh = view.innerHeight || 800
        const width = popup.offsetWidth || 460
        const height = popup.offsetHeight || 240
        const margin = 6
        let left = drag.left + (event.clientX - drag.x)
        let top = drag.top + (event.clientY - drag.y)
        left = Math.min(Math.max(margin, left), Math.max(margin, vw - width - margin))
        top = Math.min(Math.max(margin, top), Math.max(margin, vh - height - margin))
        popup.style.left = Math.round(left) + 'px'
        popup.style.top = Math.round(top) + 'px'
        event.preventDefault()
        event.stopPropagation()
      }
      const onUp = () => {
        drag = null
        popup.classList.remove('dsh-rich-dragging')
        doc.removeEventListener('pointermove', onMove, true)
        doc.removeEventListener('pointerup', onUp, true)
      }
      popup.addEventListener('pointerdown', onDown, true)
      head.addEventListener('dblclick', (event) => {
        event.preventDefault()
        event.stopPropagation()
        place()
      })
    }

    // Keep the card inside the viewport while the window resizes; close it when
    // the document scrolls so it never floats over unrelated content.
    const reposition = () => place()
    const onScroll = (event) => {
      if (event && event.target && popup.contains(event.target)) return
      closeCardPopup(doc)
    }
    try {
      win.addEventListener('scroll', onScroll, true)
      win.addEventListener('resize', reposition, true)
    } catch (e) { /* ignore */ }

    const dismiss = (event) => {
      if (popup.contains(event.target)) return
      try {
        win.removeEventListener('scroll', onScroll, true)
        win.removeEventListener('resize', reposition, true)
      } catch (e) { /* ignore */ }
      closeCardPopup(doc)
    }
    doc.__dshRichDismiss = dismiss
    setTimeout(() => {
      if (popup.isConnected) doc.addEventListener('mousedown', dismiss, true)
    }, 0)
    return popup
  }

  /** Intercept clicks on note-annotation icons in the PDF layer. */
  function hookAnnotationClicks(reader, doc) {
    if (!doc || doc.__dshRichClickHook) return
    const win = doc.defaultView
    if (!win) return
    doc.__dshRichClickHook = true
    const lastMiss = lastClick
    hookAnnotationClicks.lastMiss = lastClick

    /** Find the page element containing a viewport point (icons may sit outside it). */
    const pageAt = (clientX, clientY) => {
      let best = null
      let bestArea = Infinity
      for (const el of Array.from(doc.querySelectorAll('.page'))) {
        const rect = el.getBoundingClientRect()
        if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) continue
        const area = rect.width * rect.height
        if (area < bestArea) {
          bestArea = area
          best = el
        }
      }
      return best
    }

    let gesture = null
    let suppressUntil = 0

    const entriesFor = () => {
      if (annotationCache.itemID !== reader.itemID) {
        annotationCache.entries = []
        refreshAnnotationCache(reader).catch((e) => log('cache refresh failed: ' + (e && e.message)))
        return []
      }
      if (Date.now() - annotationCache.at > 15000) {
        refreshAnnotationCache(reader).catch((e) => log('cache refresh failed: ' + (e && e.message)))
      }
      return annotationCache.entries
    }

    /** Resolve the annotation icon under a viewport point (null when none). */
    const hitAt = (target, clientX, clientY) => {
      lastMiss.at = Date.now()
      lastMiss.clientX = clientX
      lastMiss.clientY = clientY
      lastMiss.target = target
        ? String(target.tagName || '') + '.' + String(target.className && target.className.baseVal !== undefined ? target.className.baseVal : target.className || '').slice(0, 40)
        : ''
      const pageEl = (target && target.closest ? target.closest('.page') : null) || pageAt(clientX, clientY)
      if (!pageEl) {
        lastMiss.reason = 'no page at point'
        return null
      }
      const pageIndex = Math.max(0, Number(pageEl.getAttribute('data-page-number') || 1) - 1)
      lastMiss.pageIndex = pageIndex
      const pageRect = pageEl.getBoundingClientRect()
      const viewBox = pageGeometry(reader, pageIndex)
      const entries = entriesFor()
      lastMiss.entries = entries.length
      const hit = hitTestRich(entries, pageIndex, viewBox, pageRect, clientX, clientY)
      if (!hit) {
        lastMiss.reason = 'no annotation hit'
        return null
      }
      return hit
    }

    // Down/move/up instead of blocking mousedown: Zotero must still be able to
    // drag the icon to a new position. We only take over the gesture when the
    // pointer did not move (= a plain click).
    const onDown = (event) => {
      if (event.button !== undefined && event.button !== 0) return
      const hit = hitAt(event.target, event.clientX, event.clientY)
      gesture = hit ? { hit, x: event.clientX, y: event.clientY, moved: false } : null
    }
    const onMove = (event) => {
      if (!gesture || gesture.moved) return
      if (Math.abs(event.clientX - gesture.x) > 4 || Math.abs(event.clientY - gesture.y) > 4) {
        gesture.moved = true
        // The icon may be dragged to a new spot; positions in the cache are stale.
        annotationCache.at = 0
      }
    }
    const openFor = (hit, point) => {
      lastMiss.reason = 'hit ' + hit.item.key
      suppressUntil = Date.now() + 700
      showCardPopup(win, hit.item, hit.payload, { x: point.x, y: point.y })
    }

    const onUp = (event) => {
      const current = gesture
      gesture = null
      if (!current || current.moved) return
      if (current.hit) {
        openFor(current.hit, current)
        return
      }
      // The icon may have been dragged since the cache was filled: refresh once
      // and retry the hit test at the same point.
      const stale = !annotationCache.at || annotationCache.itemID !== reader.itemID
        || Date.now() - annotationCache.at > 15000
      if (!stale) return
      const target = event && event.target
      refreshAnnotationCache(reader)
        .then(() => {
          const again = hitAt(target, current.x, current.y)
          if (again) openFor(again, current)
        })
        .catch((e) => log('retry hit failed: ' + (e && e.message)))
    }

    try { win.addEventListener('mousedown', onDown, true) } catch (e) { /* ignore */ }
    doc.addEventListener('mousedown', onDown, true)
    try { win.addEventListener('mousemove', onMove, true) } catch (e) { /* ignore */ }
    doc.addEventListener('mousemove', onMove, true)
    try { win.addEventListener('mouseup', onUp, true) } catch (e) { /* ignore */ }
    doc.addEventListener('mouseup', onUp, true)

    // Swallow the click that follows our gesture so Zotero does not also open
    // its own annotation popup.
    doc.addEventListener('click', (event) => {
      if (suppressUntil && Date.now() < suppressUntil) {
        suppressUntil = 0
        const pageEl = event.target && event.target.closest ? event.target.closest('.page') : null
        if (pageEl) {
          event.preventDefault()
          event.stopPropagation()
        }
        return
      }
      if (doc.querySelector('.' + POPUP_CLASS)) {
        const pageEl = event.target && event.target.closest ? event.target.closest('.page') : null
        if (pageEl) event.stopPropagation()
      }
    }, true)
  }

  // ----------------------------------------------------------------- readers

  function readerList() {
    try {
      return Array.from(Zotero.Reader._readers || [])
    } catch (e) {
      return []
    }
  }

  function readerDocs(reader) {
    const docs = []
    const push = (win) => {
      if (!win) return
      let doc = null
      try { doc = win.document } catch (e) { return }
      if (!doc || docs.includes(doc)) return
      docs.push(doc)
      if (docs.length > 6) return
      try {
        for (const frame of doc.querySelectorAll('iframe, frame')) {
          let child = null
          try { child = frame.contentWindow } catch (e) { child = null }
          if (child) push(child)
        }
      } catch (e) {
        // ignore
      }
    }
    try { push(reader._iframeWindow) } catch (e) { /* ignore */ }
    return docs
  }

  function appOf(doc) {
    const candidates = []
    try { candidates.push(doc.defaultView) } catch (e) { /* ignore */ }
    try {
      const wrapped = doc.defaultView && doc.defaultView.wrappedJSObject
      if (wrapped) candidates.push(wrapped)
    } catch (e) { /* ignore */ }
    try { if (doc.wrappedJSObject && doc.wrappedJSObject.defaultView) candidates.push(doc.wrappedJSObject.defaultView) } catch (e) { /* ignore */ }
    for (const win of candidates) {
      if (!win) continue
      try {
        const app = win.PDFViewerApplication
        if (app && app.pdfViewer) return app
      } catch (e) { /* ignore */ }
    }
    return null
  }

  function pdfApp(reader) {
    try {
      // Prefer the real PDF.js viewer document (nested viewer.html); the reader
      // wrapper exposes a PDFViewerApplication too, but its page state is stale.
      const docs = readerDocs(reader)
      const nested = docs.filter((doc) => String(doc.location && doc.location.href || '').includes('viewer.html'))
      for (const doc of nested.concat(docs)) {
        const app = appOf(doc)
        if (app) return app
      }
    } catch (e) { /* ignore */ }
    return null
  }

  function currentPageIndex(reader) {
    const app = pdfApp(reader)
    try {
      const n = app && app.pdfViewer.currentPageNumber
      if (n) return Math.max(0, n - 1)
    } catch (e) { /* ignore */ }
    return 0
  }

  /** Current text selection inside the PDF, with its page and CSS rects. */
  function currentSelection(reader) {
    for (const doc of readerDocs(reader)) {
      const win = doc.defaultView
      if (!win || !win.getSelection) continue
      const selection = win.getSelection()
      if (!selection || selection.isCollapsed) continue
      const text = String(selection.toString() || '').trim()
      if (!text) continue
      const rects = []
      try {
        for (const rect of selection.getRangeAt(0).getClientRects()) {
          if (rect.width > 1 && rect.height > 1) rects.push({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom })
        }
      } catch (e) { /* ignore */ }
      const pageDiv = selection.anchorNode && (selection.anchorNode.nodeType === 1 ? selection.anchorNode : selection.anchorNode.parentElement)
      const pageEl = pageDiv && pageDiv.closest ? pageDiv.closest('.page') : null
      const pageNumber = pageEl ? Number(pageEl.getAttribute('data-page-number')) : 0
      return {
        text,
        rects,
        pageIndex: pageNumber ? pageNumber - 1 : currentPageIndex(reader),
        doc,
      }
    }
    return null
  }

  /** Strip Xray wrappers so prototype methods of reader JS objects are callable. */
  function unwrap(value) {
    try {
      if (value && typeof value === 'object' && value.wrappedJSObject) return value.wrappedJSObject
    } catch (e) { /* ignore */ }
    return value
  }

  /** Compute a Zotero annotation position for an icon at the page corner. */
  async function positionForSelection(reader, selection) {
    const app = pdfApp(reader)
    const pageIndex = selection ? selection.pageIndex : currentPageIndex(reader)
    const fail = (why) => {
      log('position failed: ' + why)
      return { pageIndex, rects: [[10, 26, 10, 26]], why }
    }
    if (!app) return fail('no-app')
    const half = MIN_ICON_SIZE / 2
    const readViewBox = (viewport) => {
      try {
        const box = unwrap(viewport.viewBox)
        const numbers = [Number(box[0]), Number(box[1]), Number(box[2]), Number(box[3])]
        if (numbers.every((n) => Number.isFinite(n)) && numbers[2] > numbers[0] && numbers[3] > numbers[1]) return numbers
      } catch (e) { /* ignore */ }
      return null
    }
    let why = ''
    let viewBox = null
    let pageRect = null
    try {
      const viewer = unwrap(app.pdfViewer)
      const pageView = unwrap(viewer.getPageView(pageIndex))
      if (pageView) {
        viewBox = readViewBox(unwrap(pageView.viewport))
        pageRect = unwrap(pageView.div).getBoundingClientRect()
      }
      why = pageView ? 'pageview' : 'no-pageview'
    } catch (e) {
      why = 'pageview-error: ' + (e && e.message)
    }
    if (!viewBox) {
      try {
        const documentProxy = unwrap(app.pdfDocument)
        const page = unwrap(await documentProxy.getPage(pageIndex + 1))
        viewBox = readViewBox(page.getViewport({ scale: 1 }))
        why += '+docpage'
      } catch (e) {
        return fail(why + ' / docpage-error: ' + (e && e.message))
      }
    }
    if (!viewBox) return fail(why + ' / no-viewbox')
    const [x0, y0, x1, y1] = viewBox
    const pageW = x1 - x0
    const pageH = y1 - y0
    let pdfX
    let pdfY
    const rect = selection && selection.rects && selection.rects[0]
    if (rect && pageRect && pageRect.width > 0 && pageRect.height > 0) {
      const scaleX = pageRect.width / pageW
      const scaleY = pageRect.height / pageH
      pdfX = x0 + (rect.right - pageRect.left + 8) / scaleX
      pdfY = y1 - (rect.top - pageRect.top) / scaleY
    } else {
      // No selection: park the icon at the top right corner of the page.
      pdfX = x1 - 24
      pdfY = y1 - 20
    }
    if (!Number.isFinite(pdfX) || !Number.isFinite(pdfY)) return fail(why + ' / non-finite point')
    // Zotero rect order is [left, top, right, bottom].
    return {
      pageIndex,
      rects: [[pdfX - half, pdfY - half, pdfX + half, pdfY + half]],
      viewBox,
      pageHeight: pageH,
      why,
    }
  }

  function makeSortIndex(position) {
    const pageIndex = Number(position.pageIndex) || 0
    const rect = (position.rects && position.rects[0]) || [0, 0, 0, 0]
    let pageHeight = Number(position.pageHeight) || 0
    if (!pageHeight) {
      const viewBox = position.viewBox
      if (viewBox && typeof viewBox === 'object') {
        pageHeight = Math.abs(Number(viewBox[3]) - Number(viewBox[1]))
      }
    }
    if (!Number.isFinite(pageHeight) || pageHeight <= 0) pageHeight = 792
    const top = Math.max(0, Math.min(pageHeight, pageHeight - (Number(rect[1]) || 0)))
    return [
      String(pageIndex).slice(0, 5).padStart(5, '0'),
      '000000',
      String(Math.floor(top)).slice(0, 5).padStart(5, '0'),
    ].join('|')
  }

  async function createAnnotation(reader, commentText, selection) {
    const attachment = Zotero.Items.get(reader.itemID)
    if (!attachment || !attachment.isAttachment || !attachment.isAttachment()) {
      throw new Error('当前阅读器没有可写的 PDF 附件')
    }
    const position = await positionForSelection(reader, selection)
    // Inline pictures referenced as `![](path)` / `![](zotero:KEY)` so the card
    // keeps them after sync (annotation comments are plain text).
    let text = commentText
    try {
      const expanded = await DSHZoteroMarkdown.expandImages(commentText)
      text = expanded.markdown
    }
    catch (error) {
      // keep the markdown as-is when an image cannot be read
    }
    const json = {
      key: Zotero.DataObjectUtilities.generateKey(),
      type: 'note', // note annotation -> a point icon on the page
      color: '#ffd400',
      pageLabel: String(position.pageIndex + 1),
      sortIndex: makeSortIndex(position),
      position: { pageIndex: position.pageIndex, rects: position.rects },
      comment: text,
      tags: [],
    }
    const item = await Zotero.Annotations.saveFromJSON(attachment, json)
    item.__dshPosition = position
    return item
  }

  async function updateAnnotation(item, commentText) {
    const attachment = Zotero.Items.get(item.parentID)
    const json = Zotero.Annotations.toJSONSync(item)
    json.comment = commentText
    return Zotero.Annotations.saveFromJSON(attachment, json)
  }

  // ------------------------------------------------------------------ editor

  function openEditor(win, { item = null, reader = null, initialBody = '', initialTitle = '' } = {}) {
    const doc = docFor(win)
    if (!doc) return null
    ensureStyle(doc)
    const existing = doc.querySelector('.dsh-rich-overlay')
    if (existing) existing.remove()

    const payload = item ? parseComment(item.annotationComment) : null
    let title = payload?.meta?.title || initialTitle || ''
    const collapsed = collapseImages(payload ? payload.body : initialBody)
    let body = collapsed.text
    const imageStore = collapsed.store

    const overlay = doc.createElement('div')
    overlay.className = 'dsh-rich-overlay'

    const dialog = doc.createElement('div')
    dialog.className = 'dsh-rich-dialog'
    overlay.appendChild(dialog)

    const head = doc.createElement('div')
    head.className = 'dsh-rich-dialog-head'
    const strong = doc.createElement('strong')
    strong.textContent = item ? '编辑富文本批注' : '新建富文本批注'
    head.appendChild(strong)
    const titleInput = doc.createElement('input')
    titleInput.className = 'dsh-rich-input'
    titleInput.placeholder = '标题（可选）'
    titleInput.value = title
    head.appendChild(titleInput)
    const grow = doc.createElement('span')
    grow.className = 'grow'
    head.appendChild(grow)
    dialog.appendChild(head)

    const tabs = doc.createElement('div')
    tabs.className = 'dsh-rich-tabs'
    const modes = [
      ['rich', '富文本'],
      ['split', '双栏'],
      ['source', '源码'],
      ['preview', '预览'],
    ]
    let mode = 'rich'
    const tabButtons = []
    for (const [value, label] of modes) {
      const button = doc.createElement('button')
      button.className = 'dsh-rich-tab' + (value === mode ? ' active' : '')
      button.textContent = label
      button.addEventListener('click', () => {
        if (mode === 'rich' && value !== 'rich') readRich()
        mode = value
        for (const b of tabButtons) b.classList.toggle('active', b.textContent === label)
        applyMode()
      })
      tabButtons.push(button)
      tabs.appendChild(button)
    }
    dialog.appendChild(tabs)

    const panes = doc.createElement('div')
    panes.className = 'dsh-rich-panes'

    const richPane = doc.createElement('div')
    richPane.className = 'dsh-rich-pane'
    const richLabel = doc.createElement('label')
    richLabel.textContent = '富文本（可直接修改；公式在「源码」里改）'
    const wysiwyg = doc.createElement('div')
    wysiwyg.className = 'dsh-rich-body dsh-rich-wysiwyg'
    wysiwyg.contentEditable = 'true'
    wysiwyg.spellcheck = false
    richPane.appendChild(richLabel)
    richPane.appendChild(wysiwyg)

    const sourcePane = doc.createElement('div')
    sourcePane.className = 'dsh-rich-pane'
    const sourceLabel = doc.createElement('label')
    sourceLabel.textContent = 'Markdown 源码（公式用 $…$ / $$…$$）'
    const textarea = doc.createElement('textarea')
    textarea.className = 'dsh-rich-textarea'
    textarea.value = body
    textarea.spellcheck = false
    sourcePane.appendChild(sourceLabel)
    sourcePane.appendChild(textarea)

    const previewPane = doc.createElement('div')
    previewPane.className = 'dsh-rich-pane'
    const previewLabel = doc.createElement('label')
    previewLabel.textContent = '渲染预览'
    const preview = doc.createElement('div')
    preview.className = 'dsh-rich-preview'
    previewPane.appendChild(previewLabel)
    previewPane.appendChild(preview)

    panes.appendChild(richPane)
    panes.appendChild(sourcePane)
    panes.appendChild(previewPane)
    dialog.appendChild(panes)

    const foot = doc.createElement('div')
    foot.className = 'dsh-rich-dialog-foot'
    const hint = doc.createElement('span')
    hint.className = 'dsh-rich-hint'
    hint.textContent = 'Ctrl/⌘ + Enter 保存 · Esc 取消'
    foot.appendChild(hint)

    if (item) {
      const del = doc.createElement('button')
      del.className = 'dsh-rich-danger'
      del.textContent = '删除批注'
      del.addEventListener('click', async () => {
        try {
          await item.eraseTx()
          close()
        } catch (e) {
          Zotero.logError(e)
        }
      })
      foot.appendChild(del)
    }

    const cancel = doc.createElement('button')
    cancel.className = 'dsh-rich-secondary'
    cancel.textContent = '取消'
    cancel.addEventListener('click', () => close())
    foot.appendChild(cancel)

    const save = doc.createElement('button')
    save.className = 'dsh-rich-primary'
    save.textContent = '保存'
    save.addEventListener('click', () => commit())
    foot.appendChild(save)

    dialog.appendChild(foot)

    function close() {
      overlay.remove()
      doc.removeEventListener('keydown', onKey, true)
    }

    let richDirty = false

    function markMathAtoms() {
      for (const node of wysiwyg.querySelectorAll('.math')) {
        node.setAttribute('contenteditable', 'false')
        node.setAttribute('title', '公式：切到「源码」标签修改 LaTeX')
      }
    }

    function fillRich() {
      wysiwyg.innerHTML = DSHZoteroMarkdown.markdownToHtml(expandEditorImages(textarea.value, imageStore))
      try {
        renderMath(win, wysiwyg)
      } catch (e) {
        // KaTeX 不可用时保留 `$…$` 原文，仍然可编辑
      }
      markMathAtoms()
      richDirty = false
    }

    function readRich() {
      let next = ''
      try {
        next = DSHZoteroMarkdown.htmlToMarkdown(wysiwyg, doc) || ''
      } catch (e) {
        next = textarea.value
      }
      const collapsed = collapseImages(next)
      textarea.value = collapsed.text
      imageStore.length = 0
      for (const entry of collapsed.store) imageStore.push(entry)
      richDirty = false
      schedulePreview()
    }

    wysiwyg.addEventListener('input', () => {
      richDirty = true
    })

    function applyMode() {
      richPane.style.display = mode === 'rich' ? '' : 'none'
      sourcePane.style.display = (mode === 'source' || mode === 'split') ? '' : 'none'
      previewPane.style.display = (mode === 'preview' || mode === 'split') ? '' : 'none'
      if (mode === 'rich') fillRich()
      else refreshPreview()
    }

    let previewTimer = null
    function refreshPreview() {
      preview.innerHTML = ''
      try {
        renderMarkdownInto(win, preview, expandEditorImages(textarea.value, imageStore))
      } catch (e) {
        preview.textContent = String(e && e.message)
      }
    }
    function schedulePreview() {
      if (previewTimer) clearTimeout(previewTimer)
      previewTimer = setTimeout(() => {
        previewTimer = null
        refreshPreview()
      }, 200)
    }

    textarea.addEventListener('input', schedulePreview)

    function onKey(event) {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close()
      } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault()
        event.stopPropagation()
        commit()
      }
    }
    doc.addEventListener('keydown', onKey, true)

    let busy = false
    async function commit() {
      if (busy) return
      busy = true
      try {
        if (mode === 'rich') readRich()
        const text = buildComment({
          meta: {
            title: titleInput.value.trim(),
            model: item ? (parseComment(item.annotationComment)?.meta?.model || '') : 'DeepSeek Harness',
            page: item ? (parseComment(item.annotationComment)?.meta?.page || '') : String(currentPageIndex(reader) + 1),
            session: item ? (parseComment(item.annotationComment)?.meta?.session || '') : '',
          },
          body: expandEditorImages(textarea.value, imageStore),
        })
        if (item) {
          await updateAnnotation(item, text)
        } else {
          const targetReader = reader || readerList()[0]
          if (!targetReader) throw new Error('没有打开的阅读器，无法定位批注')
          await createAnnotation(targetReader, text, currentSelection(targetReader))
        }
        close()
        setTimeout(() => scheduleDecorate(win), 60)
      } catch (e) {
        Zotero.logError(e)
        hint.textContent = '保存失败：' + (e && e.message)
        hint.style.color = '#b00020'
      } finally {
        busy = false
      }
    }

    applyMode()
    refreshPreview()
    ;(doc.body || doc.documentElement).appendChild(overlay)

    // Move the whole dialog by dragging its header (the bottom-right corner
    // resizes it through CSS `resize: both`).
    let dragState = null
    let offsetX = 0
    let offsetY = 0
    head.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return
      if (event.target.closest('input, button')) return
      const rect = dialog.getBoundingClientRect()
      dragState = {
        startX: event.clientX,
        startY: event.clientY,
        baseLeft: rect.left - offsetX,
        baseTop: rect.top - offsetY,
      }
      head.setPointerCapture(event.pointerId)
      event.preventDefault()
    })
    head.addEventListener('pointermove', (event) => {
      if (!dragState) return
      const viewW = doc.defaultView.innerWidth || 1024
      const viewH = doc.defaultView.innerHeight || 768
      const maxLeft = Math.max(8, viewW - dialog.offsetWidth - 8)
      const maxTop = Math.max(8, viewH - dialog.offsetHeight - 8)
      const wantedLeft = dragState.baseLeft + (event.clientX - dragState.startX)
      const wantedTop = dragState.baseTop + (event.clientY - dragState.startY)
      const targetLeft = Math.min(Math.max(8, wantedLeft), maxLeft)
      const targetTop = Math.min(Math.max(8, wantedTop), maxTop)
      offsetX = targetLeft - dragState.baseLeft
      offsetY = targetTop - dragState.baseTop
      dialog.style.transform = `translate(${offsetX}px, ${offsetY}px)`
      dialog.style.maxWidth = 'none'
    })
    const endDrag = (event) => {
      if (!dragState) return
      dragState = null
      try {
        head.releasePointerCapture(event.pointerId)
      } catch (e) {
        // ignore
      }
    }
    head.addEventListener('pointerup', endDrag)
    head.addEventListener('pointercancel', endDrag)
    head.addEventListener('dblclick', () => {
      offsetX = 0
      offsetY = 0
      dialog.style.transform = ''
      dialog.style.maxWidth = ''
    })

    setTimeout(() => {
      if (mode === 'rich') wysiwyg.focus()
      else textarea.focus()
    }, 30)
    return overlay
  }

  // ------------------------------------------------------- reader UI hooks

  function createToolbarButton(doc, reader) {
    const button = doc.createElement('button')
    button.id = TOOLBAR_BUTTON_ID
    button.className = 'toolbar-button'
    button.title = '新建富文本批注（Markdown + KaTeX）'
    button.textContent = 'MD'
    button.style.cssText = 'font-size:12px;font-weight:700;letter-spacing:.5px;padding:0 6px;color:#1f4fd8'
    button.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      const win = doc.defaultView
      const selection = currentSelection(reader)
      const quote = selection ? selection.text.split('\n').map((line) => '> ' + line).join('\n') + '\n\n' : ''
      openEditor(win, { reader, initialBody: quote })
    })
    return button
  }

  function hasToolbarButton(reader) {
    for (const doc of readerDocs(reader)) {
      try {
        if (doc.getElementById(TOOLBAR_BUTTON_ID)) return true
      } catch (e) { /* ignore */ }
    }
    return false
  }

  function insertToolbarButton(doc, reader) {
    try {
      const toolbar = doc.querySelector('.toolbar')
      if (!toolbar) return false
      const anchor = doc.querySelector('#context-pane-toggle') || toolbar.lastElementChild
      toolbar.insertBefore(createToolbarButton(doc, reader), anchor)
      return true
    } catch (e) {
      return false
    }
  }

  function ensureToolbarButton(reader) {
    if (hasToolbarButton(reader)) return
    for (const doc of readerDocs(reader)) {
      if (insertToolbarButton(doc, reader)) return
    }
  }

  // Zotero fires 'renderToolbar' for every reader that starts rendering, even
  // ones opened long after plugin startup — polling ticks alone miss those.
  // The event's `append` hook is the supported way to add a button, so prefer
  // it and fall back to DOM insertion when it is unavailable.
  function registerToolbarListener() {
    if (toolbarListener) return
    toolbarListener = (event) => {
      try {
        const { reader, doc, append } = event || {}
        if (reader) integrateReader(reader)
        if (!reader || !doc || hasToolbarButton(reader)) return
        if (typeof append === 'function') {
          append(createToolbarButton(doc, reader))
          return
        }
        insertToolbarButton(doc, reader)
      } catch (e) {
        log('toolbar: ' + (e && e.message))
      }
    }
    try {
      Zotero.Reader.registerEventListener('renderToolbar', toolbarListener, PLUGIN_ID)
    } catch (e) {
      log('registerToolbar failed: ' + (e && e.message))
      toolbarListener = null
    }
  }

  function unregisterToolbarListener() {
    if (!toolbarListener) return
    try { Zotero.Reader.unregisterEventListener?.('renderToolbar', toolbarListener) } catch (e) { /* ignore */ }
    try { Zotero.Reader._registeredListeners?.get('renderToolbar')?.delete(toolbarListener) } catch (e) { /* ignore */ }
    toolbarListener = null
  }

  function integrateReader(reader) {
    try {
      for (const doc of readerDocs(reader)) {
        ensureStyle(doc)
        startObserver(doc)
        decorateDoc(doc)
        hookAnnotationClicks(reader, doc)
      }
      ensureToolbarButton(reader)
      refreshAnnotationCache(reader).catch((e) => log('cache warm failed: ' + (e && e.message)))
    } catch (e) {
      log('integrateReader failed: ' + (e && e.message))
    }
  }

  function integrateAll() {
    for (const reader of readerList()) integrateReader(reader)
  }

  /** Keep hooking readers that load their PDF iframe after startup. */
  function startIntegrateTicker() {
    if (startIntegrateTicker._timer) return
    let ticks = 0
    const timer = setInterval(() => {
      ticks += 1
      try { integrateAll() } catch (e) { /* ignore */ }
      if (ticks > 40) {
        clearInterval(timer)
        startIntegrateTicker._timer = null
      }
    }, 2000)
    startIntegrateTicker._timer = timer
    try { timer.unref && timer.unref() } catch (e) { /* ignore */ }
  }

  // -------------------------------------------------------------------- HTTP

  function jsonResponse(payload, status = 200) {
    return [status, 'application/json', JSON.stringify(payload)]
  }

  function endpoint(handler, { writable = true } = {}) {
    const proto = {
      supportedMethods: ['POST'],
      supportedDataTypes: ['application/json'],
      allowRequestsFromUnsafeWebContent: !writable,
      async init(request) {
        try {
          const data = request.data && typeof request.data === 'object' ? request.data : {}
          const result = await handler(data)
          return jsonResponse({ ok: true, ...result })
        } catch (e) {
          Zotero.logError(e)
          return jsonResponse({ ok: false, error: { code: 'internal', message: String(e && e.message || e) } }, 500)
        }
      },
    }
    const factory = function () {}
    factory.prototype = proto
    return factory
  }

  function resolveAttachment(data) {
    if (data.attachmentKey) {
      const item = Zotero.Items.getByLibraryAndKey(Zotero.Libraries.userLibraryID, data.attachmentKey)
      if (item) return item
      const any = Zotero.Items.getAll ? null : null
      return null
    }
    if (data.itemKey) {
      const item = Zotero.Items.getByLibraryAndKey(Zotero.Libraries.userLibraryID, data.itemKey)
      if (!item) throw new Error('找不到条目：' + data.itemKey)
      if (item.isAttachment()) return item
      const ids = item.getAttachments()
      return ids.map((id) => Zotero.Items.get(id)).find((a) => a && a.isPDFAttachment && a.isPDFAttachment()) || null
    }
    const reader = readerList()[0]
    if (reader) return Zotero.Items.get(reader.itemID)
    return null
  }

  function dumpDom(data = {}) {
    const limit = Number(data.limit || 40)
    const out = []
    for (const reader of readerList()) {
      for (const doc of readerDocs(reader)) {
        const info = { url: String(doc.location && doc.location.href || ''), cards: [], contents: [], clickHook: Boolean(doc.__dshRichClickHook) }
        try {
          for (const el of Array.from(doc.querySelectorAll('div.content[id]')).slice(0, limit)) {
            const comment = el.closest('.comment')
            info.contents.push({
              id: el.id,
              cls: el.className,
              parentCls: comment ? comment.className : '',
              parentTag: comment && comment.parentElement ? comment.parentElement.tagName + '.' + comment.parentElement.className : '',
              textLen: String(el.textContent || '').length,
            })
          }
          for (const el of Array.from(doc.querySelectorAll('.annotation, .annotation-popup, .annotations-view')).slice(0, 10)) {
            info.cards.push({ tag: el.tagName, cls: String(el.className).slice(0, 120), id: el.id || '' })
          }
          info.nodes = []
          for (const el of Array.from(doc.querySelectorAll('[class*="annotation"]')).slice(0, 40)) {
            info.nodes.push({
              tag: el.tagName,
              cls: String(el.className).slice(0, 90),
              id: el.id || '',
              textLen: String(el.textContent || '').length,
              childCount: el.children.length,
            })
          }
        } catch (e) { /* ignore */ }
        out.push(info)
      }
    }
    return { readers: readerList().length, docs: out }
  }

  function registerEndpoints() {
    const E = Zotero.Server.Endpoints
    E['/rich-annotations/ping'] = endpoint(async () => ({
      plugin: 'rich-annotations',
      version: pluginVersion,
      zotero: Zotero.version,
      api: ['ping', 'list', 'create', 'show', 'delete', 'render', 'rendertest', 'cardtest', 'dom', 'layerdom', 'clicktest', 'decorate', 'debug'],
    }), { writable: false })

    E['/rich-annotations/dom'] = endpoint(async (data) => dumpDom(data), { writable: false })

    E['/rich-annotations/layerdom'] = endpoint(async () => {
      const out = []
      for (const reader of readerList()) {
        for (const doc of readerDocs(reader)) {
          let nodes = []
          try {
            nodes = Array.from(doc.querySelectorAll('.annotationOverlay > *, .annotationLayer > *')).slice(0, 12).map((el) => ({
              tag: el.tagName,
              cls: String(el.className).slice(0, 120),
              attrs: Array.from(el.attributes || []).slice(0, 10).map((a) => a.name + '=' + String(a.value).slice(0, 40)),
              html: String(el.outerHTML || '').slice(0, 260),
            }))
          } catch (e) { /* ignore */ }
          if (nodes.length) out.push({ href: String((doc.location && doc.location.href) || ''), nodes })
        }
      }
      return { groups: out }
    }, { writable: false })

    E['/rich-annotations/clicktest'] = endpoint(async (data) => {
      const key = String(data.annotationKey || '')
      const item = Zotero.Items.getByLibraryAndKey(Zotero.Libraries.userLibraryID, key)
      if (!item) throw new Error('找不到批注：' + key)
      const reader = readerList()[0]
      if (!reader) throw new Error('没有打开的阅读器')
      const docs = readerDocs(reader)
      const doc = docs.find((d) => String((d.location && d.location.href) || '').includes('viewer.html')) || docs[0]
      const position = JSON.parse(item.annotationPosition || '{}')
      const pageIndex = Number(position.pageIndex) || 0
      const rect = (position.rects || [])[0] || [0, 0, 0, 0]
      const viewBox = pageGeometry(reader, pageIndex)
      const pageEl = doc.querySelector('.page[data-page-number="' + (pageIndex + 1) + '"]')
      if (!pageEl) throw new Error('页元素不存在：' + (pageIndex + 1))
      const pageRect = pageEl.getBoundingClientRect()
      const scaleX = pageRect.width / (viewBox[2] - viewBox[0])
      const scaleY = pageRect.height / (viewBox[3] - viewBox[1])
      const clientX = pageRect.left + ((rect[0] + rect[2]) / 2 - viewBox[0]) * scaleX
      const clientY = pageRect.top + (viewBox[3] - (rect[1] + rect[3]) / 2) * scaleY
      const win = doc.defaultView
      const target = doc.elementFromPoint(clientX, clientY)
      if (!target) return { dispatched: false, clientX, clientY, reason: 'no-element' }
      const event = new win.MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
        view: win,
        button: 0,
        clientX,
        clientY,
      })
      target.dispatchEvent(event)
      await new Promise((resolve) => setTimeout(resolve, 350))
      const popup = doc.querySelector('.dsh-rich-popup')
      return {
        dispatched: true,
        clientX,
        clientY,
        targetTag: target.tagName,
        targetClass: String(target.className || '').slice(0, 90),
        popup: Boolean(popup),
        popupText: popup ? String(popup.textContent || '').slice(0, 160) : '',
      }
    }, { writable: false })

    E['/rich-annotations/debug'] = endpoint(async () => {
      const readers = []
      for (const reader of readerList()) {
        const docs = []
        for (const doc of readerDocs(reader)) {
          let app = null
          let wrappedApp = null
          try { app = doc.defaultView && doc.defaultView.PDFViewerApplication } catch (e) { app = null }
          try { wrappedApp = doc.defaultView && doc.defaultView.wrappedJSObject && doc.defaultView.wrappedJSObject.PDFViewerApplication } catch (e) { wrappedApp = null }
          const live = wrappedApp || app
          docs.push({
            href: String((doc.location && doc.location.href) || ''),
            hasApp: Boolean(app),
            hasWrappedApp: Boolean(wrappedApp),
            hasViewer: Boolean(live && live.pdfViewer),
            hasPdfDocument: Boolean(live && live.pdfDocument),
            pageNumber: live && live.pdfViewer ? live.pdfViewer.currentPageNumber : null,
            pages: live && live.pdfViewer ? (live.pdfViewer._pages || []).length : 0,
            frames: doc.querySelectorAll('iframe, frame').length,
            contents: doc.querySelectorAll('div.content[id]').length,
          })
        }
        let picked = null
        try {
          const app = pdfApp(reader)
          picked = app ? { pageNumber: app.pdfViewer.currentPageNumber, pages: (app.pdfViewer._pages || []).length } : null
        } catch (e) {
          picked = { error: String(e && e.message) }
        }
        readers.push({ tabID: reader.tabID, itemID: reader.itemID, picked, docs })
      }
      return { version: pluginVersion, readers, lastMiss: hookAnnotationClicks.lastMiss || null }
    }, { writable: false })

    E['/rich-annotations/list'] = endpoint(async (data) => {
      const attachment = resolveAttachment(data)
      if (!attachment) throw new Error('没有可用的 PDF 附件')
      // The attachment object caches its annotation ids at load time, so a freshly
      // created annotation is invisible there; ask the DB instead.
      let ids = []
      try {
        ids = await Zotero.DB.columnQueryAsync(
          'SELECT itemID FROM itemAnnotations WHERE parentItemID=? ORDER BY itemID',
          attachment.id
        )
      } catch (e) {
        ids = attachment.getAnnotations()
      }
      const items = []
      for (const id of ids) {
        const item = Zotero.Items.get(id)
        if (!item) continue
        const payload = parseComment(item.annotationComment)
        items.push({
          id: item.id,
          key: item.key,
          type: item.annotationType,
          pageLabel: item.annotationPageLabel,
          rich: Boolean(payload),
          title: payload ? (payload.meta.title || '') : '',
          chars: String(item.annotationComment || '').length,
        })
      }
      return { attachmentKey: attachment.key, count: items.length, items }
    }, { writable: false })

    E['/rich-annotations/create'] = endpoint(async (data) => {
      const markdown = String(data.markdown || '').trim()
      if (!markdown) throw new Error('markdown 不能为空')
      const reader = readerList().find((r) => data.attachmentKey ? Zotero.Items.get(r.itemID)?.key === data.attachmentKey : true)
        || readerList()[0]
      if (!reader) throw new Error('没有打开的阅读器')
      const text = buildComment({
        meta: {
          title: data.title || '',
          model: data.model || 'DeepSeek Harness',
          page: data.page ? String(data.page) : String(currentPageIndex(reader) + 1),
          session: data.session || '',
        },
        body: markdown,
      })
      const item = data.annotationKey
        ? Zotero.Items.getByLibraryAndKey(Zotero.Libraries.userLibraryID, data.annotationKey)
        : null
      if (item) {
        await updateAnnotation(item, text)
        return { updated: true, annotationKey: item.key, id: item.id, chars: text.length }
      }
      const created = await createAnnotation(reader, text, currentSelection(reader))
      return {
        created: true,
        annotationKey: created.key,
        id: created.id,
        page: created.annotationPageLabel,
        chars: text.length,
        position: created.__dshPosition,
      }
    })

    E['/rich-annotations/delete'] = endpoint(async (data) => {
      const key = String(data.annotationKey || '')
      if (!key) throw new Error('annotationKey 不能为空')
      const item = Zotero.Items.getByLibraryAndKey(Zotero.Libraries.userLibraryID, key)
      if (!item) throw new Error('找不到批注：' + key)
      const id = item.id
      await item.eraseTx()
      return { deleted: true, annotationKey: key, id }
    })

    E['/rich-annotations/popup'] = endpoint(async () => {
      const out = []
      for (const reader of readerList()) {
        for (const doc of readerDocs(reader)) {
          for (const el of Array.from(doc.querySelectorAll('.annotation-popup, .view-popup'))) {
            out.push({
              href: String((doc.location && doc.location.href) || ''),
              cls: String(el.className),
              attrs: Array.from(el.attributes || []).map((a) => a.name + '=' + String(a.value).slice(0, 60)),
              html: String(el.outerHTML || '').slice(0, 700),
            })
          }
        }
      }
      return { count: out.length, popups: out }
    }, { writable: false })

    E['/rich-annotations/show'] = endpoint(async (data) => {
      const key = String(data.annotationKey || '')
      const item = key
        ? Zotero.Items.getByLibraryAndKey(Zotero.Libraries.userLibraryID, key)
        : null
      if (!item) throw new Error('找不到批注：' + key)
      const payload = parseComment(item.annotationComment)
      if (!payload) throw new Error('这条批注不是富文本批注')
      const reader = readerList().find((r) => Zotero.Items.getByLibraryAndKey(Zotero.Libraries.userLibraryID, item.key)?.parentID === r.itemID)
        || readerList()[0]
      if (!reader) throw new Error('没有打开的阅读器')
      const docs = readerDocs(reader)
      const doc = docs.find((d) => String((d.location && d.location.href) || '').includes('viewer.html')) || docs[0]
      if (!doc) throw new Error('找不到 PDF 文档')
      let pos = item.annotationPosition
      try { if (typeof pos === 'string') pos = JSON.parse(pos) } catch (e) { pos = null }
      const pageIndex = Math.max(0, ((pos && pos.pageIndex) | 0))
      const rect = ((pos && pos.rects && pos.rects[0]) || [0, 0, 0, 0])
      const viewBox = pageGeometry(reader, pageIndex)
      const pageEl = doc.querySelector('.page[data-page-number="' + (pageIndex + 1) + '"]')
      let point = { x: 600, y: 400 }
      if (pageEl) {
        const pageRect = pageEl.getBoundingClientRect()
        const scaleX = pageRect.width / Math.max(1, viewBox[2] - viewBox[0])
        const scaleY = pageRect.height / Math.max(1, viewBox[3] - viewBox[1])
        point = {
          x: pageRect.left + ((rect[0] + rect[2]) / 2 - viewBox[0]) * scaleX,
          y: pageRect.top + (viewBox[3] - (rect[1] + rect[3]) / 2) * scaleY,
        }
      }
      if (data.point && Number.isFinite(Number(data.point.x)) && Number.isFinite(Number(data.point.y))) {
        point = { x: Number(data.point.x), y: Number(data.point.y) }
      }
      const popup = showCardPopup(doc.defaultView, item, payload, point)
      const view = doc.defaultView || Zotero.getMainWindow()
      const box = popup ? popup.getBoundingClientRect() : null
      return {
        shown: Boolean(popup),
        annotationKey: item.key,
        point,
        pageIndex,
        rect: box ? { left: box.left, top: box.top, width: box.width, height: box.height, right: box.right, bottom: box.bottom } : null,
        viewport: { width: view?.innerWidth || 0, height: view?.innerHeight || 0 },
      }
    }, { writable: false })

    E['/rich-annotations/cardtest'] = endpoint(async (data) => {
      const reader = readerList()[0]
      const docs = reader ? readerDocs(reader) : []
      const doc = docs.find((d) => String((d.location && d.location.href) || '').includes('viewer.html')) || docs[0]
      if (!doc) throw new Error('没有打开的阅读器')
      const popup = doc.querySelector('.' + POPUP_CLASS)
      if (!popup) throw new Error('卡片没有打开')
      const before = popup.getBoundingClientRect()
      const head = popup.querySelector('.dsh-rich-head')
      if (!head) throw new Error('卡片没有标题栏')
      const headRect = head.getBoundingClientRect()
      const startX = headRect.left + Math.min(40, headRect.width / 2)
      const startY = headRect.top + headRect.height / 2
      const dx = Number(data.dx ?? 80)
      const dy = Number(data.dy ?? 40)
      const fire = (type, x, y) => {
        const event = new doc.defaultView.PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          clientX: x,
          clientY: y,
          button: 0,
          buttons: type === 'pointerup' ? 0 : 1,
        })
        head.dispatchEvent(event)
      }
      fire('pointerdown', startX, startY)
      fire('pointermove', startX + dx / 2, startY + dy / 2)
      fire('pointermove', startX + dx, startY + dy)
      fire('pointerup', startX + dx, startY + dy)
      const after = popup.getBoundingClientRect()
      const probe = doc.elementFromPoint(after.left + 6, after.top + 6)
      return {
        before: { left: before.left, top: before.top, width: before.width, height: before.height },
        after: { left: after.left, top: after.top, width: after.width, height: after.height },
        moved: {
          dx: Math.round(after.left - before.left),
          dy: Math.round(after.top - before.top),
        },
        topOfCard: probe ? String(probe.className || probe.tagName) : null,
        style: { resize: popup.ownerDocument.defaultView.getComputedStyle(popup).resize },
      }
    }, { writable: false })

    E['/rich-annotations/roundtrip'] = endpoint(async (data) => {
      const markdown = String(data.markdown || '')
      const reader = readerList()[0]
      const docs = reader ? readerDocs(reader) : []
      const doc = docs.find((d) => String((d.location && d.location.href) || '').includes('viewer.html')) || docs[0]
      if (!doc) throw new Error('没有打开的阅读器')
      const html = DSHZoteroMarkdown.markdownToHtml(markdown)
      const back = DSHZoteroMarkdown.htmlToMarkdown(html, doc)
      const html2 = DSHZoteroMarkdown.markdownToHtml(back)
      return { html, markdown: back, html2, same: html === html2 }
    }, { writable: false })

    E['/rich-annotations/editortest'] = endpoint(async (data) => {
      const reader = readerList()[0]
      if (!reader) throw new Error('没有打开的阅读器')
      const doc = (readerDocs(reader).find((d) => String((d.location && d.location.href) || '').includes('viewer.html')) || readerDocs(reader)[0])
      if (!doc) throw new Error('没有阅读器文档')
      const win = doc.defaultView
      const overlay = openEditor(win, {
        item: null,
        reader,
        initialTitle: 'ddd',
      })
      if (!overlay) throw new Error('编辑器没有打开')
      const dialog = overlay.querySelector('.dsh-rich-dialog')
      const wysiwyg = overlay.querySelector('.dsh-rich-wysiwyg')
      const first = dialog.getBoundingClientRect()
      const view = win.getComputedStyle(dialog)
      return {
        ok: true,
        dialog: { w: Math.round(first.width), h: Math.round(first.height), l: Math.round(first.left), t: Math.round(first.top) },
        resize: view.resize,
        overflow: view.overflow,
        richVisible: !!wysiwyg && wysiwyg.offsetParent !== null,
        editable: wysiwyg ? wysiwyg.getAttribute('contenteditable') : null,
        mode: dialog.querySelector('.dsh-rich-tab.active')?.textContent || null,
        tabs: [...dialog.querySelectorAll('.dsh-rich-tab')].map((b) => b.textContent),
      }
    }, { writable: false })

    E['/rich-annotations/editortype'] = endpoint(async (data) => {
      const reader = readerList()[0]
      const doc = reader ? (readerDocs(reader).find((d) => String((d.location && d.location.href) || '').includes('viewer.html')) || readerDocs(reader)[0]) : null
      if (!doc) throw new Error('没有已打开的阅读器')
      const win = doc.defaultView
      const wysiwyg = doc.querySelector('.dsh-rich-wysiwyg')
      if (!wysiwyg) throw new Error('富文本面板没有打开')
      wysiwyg.focus()
      if (data.markdown != null) {
        wysiwyg.innerHTML = DSHZoteroMarkdown.markdownToHtml(String(data.markdown))
        try { renderMath(win, wysiwyg) } catch (e) {}
        for (const node of wysiwyg.querySelectorAll('.math')) node.setAttribute('contenteditable', 'false')
      } else {
        wysiwyg.textContent = String(data.text ?? '')
      }
      wysiwyg.dispatchEvent(new win.Event('input', { bubbles: true }))
      return {
        ok: true,
        markdown: DSHZoteroMarkdown.htmlToMarkdown(wysiwyg, doc),
        blocks: wysiwyg.children.length,
      }
    }, { writable: false })

    E['/rich-annotations/comment'] = endpoint(async (data) => {
      const key = String(data.annotationKey || '')
      const item = key ? Zotero.Items.getByLibraryAndKey(Zotero.Libraries.userLibraryID, key) : null
      if (!item) throw new Error('找不到批注：' + key)
      return {
        ok: true,
        key,
        title: item.annotationComment ? (parseComment(item.annotationComment)?.meta?.title || '') : '',
        comment: item.annotationComment,
        parsed: parseComment(item.annotationComment),
      }
    }, { writable: false })
    E['/rich-annotations/editordom'] = endpoint(async () => {
      const reader = readerList()[0]
      const doc = reader ? (readerDocs(reader).find((d) => String((d.location && d.location.href) || '').includes('viewer.html')) || readerDocs(reader)[0]) : null
      if (!doc) throw new Error('没有已打开的阅读器')
      const dialog = doc.querySelector('.dsh-rich-dialog')
      if (!dialog) throw new Error('编辑器没有打开')
      const rect = dialog.getBoundingClientRect()
      const view = doc.defaultView.getComputedStyle(dialog)
      const wysiwyg = dialog.querySelector('.dsh-rich-wysiwyg')
      return {
        rect: { left: Math.round(rect.left), top: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) },
        resize: view.resize,
        transform: view.transform,
        mode: dialog.querySelector('.dsh-rich-tab.active')?.textContent || null,
        html: wysiwyg ? wysiwyg.innerHTML.slice(0, 400) : null,
        mathNodes: wysiwyg ? wysiwyg.querySelectorAll('.math').length : 0,
        images: wysiwyg ? wysiwyg.querySelectorAll('img').length : 0,
      }
    }, { writable: false })
    E['/rich-annotations/editorclose'] = endpoint(async () => {
      const reader = readerList()[0]
      const doc = reader ? (readerDocs(reader).find((d) => String((d.location && d.location.href) || '').includes('viewer.html')) || readerDocs(reader)[0]) : null
      if (!doc) throw new Error('没有已打开的阅读器')
      const overlay = doc.querySelector('.dsh-rich-overlay')
      if (!overlay) return { closed: false }
      overlay.remove()
      return { closed: true }
    }, { writable: false })

    E['/rich-annotations/editorcommit'] = endpoint(async (data) => {
      const reader = readerList()[0]
      const doc = reader ? (readerDocs(reader).find((d) => String((d.location && d.location.href) || '').includes('viewer.html')) || readerDocs(reader)[0]) : null
      if (!doc) throw new Error('没有已打开的阅读器')
      const dialog = doc.querySelector('.dsh-rich-dialog')
      if (!dialog) throw new Error('编辑器没有打开')
      const wysiwyg = dialog.querySelector('.dsh-rich-wysiwyg')
      const textarea = dialog.querySelector('.dsh-rich-textarea')
      if (!wysiwyg) throw new Error('富文本面板没有打开')
      if (data.markdown != null) {
        wysiwyg.textContent = ''
        wysiwyg.innerHTML = DSHZoteroMarkdown.markdownToHtml(String(data.markdown))
      }
      const buttons = [...dialog.querySelectorAll('button')]
      const save = buttons.find((b) => b.textContent.trim() === '保存')
      if (!save) throw new Error('没有保存按钮')
      save.click()
      return { ok: true }
    }, { writable: false })

    E['/rich-annotations/decorate'] = endpoint(async () => {
      integrateAll()
      let count = 0
      for (const reader of readerList()) {
        for (const doc of readerDocs(reader)) count += decorateDoc(doc)
      }
      return { decorated: count }
    }, { writable: false })

    E['/rich-annotations/render'] = endpoint(async (data) => {
      const markdown = String(data.markdown || '')
      const html = DSHZoteroMarkdown.markdownToHtml(markdown)
      return { html, chars: html.length }
    }, { writable: false })

    E['/rich-annotations/rendertest'] = endpoint(async (data) => {
      const markdown = String(data.markdown || '')
      const reader = readerList()[0]
      const docs = reader ? readerDocs(reader) : []
      const doc = docs.find((d) => String((d.location && d.location.href) || '').includes('viewer.html')) || docs[0]
      if (!doc) throw new Error('没有打开的阅读器')
      ensureStyle(doc)
      const holder = doc.createElement('div')
      holder.className = 'dsh-rich-body'
      holder.style.position = 'fixed'
      holder.style.left = '-9999px'
      doc.body.appendChild(holder)
      const win = doc.defaultView
      const katex = ensureKatex(win)
      renderMarkdownInto(win, holder, markdown)
      const html = String(holder.innerHTML || '')
      const mathCount = holder.querySelectorAll('.dsh-rich-math-block, .dsh-rich-math-inline').length
      const errorCount = holder.querySelectorAll('.dsh-rich-math-error').length
      const mathmlCount = holder.querySelectorAll('math').length
      holder.remove()
      return {
        katex: Boolean(katex),
        mathCount,
        errorCount,
        mathmlCount,
        html: html.slice(0, 600),
      }
    }, { writable: false })
  }

  // ------------------------------------------------------------------- hooks

  async function onStartup(options = {}) {
    if (started) return
    started = true
    rootURI = String(options.rootURI || rootURI || '')
    pluginVersion = String(options.version || pluginVersion || '')
    registerEndpoints()
    log('endpoints registered rootURI=' + rootURI + ' version=' + pluginVersion)
    try {
      Zotero.Prefs.registerObserver(PREF_BASE + 'enabled', () => integrateAll())
    } catch (e) { /* ignore */ }
    // Icons can be dragged to new positions; drop cached rects on any change.
    try {
      annotationNotifierID = Zotero.Notifier.registerObserver({
        notify: (event, type) => {
          if (type === 'annotation') annotationCache.at = 0
        },
      }, ['annotation'], 'dsh-rich-annotations')
    } catch (e) { /* ignore */ }
    registerToolbarListener()
    integrateAll()
    setTimeout(integrateAll, 1200)
    setTimeout(integrateAll, 3000)
    startIntegrateTicker()
  }

  async function onMainWindowLoad(win) {
    // Reader integration is driven by Reader instances; nothing to add here yet.
    void win
  }

  async function onMainWindowUnload(win) {
    try {
      for (const doc of readerDocs({ _iframeWindow: win })) stopObserver(doc)
    } catch (e) { /* ignore */ }
  }

  async function onShutdown() {
    try {
      if (annotationNotifierID !== null) {
        Zotero.Notifier.unregisterObserver(annotationNotifierID)
        annotationNotifierID = null
      }
    } catch (e) { /* ignore */ }
    unregisterToolbarListener()
    for (const reader of readerList()) {
      for (const doc of readerDocs(reader)) stopObserver(doc)
    }
  }

  return {
    hooks: { onStartup, onMainWindowLoad, onMainWindowUnload, onShutdown },
    // exposed for tests / other plugins
    parseComment,
    buildComment,
    openEditor,
    createAnnotation,
    updateAnnotation,
    decorateDoc,
    integrateAll,
    readerDocs,
    currentSelection,
  }
})()

if (typeof Zotero !== 'undefined') Zotero.RichAnnotations = RichAnnotations
