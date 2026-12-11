// Markdown -> Zotero note HTML, with LaTeX kept LITERAL.
//
// Zotero's note editor (resource://zotero/note-editor/editor.js) has native
// math nodes and this is exactly how it serialises them:
//
//   math_inline : <span class="math">$LATEX$</span>
//                 parseDOM: tag "span.math", content trimmed, ONE leading and
//                 trailing "$" stripped, the rest is the LaTeX.
//   math_display: <pre class="math">$$LATEX$$</pre>
//                 parseDOM: tag "pre.math", trims, strips ONE "$$" on each
//                 side, the rest is the LaTeX.
//
// So the delimiters live INSIDE the element and must appear exactly once;
// emitting `<span class="math math-display">$$…$$</span>` made the parser strip
// only one "$", leaving "$LATEX$" for KaTeX, which then failed and showed raw
// red source. Display math must also be a block (`pre`), not a `span`.

var DSHZoteroMarkdown = (function () {
  'use strict'

  // Each entry: { kind: 'display' | 'inline', html }
  const MATH_STORE = []

  function escapeHtml(text) {
    return String(text ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  }

  function decodeEntities(text) {
    return String(text ?? '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
  }

  function stash(html, kind) {
    MATH_STORE.push({ kind: kind || 'inline', html })
    return `\u0000${MATH_STORE.length - 1}\u0001`
  }

  function restore(text) {
    return String(text).replace(/\u0000(\d+)\u0001/g, (match, index) => {
      const entry = MATH_STORE[Number(index)]
      return entry === undefined ? match : entry.html
    })
  }

  // Only a display-math placeholder on its own line: it has to leave the
  // paragraph, because `<pre>` is block-level.
  const LONE_DISPLAY = /^\s*\u0000(\d+)\u0001\s*$/

  function loneDisplayHtml(line) {
    const match = LONE_DISPLAY.exec(line)
    if (!match) return null
    const entry = MATH_STORE[Number(match[1])]
    return entry && entry.kind === 'display' ? entry.html : null
  }

  function inline(text) {
    let out = escapeHtml(text)
    // Code first: its content must stay literal.
    out = out.replace(/`([^`]+)`/g, (m, code) => `<code>${code}</code>`)
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    out = out.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
    out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>')
    out = out.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>')
    return out
  }

  // `![alt](src)` — src must already be data:/file:/http(s) (see expandImages).
  const IMAGE_PATTERN = /!\[([^\]]*)\]\(([^)\s]+)\)/g

  function stashImages(text) {
    return text.replace(IMAGE_PATTERN, (match, alt, src) => {
      const safeAlt = escapeHtml(String(alt || '').trim())
      const safeSrc = escapeHtml(String(src).trim())
      return stash(
        `<img class="dsh-md-image" src="${safeSrc}" alt="${safeAlt}" style="max-width:100%;height:auto"/>`,
        'image',
      )
    })
  }

  function isTableSeparator(line) {
    return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line)
  }

  function splitRow(line) {
    const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
    return trimmed.split('|').map((cell) => cell.trim())
  }

  function blocks(lines) {
    const out = []
    let i = 0

    while (i < lines.length) {
      const line = lines[i]
      const trimmed = line.trim()

      if (!trimmed) { i += 1; continue }

      // A block-level formula stands on its own (Zotero stores it as pre.math).
      const display = loneDisplayHtml(trimmed)
      if (display) {
        out.push(display)
        i += 1
        continue
      }

      // Headings: keep the markdown level so notes carry a real h1/h2/h3 outline
      // (Better Notes / note tools build their table of contents from these tags).
      const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed)
      if (heading) {
        const level = Math.min(heading[1].length, 6)
        out.push(`<h${level}>${inline(heading[2])}</h${level}>`)
        i += 1
        continue
      }

      // Horizontal rule
      if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
        out.push('<hr/>')
        i += 1
        continue
      }

      // Table
      if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        const header = splitRow(trimmed)
        i += 2
        const rows = []
        while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim()) {
          rows.push(splitRow(lines[i]))
          i += 1
        }
        const head = `<tr>${header.map((cell) => `<th>${inline(cell)}</th>`).join('')}</tr>`
        const body = rows.map((row) => `<tr>${row.map((cell) => `<td>${inline(cell)}</td>`).join('')}</tr>`).join('')
        out.push(`<table><thead>${head}</thead><tbody>${body}</tbody></table>`)
        continue
      }

      // Blockquote (consecutive > lines)
      if (/^>\s?/.test(trimmed)) {
        const quote = []
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          quote.push(lines[i].replace(/^\s*>\s?/, ''))
          i += 1
        }
        out.push(`<blockquote>${blocks(quote).join('')}</blockquote>`)
        continue
      }

      // Lists
      const bullet = /^[-*+]\s+(.*)$/
      const ordered = /^(\d+)[.)]\s+(.*)$/
      if (bullet.test(trimmed) || ordered.test(trimmed)) {
        const isOrdered = ordered.test(trimmed)
        const items = []
        while (i < lines.length) {
          const current = lines[i].trim()
          const match = isOrdered ? ordered.exec(current) : bullet.exec(current)
          if (!match) break
          // Support one nesting level through two-space indentation.
          items.push(isOrdered ? match[2] : match[1])
          i += 1
        }
        const tag = isOrdered ? 'ol' : 'ul'
        out.push(`<${tag}>${items.map((item) => `<li>${inline(item)}</li>`).join('')}</${tag}>`)
        continue
      }

      // Paragraph: until a blank line or a block starter.
      const paragraph = []
      while (
        i < lines.length
        && lines[i].trim()
        && !/^(#{1,6}\s|>\s?|[-*+]\s|\d+[.)]\s)/.test(lines[i].trim())
        && !loneDisplayHtml(lines[i].trim())
      ) {
        paragraph.push(lines[i].trim())
        i += 1
      }
      if (paragraph.length) out.push(`<p>${inline(paragraph.join(' '))}</p>`)
    }

    return out
  }

  /**
   * Convert markdown to note HTML. `$$…$$` and `$…$` survive verbatim.
   * @param {string} markdown
   * @returns {string} HTML safe to store in a Zotero note
   */
  function markdownToHtml(markdown) {
    MATH_STORE.length = 0
    let text = String(markdown ?? '').replace(/\r\n?/g, '\n')

    // Math first (both forms), before any escaping. The delimiters are written
    // inside the element exactly once, matching Zotero's own math nodes.
    text = text.replace(/\$\$([\s\S]+?)\$\$/g, (match, body) => stash(
      `<pre class="math">$$${escapeHtml(body.trim())}$$</pre>`,
      'display',
    ))
    text = text.replace(/(?<!\$)\$([^$\n]+?)\$(?!\$)/g, (match, body) => stash(
      `<span class="math">$${escapeHtml(body.trim())}$</span>`,
      'inline',
    ))
    // Fenced code blocks.
    text = text.replace(/```[^\n]*\n([\s\S]*?)```/g, (match, code) => stash(
      `<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`,
      'code',
    ))
    // Images (already resolved to data:/http(s)/file: by expandImages).
    text = stashImages(text)

    const html = blocks(text.split('\n')).join('\n')
    return restore(html)
  }

  /**
   * Fix notes written by earlier versions of this plugin, where display math
   * was emitted as `<span class="math math-display">$$…$$</span>` (and inline
   * math carried an extra class). Zotero's parser strips only one `$` on each
   * side, which left `$LATEX$` for KaTeX and rendered as red source text.
   * @param {string} html note HTML
   * @returns {string} HTML with Zotero-native math nodes
   */
  function normalizeMathHtml(html) {
    let out = String(html ?? '')
    // LaTeX treats a newline as whitespace; Zotero's own nodes are single-line.
    const squash = (body) => String(body).trim().replace(/\s*\n\s*/g, ' ')
    const strip = (body) => squash(body).replace(/^\$+/, '').replace(/\$+$/, '').trim()

    // Display math that sits alone inside a paragraph -> block-level pre.math
    out = out.replace(
      /<p>\s*<span class="math math-display">([\s\S]*?)<\/span>\s*<\/p>/gi,
      (match, inner) => `<pre class="math">${squash(inner)}</pre>`,
    )
    // Any remaining display math span -> pre.math
    out = out.replace(
      /<span class="math math-display">([\s\S]*?)<\/span>/gi,
      (match, inner) => `<pre class="math">${squash(inner)}</pre>`,
    )
    // Inline math: keep exactly one `$` on each side.
    out = out.replace(/<span class="math math-inline">([\s\S]*?)<\/span>/gi, (match, inner) =>
      `<span class="math">$${strip(inner)}$</span>`)
    // Display math: exactly one `$$` pair on each side, single line.
    out = out.replace(/<pre class="math">([\s\S]*?)<\/pre>/gi, (match, inner) =>
      `<pre class="math">$$${strip(inner)}$$</pre>`)

    return out
  }

  /**
   * Older plugin versions shifted markdown levels by one (`#` -> `h2`), so notes
   * written that way have no `h1` at all and outline tooling (Better Notes) ends
   * up with a flat table of contents. Shift them back when the note clearly
   * started at h2.
   * @param {string} html note HTML
   * @returns {string} HTML whose headings start at h1
   */
  function normalizeHeadingLevels(html) {
    const source = String(html ?? '')
    if (/<h1[\s>]/i.test(source)) return source
    if (!/<h2[\s>]/i.test(source)) return source
    const shift = (level) => Math.max(1, Number(level) - 1)
    return source
      .replace(/<h([2-6])([\s>])/gi, (match, level, tail) => `<h${shift(level)}${tail}`)
      .replace(/<\/h([2-6])>/gi, (match, level) => `</h${shift(level)}>`)
  }

  /**
   * Better Notes (bundled in Knowledge4Zotero) builds its outline by splitting
   * the note HTML on newlines and matching `^<h([1-6])…</h…>` per line
   * (`getNoteTree` in its bundle). Notes serialized by Zotero's editor have all
   * blocks on a single line, so every outline entry degenerates into one flat
   * line. Put one block element per line so headings form a real tree.
   * @param {string} html note HTML
   * @returns {string} HTML whose top-level blocks are newline separated
   */
  function normalizeBlockLines(html) {
    const source = String(html ?? '').replace(/\r\n?/g, '\n')
    if (!source) return source
    const withBreaks = source.replace(
      /<(h[1-6]|p|ul|ol|table|blockquote|pre|div|hr)(\s|>)/gi,
      '\n<$1$2',
    )
    return withBreaks.replace(/\n{2,}/g, '\n').replace(/^\n+/, '').replace(/\n+$/, '')
  }

  /** Plain text of a note's HTML, keeping `$$…$$` as written. */
  function htmlToText(html) {
    let text = String(html ?? '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|h[1-6]|tr|blockquote|pre)>/gi, '\n')
      .replace(/<li[^>]*>/gi, '- ')
      .replace(/<hr\s*\/?>/gi, '\n---\n')
      .replace(/<[^>]+>/g, '')
    text = decodeEntities(text)
    return text.replace(/\n{3,}/g, '\n\n').trim()
  }

  /**
   * Serialize rendered note HTML back to markdown. Covers the subset this plugin
   * renders (headings, lists, quotes, code, tables, images, `$…$` math) so the
   * WYSIWYG pane can round-trip what the markdown pane produced.
   * @param {string|Node} html or a DOM node
   * @param {Document} [doc] document used to parse the string
   * @returns {string}
   */
  function htmlToMarkdown(html, doc) {
    let root = html
    if (typeof html === 'string') {
      const owner = doc || (typeof Zotero !== 'undefined' && Zotero.getMainWindow && Zotero.getMainWindow())
      const dom = owner && owner.DOMParser ? new owner.DOMParser() : new DOMParser()
      root = dom.parseFromString(`<div id="dsh-md-root">${html}</div>`, 'text/html')
        .getElementById('dsh-md-root')
      if (!root) return htmlToText(html)
    }
    if (!root) return ''

    const BLOCK_TAGS = new Set([
      'DIV', 'SECTION', 'ARTICLE', 'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
      'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'TABLE', 'HR', 'FIGURE',
    ])
    const escapeText = (text) => String(text)
      .replace(/\\/g, '\\\\')
      .replace(/([*_`[\]])/g, '\\$1')
    const collapse = (text) => text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()

    const inlineOf = (node) => {
      if (node.nodeType === 3) return escapeText(node.nodeValue.replace(/\s+/g, ' '))
      if (node.nodeType !== 1) return ''
      const tag = node.tagName.toUpperCase()
      const tex = node.getAttribute ? node.getAttribute('data-tex') : null
      if (tex != null) {
        return node.getAttribute('data-math-display') === '1' ? `\n\n$$${tex}$$\n\n` : `$${tex}$`
      }
      if (tag === 'BR') return '\n'
      if (tag === 'STRONG' || tag === 'B') return `**${inlineOfChildren(node)}**`
      if (tag === 'EM' || tag === 'I') return `*${inlineOfChildren(node)}*`
      if (tag === 'DEL' || tag === 'S') return `~~${inlineOfChildren(node)}~~`
      if (tag === 'CODE') return `\`${node.textContent.replace(/\n/g, ' ')}\``
      if (tag === 'A') {
        const href = node.getAttribute('href') || ''
        return `[${inlineOfChildren(node)}](${href})`
      }
      if (tag === 'IMG') {
        const alt = node.getAttribute('alt') || ''
        return `![${alt}](${node.getAttribute('src') || ''})`
      }
      if (node.classList && node.classList.contains('math')) {
        const raw = node.textContent.trim()
        const display = node.classList.contains('math-display') || tag === 'PRE'
        if (display) return `\n\n${raw.startsWith('$$') ? raw : `$$${raw}$$`}\n\n`
        return raw.startsWith('$') ? raw : `$${raw}$`
      }
      return inlineOfChildren(node)
    }
    const inlineOfChildren = (node) => Array.from(node.childNodes).map(inlineOf).join('')

    const indent = (text, prefix) => text
      .split('\n')
      .map((line) => (line ? prefix + line : prefix.trimEnd()))
      .join('\n')

    const listOf = (list) => {
      const ordered = list.tagName.toUpperCase() === 'OL'
      const items = Array.from(list.children).filter((child) => child.tagName.toUpperCase() === 'LI')
      return items.map((li, index) => {
        const nested = Array.from(li.children).filter((child) => {
          const tag = child.tagName.toUpperCase()
          return tag === 'UL' || tag === 'OL'
        })
        let text = ''
        for (const child of Array.from(li.childNodes)) {
          const tag = child.nodeType === 1 ? child.tagName.toUpperCase() : ''
          if (tag === 'UL' || tag === 'OL') continue
          text += inlineOf(child)
        }
        text = collapse(text).replace(/\n/g, ' ')
        const marker = ordered ? `${index + 1}. ` : '- '
        let out = marker + text
        for (const sub of nested) {
          out += '\n' + indent(listOf(sub), '  ')
        }
        return out
      }).join('\n')
    }

    const tableOf = (table) => {
      const rows = Array.from(table.querySelectorAll('tr'))
      if (!rows.length) return ''
      const cellsOf = (row) => Array.from(row.children).map((cell) => collapse(inlineOf(cell)).replace(/\n/g, ' ').replace(/\|/g, '\\|'))
      const header = cellsOf(rows[0])
      const body = rows.slice(1).map(cellsOf)
      const lines = [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`]
      for (const row of body) lines.push(`| ${row.join(' | ')} |`)
      return lines.join('\n')
    }

    const walk = (node) => {
      const parts = []
      let buffer = ''
      const flush = () => {
        const text = buffer.replace(/[ \t]+\n/g, '\n').replace(/[ \t]{2,}/g, ' ').trim()
        if (text) parts.push(text)
        buffer = ''
      }
      const BLOCK_STARTERS = new Set([
        'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'PRE', 'UL', 'OL',
        'TABLE', 'BLOCKQUOTE', 'DIV', 'SECTION', 'ARTICLE', 'FIGURE', 'P',
      ])
      for (const child of Array.from(node.childNodes)) {
        if (child.nodeType === 3) {
          buffer += escapeText(child.nodeValue.replace(/\s+/g, ' '))
          continue
        }
        if (child.nodeType !== 1) continue
        const tag = child.tagName.toUpperCase()
        if (tag === 'STYLE' || tag === 'SCRIPT') continue
        const childTex = child.getAttribute ? child.getAttribute('data-tex') : null
        if (childTex != null) {
          if (child.getAttribute('data-math-display') === '1') {
            flush()
            parts.push(`$$${childTex}$$`)
          }
          else {
            buffer += `$${childTex}$`
          }
          continue
        }
        if (BLOCK_STARTERS.has(tag)) {
          flush()
          if (/^H[1-6]$/.test(tag)) {
            parts.push('#'.repeat(Number(tag[1])) + ' ' + collapse(inlineOfChildren(child)).replace(/\n/g, ' '))
          } else if (tag === 'HR') {
            parts.push('---')
          } else if (tag === 'PRE') {
            if (child.classList && child.classList.contains('math')) {
              const raw = child.textContent.trim()
              parts.push(raw.startsWith('$$') ? raw : `$$${raw}$$`)
            } else {
              const code = child.textContent.replace(/\n$/, '')
              parts.push('```\n' + code + '\n```')
            }
          } else if (tag === 'UL' || tag === 'OL') {
            parts.push(listOf(child))
          } else if (tag === 'TABLE') {
            parts.push(tableOf(child))
          } else if (tag === 'BLOCKQUOTE') {
            const inner = walk(child)
            parts.push(inner.split('\n').map((line) => (line ? '> ' + line : '>')).join('\n'))
          } else {
            const inner = collapse(walk(child))
            if (inner) parts.push(inner)
          }
          continue
        }
        buffer += inlineOf(child)
      }
      flush()
      return parts.join('\n\n')
    }

    return walk(root).replace(/\n{3,}/g, '\n\n').trim()
  }

  function imageMime(pathOrName) {
    const name = String(pathOrName || '').split(/[?#]/)[0].toLowerCase()
    if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg'
    if (name.endsWith('.gif')) return 'image/gif'
    if (name.endsWith('.webp')) return 'image/webp'
    if (name.endsWith('.svg')) return 'image/svg+xml'
    if (name.endsWith('.bmp')) return 'image/bmp'
    return 'image/png'
  }

  function bytesToDataUrl(bytes, mime) {
    // Zotero.File.getBinaryContentsAsync returns a *binary string*; HTTP with
    // responseType 'arraybuffer' returns an ArrayBuffer; acceptance both.
    if (typeof bytes === 'string') {
      return `data:${mime};base64,${btoa(bytes)}`
    }
    const view = bytes instanceof Uint8Array
      ? bytes
      : new Uint8Array(bytes instanceof ArrayBuffer ? bytes : bytes.buffer || bytes)
    let binary = ''
    const chunk = 0x8000
    for (let index = 0; index < view.length; index += chunk) {
      binary += String.fromCharCode.apply(null, view.subarray(index, index + chunk))
    }
    return `data:${mime};base64,${btoa(binary)}`
  }

  function filePathOf(src) {
    return String(src || '').replace(/^file:\/\//i, '').replace(/^\/([A-Za-z]:[\\/])/, '$1')
  }

  /**
   * Turn one markdown image source into something Zotero can store inline:
   * data URLs pass through, `zotero:KEY` becomes the attachment's bytes, local
   * paths and http(s) URLs are read and inlined as base64.
   * @param {string} src
   * @returns {Promise<string|null>}
   */
  async function resolveImageSource(src) {
    const value = String(src || '').trim()
    if (!value) return null
    if (/^data:/i.test(value)) return value

    if (/^zotero:/i.test(value)) {
      const key = value.slice('zotero:'.length).trim()
      const item = key ? Zotero.Items.getByLibraryAndKey(Zotero.Libraries.userLibraryID, key) : null
      if (!item) throw new Error(`找不到图片附件：${key}`)
      const path = await item.getFilePathAsync()
      if (!path) throw new Error(`图片附件没有本地文件：${key}`)
      const bytes = await Zotero.File.getBinaryContentsAsync(path)
      return bytesToDataUrl(bytes, imageMime(path))
    }

    if (/^https?:/i.test(value)) {
      const response = await Zotero.HTTP.request('GET', value, { responseType: 'arraybuffer' })
      const bytes = new Uint8Array(response.response)
      return bytesToDataUrl(bytes, imageMime(value))
    }

    const path = filePathOf(value)
    const bytes = await Zotero.File.getBinaryContentsAsync(path)
    return bytesToDataUrl(bytes, imageMime(path))
  }

  /**
   * Rewrite every `![alt](local source)` into an inline data URL so the note /
   * annotation keeps the picture after sync. Unresolvable sources are left as-is
   * and the caller reports them.
   * @param {string} markdown
   * @param {{ resolve?: (src: string) => Promise<string|null> }} [options]
   * @returns {Promise<{ markdown: string, images: number, failed: string[] }>}
   */
  async function expandImages(markdown, options = {}) {
    const resolve = typeof options.resolve === 'function' ? options.resolve : resolveImageSource
    let text = String(markdown ?? '')
    const targets = []
    text.replace(IMAGE_PATTERN, (match, alt, src) => {
      targets.push(String(src).trim())
      return match
    })
    const failed = []
    const resolved = new Map()
    for (const src of targets) {
      if (!src || resolved.has(src) || failed.includes(src)) continue
      if (/^data:/i.test(src)) {
        resolved.set(src, src)
        continue
      }
      try {
        const dataUrl = await resolve(src)
        if (dataUrl) resolved.set(src, dataUrl)
        else failed.push(src)
      }
      catch (error) {
        failed.push(src)
      }
    }
    let count = 0
    text = text.replace(IMAGE_PATTERN, (match, alt, src) => {
      const key = String(src).trim()
      const dataUrl = resolved.get(key)
      if (!dataUrl) return match
      count += 1
      return `![${alt}](${dataUrl})`
    })
    return { markdown: text, images: count, failed }
  }

  return {
    markdownToHtml,
    expandImages,
    resolveImageSource,
    imageMime,
    normalizeMathHtml,
    normalizeHeadingLevels,
    normalizeBlockLines,
    htmlToText,
    htmlToMarkdown,
    escapeHtml,
  }
})()

if (typeof module !== 'undefined' && module.exports) module.exports = DSHZoteroMarkdown
