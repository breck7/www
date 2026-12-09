#!/usr/bin/env node
// Clones https://info.cern.ch/hypertext/WWW/ (breadth-first from TheProject.html) into Scroll files.
// Usage: node scripts/clone.js [--fetch-only] [--cache DIR] [--cap 1500]
// Raw pages are cached in DIR (default: /tmp/www-clone-cache) so conversion can be re-run offline.
const { execFileSync } = require("child_process")
const fs = require("fs")
const path = require("path")

const ROOT = "https://info.cern.ch/hypertext/WWW/"
const START = ROOT + "TheProject.html"
const args = process.argv.slice(2)
const arg = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback)
const cacheDir = arg("--cache", "/tmp/www-clone-cache")
const cap = parseInt(arg("--cap", "1500"))
const outDir = path.join(__dirname, "..")
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

// Hash names: the Mac filesystem is case-insensitive but the site is not.
const cachePath = url => path.join(cacheDir, require("crypto").createHash("sha1").update(url).digest("hex"))
const strip = url => url.split("#")[0]

function fetchPage(url) {
 // returns {status, type, body}
 const p = cachePath(url)
 if (fs.existsSync(p + ".meta")) return { ...JSON.parse(fs.readFileSync(p + ".meta", "utf8")), body: fs.existsSync(p) ? fs.readFileSync(p, "latin1") : "" }
 sleep(300)
 fs.mkdirSync(path.dirname(p), { recursive: true })
 let out
 try {
  out = execFileSync("curl", ["-k", "-s", "-L", "-m", "30", "-o", p, "-w", "%{http_code} %{content_type}", url], { encoding: "utf8" })
 } catch (e) {
  out = "000 error"
 }
 const [status, ...type] = out.split(" ")
 const meta = { status: parseInt(status), type: type.join(" ") }
 fs.writeFileSync(p + ".meta", JSON.stringify(meta))
 return { ...meta, body: fs.existsSync(p) ? fs.readFileSync(p, "latin1") : "" }
}

function links(html, base) {
 const found = []
 const re = /<A\b[^>]*?\bHREF\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi
 let m
 while ((m = re.exec(html))) {
  const href = (m[1] ?? m[2] ?? m[3]).trim()
  if (!href || /^(mailto|telnet|ftp|news|gopher|wais|nntp|file):/i.test(href)) {
   if (href) found.push({ href, abs: href, skip: "scheme" })
   continue
  }
  try {
   found.push({ href, abs: new URL(href, base).href })
  } catch (e) {
   found.push({ href, abs: href, skip: "bad url" })
  }
 }
 return found
}

function crawl() {
 const queue = [START]
 const seen = new Set([START])
 const pages = new Map() // url -> html
 const skipped = []
 while (queue.length) {
  if (pages.size >= cap) break
  const url = queue.shift()
  const r = fetchPage(url)
  if (r.status !== 200) {
   skipped.push({ url, reason: "HTTP " + r.status })
   continue
  }
  if (!/text\/html/i.test(r.type)) {
   skipped.push({ url, reason: "non-HTML (" + r.type + ")" })
   continue
  }
  const title = (r.body.match(/<title>([^<]*)/i) || [])[1] || ""
  if (/^\s*[345]\d\d\s/.test(title)) {
   skipped.push({ url, reason: "server error page (" + title.trim() + ")" })
   continue
  }
  pages.set(url, r.body)
  for (const l of links(r.body, url)) {
   if (l.skip) continue
   const u = strip(l.abs)
   if (!u.startsWith(ROOT)) continue
   if (seen.has(u)) continue
   seen.add(u)
   queue.push(u)
  }
 }
 return { pages, skipped, remaining: queue.length }
}

// ---------- HTML 2.0-era tokenizer ----------
const RAW_ELEMENTS = new Set(["XMP", "LISTING", "PLAINTEXT"])
function tokenize(html) {
 const tokens = []
 let i = 0
 const n = html.length
 let text = ""
 const flush = () => {
  if (text) tokens.push({ type: "text", text })
  text = ""
 }
 while (i < n) {
  const c = html[i]
  if (c !== "<") {
   text += c
   i++
   continue
  }
  if (html.startsWith("<!--", i)) {
   const end = html.indexOf("-->", i + 4)
   i = end < 0 ? n : end + 3
   continue
  }
  if (html[i + 1] === "!" || html[i + 1] === "?") {
   const end = html.indexOf(">", i)
   i = end < 0 ? n : end + 1
   continue
  }
  const m = /^<(\/?)([A-Za-z][A-Za-z0-9.-]*)/.exec(html.slice(i, i + 64))
  if (!m) {
   text += "&lt;"
   i++
   continue
  }
  // read to the closing > honoring quotes
  let j = i + m[0].length
  let quote = null
  while (j < n) {
   const ch = html[j]
   if (quote) {
    if (ch === quote) quote = null
   } else if (ch === '"' || ch === "'") quote = ch
   else if (ch === ">") break
   j++
  }
  const inner = html.slice(i + m[0].length, j)
  i = j + 1
  flush()
  const name = m[2].toUpperCase()
  if (m[1]) {
   tokens.push({ type: "close", name })
   continue
  }
  const attrs = {}
  const re = /([A-Za-z][A-Za-z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g
  let a
  while ((a = re.exec(inner))) attrs[a[1].toUpperCase()] = (a[2] ?? a[3] ?? a[4] ?? "").trim()
  if (RAW_ELEMENTS.has(name)) {
   let end = -1
   let endLen = 0
   if (name !== "PLAINTEXT") {
    const rm = new RegExp("</" + name + "\\s*>", "i").exec(html.slice(i))
    if (rm) {
     end = i + rm.index
     endLen = rm[0].length
    }
   }
   const body = end < 0 ? html.slice(i) : html.slice(i, end)
   i = end < 0 ? n : end + endLen
   tokens.push({ type: "raw", name, text: body })
   continue
  }
  tokens.push({ type: "open", name, attrs })
 }
 flush()
 return tokens
}

// ---------- block parser ----------
const HEADINGS = new Set(["H1", "H2", "H3", "H4", "H5", "H6"])
const LISTS = new Set(["DL", "UL", "OL", "MENU", "DIR"])
const ITEMS = new Set(["DT", "DD", "LI"])
const INLINE = new Set(["A", "B", "I", "EM", "STRONG", "CODE", "TT", "CITE", "DFN", "KBD", "SAMP", "VAR", "U", "SUB", "SUP", "BIG", "SMALL"])
const INLINE_ALIAS = {} // unknown tags (HP1, HP2, TYPEWRITER, ...) are dropped, as browsers render them
const IGNORED = new Set(["HTML", "HEAD", "HEADER", "BODY", "NEXTID", "ISINDEX", "LINK", "BASE", "META", "TITLE"])
const BLOCK_STARTS = new Set([...HEADINGS, ...LISTS, "P", "ADDRESS", "PRE", "HR", "BLOCKQUOTE", "CENTER"])

const esc = s => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
const escAttr = s => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;")
const collapse = s => s.replace(/\s+/g, " ")

function parse(tokens, linkFn) {
 // returns { title, blocks }
 let title = ""
 let i = 0
 const blocks = []
 const peek = () => tokens[i]

 // inline serializer: collects until stop(token) is true; returns html string. Does not consume the stop token.
 function inline(stop) {
  const out = []
  const open = []
  while (i < tokens.length) {
   const t = tokens[i]
   if (stop && stop(t)) break
   i++
   if (t.type === "text") out.push(collapse(t.text))
   else if (t.type === "raw") out.push("<pre>" + esc(t.text.replace(/^\n/, "")) + "</pre>")
   else if (t.type === "open") {
    const name = INLINE_ALIAS[t.name] || t.name
    if (INLINE.has(name)) {
     const tag = name.toLowerCase()
     if (name === "A") {
      let attrs = ""
      if (t.attrs.NAME !== undefined) attrs += ` name="${escAttr(t.attrs.NAME)}"`
      if (t.attrs.HREF !== undefined) attrs += ` href="${escAttr(linkFn(t.attrs.HREF))}"`
      out.push(`<a${attrs}>`)
     } else out.push(`<${tag}>`)
     open.push(tag)
    } else if (t.name === "BR") out.push("<br>")
    else if (t.name === "P") out.push("<p>")
    else if (t.name === "HR") out.push("<hr>")
    else if (HEADINGS.has(t.name) || LISTS.has(t.name) || ITEMS.has(t.name) || t.name === "ADDRESS" || t.name === "PRE" || t.name === "BLOCKQUOTE") {
     // nested block inside an item: pass through as raw html
     out.push(`<${t.name.toLowerCase()}>`)
     open.push(t.name.toLowerCase())
    }
   } else if (t.type === "close") {
    const name = INLINE_ALIAS[t.name] || t.name
    const tag = name.toLowerCase()
    const k = open.lastIndexOf(tag)
    if (k >= 0) {
     while (open.length > k) out.push(`</${open.pop()}>`)
    }
   }
  }
  while (open.length) out.push(`</${open.pop()}>`)
  return out.join("").replace(/^ +| +$/g, "")
 }

 const isBlockStart = t => t.type === "open" && BLOCK_STARTS.has(t.name)
 const isBlockEnd = t => t.type === "raw" || isBlockStart(t) || (t.type === "open" && t.name === "TITLE")

 while (i < tokens.length) {
  const t = tokens[i]
  if (t.type === "open" && t.name === "TITLE") {
   i++
   let s = ""
   while (i < tokens.length && !(tokens[i].type === "close" && tokens[i].name === "TITLE") && tokens[i].type === "text") s += tokens[i++].text
   if (tokens[i] && tokens[i].type === "close" && tokens[i].name === "TITLE") i++
   if (!title) title = collapse(s).trim()
   continue
  }
  if (t.type === "open" && IGNORED.has(t.name)) {
   i++
   continue
  }
  if (t.type === "close" && (IGNORED.has(t.name) || t.name === "P" || t.name === "A")) {
   i++
   continue
  }
  if (t.type === "open" && t.name === "P") {
   i++
   continue
  }
  if (t.type === "raw") {
   i++
   blocks.push({ kind: "pre", text: t.text.replace(/^\r?\n/, ""), escape: true })
   continue
  }
  if (t.type === "open" && t.name === "PRE") {
   i++
   // PRE content keeps whitespace; gather tokens until </PRE>
   let html = ""
   const open = []
   while (i < tokens.length && !(tokens[i].type === "close" && tokens[i].name === "PRE")) {
    const u = tokens[i++]
    if (u.type === "text") html += u.text
    else if (u.type === "open") {
     const name = INLINE_ALIAS[u.name] || u.name
     if (name === "A") {
      let attrs = ""
      if (u.attrs.NAME !== undefined) attrs += ` name="${escAttr(u.attrs.NAME)}"`
      if (u.attrs.HREF !== undefined) attrs += ` href="${escAttr(linkFn(u.attrs.HREF))}"`
      html += `<a${attrs}>`
      open.push("a")
     } else if (INLINE.has(name)) {
      html += `<${name.toLowerCase()}>`
      open.push(name.toLowerCase())
     }
    } else if (u.type === "close") {
     const tag = (INLINE_ALIAS[u.name] || u.name).toLowerCase()
     const k = open.lastIndexOf(tag)
     if (k >= 0) while (open.length > k) html += `</${open.pop()}>`
    }
   }
   while (open.length) html += `</${open.pop()}>`
   if (tokens[i]) i++
   blocks.push({ kind: "pre", text: html.replace(/^\r?\n/, ""), escape: false })
   continue
  }
  if (t.type === "open" && t.name === "HR") {
   i++
   blocks.push({ kind: "hr" })
   continue
  }
  if (t.type === "open" && HEADINGS.has(t.name)) {
   i++
   const level = t.name
   const html = inline(u => (u.type === "close" && u.name === level) || isBlockEnd(u))
   if (tokens[i] && tokens[i].type === "close" && tokens[i].name === level) i++
   blocks.push({ kind: "heading", level: +level[1], html })
   continue
  }
  if (t.type === "open" && t.name === "ADDRESS") {
   i++
   const html = inline(u => (u.type === "close" && u.name === "ADDRESS") || u.type === "raw")
   if (tokens[i] && tokens[i].type === "close" && tokens[i].name === "ADDRESS") i++
   blocks.push({ kind: "address", html })
   continue
  }
  if (t.type === "open" && t.name === "BLOCKQUOTE") {
   i++
   const html = inline(u => (u.type === "close" && u.name === "BLOCKQUOTE") || u.type === "raw")
   if (tokens[i] && tokens[i].type === "close" && tokens[i].name === "BLOCKQUOTE") i++
   blocks.push({ kind: "raw", html: `<blockquote>${html}</blockquote>` })
   continue
  }
  if (t.type === "open" && LISTS.has(t.name)) {
   i++
   const list = t.name
   const items = []
   let depth = 0
   // collect items until the matching close tag; nested lists are kept inside items as raw html
   const itemStop = u => {
    if (u.type === "close" && u.name === list) return true
    if (u.type === "open" && ITEMS.has(u.name)) return true
    return false
   }
   // leading text before the first item (rare): treat as an item-less paragraph
   const lead = inline(u => itemStop(u) || isBlockEnd(u))
   if (lead) items.push({ tag: list === "DL" ? "dd" : "li", html: lead })
   while (i < tokens.length) {
    const u = tokens[i]
    if (u.type === "close" && u.name === list) {
     i++
     break
    }
    if (u.type === "open" && ITEMS.has(u.name)) {
     i++
     // an item runs until the next item tag of the same list or the list's close. Nested lists are consumed inside.
     const html = inlineItem(list)
     items.push({ tag: u.name.toLowerCase(), html })
     continue
    }
    if (u.type === "close") {
     i++
     continue
    }
    // stray content
    const stray = inline(v => itemStop(v))
    if (stray) items.push({ tag: list === "DL" ? "dd" : "li", html: stray })
    else i++
   }
   blocks.push({ kind: "list", list: list.toLowerCase(), items })
   continue
  }
  // plain content
  const html = inline(u => isBlockEnd(u) || (u.type === "open" && ITEMS.has(u.name)))
  if (html) blocks.push({ kind: "para", html })
  else if (i < tokens.length && tokens[i] === t) i++
  continue
 }

 // item content: like inline(), but nested lists/items are consumed with depth tracking
 function inlineItem(list) {
  let depth = 0
  const out = []
  const open = []
  while (i < tokens.length) {
   const t = tokens[i]
   if (t.type === "close" && t.name === list && depth === 0) break
   if (t.type === "open" && ITEMS.has(t.name) && depth === 0) break
   i++
   if (t.type === "text") out.push(collapse(t.text))
   else if (t.type === "raw") out.push("<pre>" + esc(t.text.replace(/^\n/, "")) + "</pre>")
   else if (t.type === "open") {
    const name = INLINE_ALIAS[t.name] || t.name
    if (INLINE.has(name)) {
     const tag = name.toLowerCase()
     if (name === "A") {
      let attrs = ""
      if (t.attrs.NAME !== undefined) attrs += ` name="${escAttr(t.attrs.NAME)}"`
      if (t.attrs.HREF !== undefined) attrs += ` href="${escAttr(linkFn(t.attrs.HREF))}"`
      out.push(`<a${attrs}>`)
     } else out.push(`<${tag}>`)
     open.push(tag)
    } else if (t.name === "BR") out.push("<br>")
    else if (t.name === "P") out.push("<p>")
    else if (t.name === "HR") out.push("<hr>")
    else if (LISTS.has(t.name)) {
     depth++
     out.push(`<${t.name.toLowerCase()}>`)
     open.push(t.name.toLowerCase())
    } else if (ITEMS.has(t.name)) {
     // item of a nested list: close any previous item first
     while (open.length && ITEMS.has(open[open.length - 1].toUpperCase())) out.push(`</${open.pop()}>`)
     out.push(`<${t.name.toLowerCase()}>`)
     open.push(t.name.toLowerCase())
    } else if (HEADINGS.has(t.name) || t.name === "ADDRESS" || t.name === "BLOCKQUOTE") {
     out.push(`<${t.name.toLowerCase()}>`)
     open.push(t.name.toLowerCase())
    }
   } else if (t.type === "close") {
    const name = INLINE_ALIAS[t.name] || t.name
    const tag = name.toLowerCase()
    const k = open.lastIndexOf(tag)
    if (k >= 0) {
     while (open.length > k) {
      const popped = open.pop()
      out.push(`</${popped}>`)
     }
     if (LISTS.has(t.name)) depth--
    }
   }
  }
  while (open.length) out.push(`</${open.pop()}>`)
  return out.join("").replace(/^ +| +$/g, "")
 }
 return { title, blocks }
}

// ---------- Scroll emitter ----------
// Scroll turns _x_, *x*, `x` and bare scheme://urls in text into markup, so escape them (entities render the same).
function scrollSafe(line) {
 return line
  .split(/(<[^>]*>)/)
  .map(part => (part.startsWith("<") && part.endsWith(">") ? part.replace(/_/g, "&#95;").replace(/\*/g, "&#42;").replace(/`/g, "&#96;") : part.replace(/_/g, "&#95;").replace(/\*/g, "&#42;").replace(/`/g, "&#96;").replace(/:\/\//g, "&#58;//")))
  .join("")
}
const oneLine = s => s.replace(/\s*\n\s*/g, " ")
const GENERIC_HEADINGS = new Set([1, 2, 3, 4])

function rawBlock(html) {
 // verbatim Scroll `html` block: indent one space; blank lines become a single space
 return "html\n" + html.split(/\r?\n/).map(l => " " + l.replace(/\s+$/, "")).join("\n")
}

function emitBlocks(blocks) {
 const out = []
 for (const b of blocks) {
  if (b.kind === "heading") {
   if (GENERIC_HEADINGS.has(b.level)) out.push(`h${b.level} ${scrollSafe(b.html)}`)
   else out.push(`html <h${b.level}>${b.html}</h${b.level}>`)
  } else if (b.kind === "para") out.push(`p ${scrollSafe(b.html)}`)
  else if (b.kind === "hr") out.push("html <hr>")
  else if (b.kind === "address") out.push(`html <address>${b.html}</address>`)
  else if (b.kind === "raw") out.push(`html ${b.html}`)
  else if (b.kind === "pre") {
   const body = b.escape ? esc(b.text) : b.text
   out.push(rawBlock("<pre>" + body.replace(/\s+$/, "") + "</pre>"))
  } else if (b.kind === "list") {
   if (["dl", "ul", "ol"].includes(b.list)) {
    out.push(b.list + "\n" + b.items.map(it => ` ${it.tag} ${scrollSafe(it.html)}`).join("\n"))
   } else {
    out.push(rawBlock(`<${b.list}>` + b.items.map(it => `<${it.tag}>${it.html}</${it.tag}>`).join("") + `</${b.list}>`))
   }
  }
 }
 return out.join("\n\n")
}

// ---------- site layout ----------
const outHtmlPath = url => {
 const rel = url.slice(ROOT.length)
 return rel === "TheProject.html" ? "index.html" : /\.html$/.test(rel) ? rel : rel + ".html"
}
const outScrollPath = url => (outHtmlPath(url) === "index.html" ? "readme.scroll" : outHtmlPath(url).replace(/\.html$/, ".scroll"))

const SITE_SCROLL = `importOnly
buildHtml
metaTags
css
 html, body { background: #fff; color: #000; }
 body { margin: 8px; padding: 0; font-family: "Times New Roman", Times, serif; font-size: 16px; line-height: normal; }
 h1 { font-size: 2em; font-weight: bold; margin: 0.67em 0; color: #000; }
 h2 { font-size: 1.5em; margin: 0.83em 0; color: #000; }
 h3 { font-size: 1.17em; margin: 1em 0; color: #000; }
 h4 { font-size: 1em; margin: 1.33em 0; color: #000; }
 h5 { font-size: 0.83em; margin: 1.67em 0; }
 h6 { font-size: 0.67em; margin: 2.33em 0; }
 p, .scrollParagraph { margin: 1em 0; text-align: left; }
 a { color: #00e; text-decoration: underline; }
 dl, ul, ol { margin: 1em 0; }
 dd { margin-left: 40px; }
 ul, ol { padding-left: 40px; }
 pre { font-family: monospace; margin: 1em 0; }
 address { font-style: italic; }
 .copyNote { margin-top: 2em; font-size: 0.85em; color: #555; }
 .copyNote a { color: #555; }
`

const PROCEDURE = `
// Procedures
// Build everything (this folder and every subfolder, same as CI): node /Users/breck/scroll/scroll.js list | node /Users/breck/scroll/scroll.js build
// Re-run the clone: node scripts/clone.js. It crawls https://info.cern.ch/hypertext/WWW/ breadth-first from TheProject.html,
//  keeps raw pages in /tmp/www-clone-cache (so a re-run is offline), rewrites every .scroll file below (except site.scroll), then you rebuild.
//  Options: --fetch-only, --cache DIR, --cap N (page limit, default 1500). curl -k is used because CERN's TLS certificate has expired.
// Layout: each original page WWW/A/B.html is A/B.scroll and builds to A/B.html. TheProject.html is readme.scroll and builds to index.html (links to TheProject.html are rewritten to index.html).
// Shared look: site.scroll (importOnly) holds the plain browser-default CSS; every page imports it. No external fonts, scripts or styles.
// Inline links are raw <a> tags (Scroll's own URL syntax would show the URL as the text), and _ * \` characters are written as entities so Scroll does not format them.
// Links to cloned pages are relative. Links to anything else stay absolute info.cern.ch URLs. Pages that are 404 on info.cern.ch are not cloned.
// Skipped URLs from the last run are listed in skipped.txt.
`

function relativeHref(fromOut, toOut) {
 const r = path.posix.relative(path.posix.dirname(fromOut), toOut)
 return r || path.posix.basename(toOut)
}

function convertAll(pages) {
 const cloned = new Set(pages.keys())
 const written = []
 const seenOut = new Map()
 for (const [url, html] of pages) {
  const out = outScrollPath(url)
  const key = out.toLowerCase()
  if (seenOut.has(key)) throw new Error(`output collision: ${url} and ${seenOut.get(key)} -> ${out}`)
  seenOut.set(key, url)
  const fromOut = outHtmlPath(url)
  const linkFn = href => {
   if (href.startsWith("#")) return href
   if (/^(mailto|telnet|ftp|news|gopher|wais|nntp|file):/i.test(href)) return href
   let abs
   try {
    abs = new URL(href, url)
   } catch (e) {
    return href
   }
   const frag = abs.hash
   const base = abs.href.slice(0, abs.href.length - frag.length)
   if (cloned.has(base)) return relativeHref(fromOut, outHtmlPath(base)) + frag
   return abs.href
  }
  const { title, blocks } = parse(tokenize(html), linkFn)
  const isIndex = out === "readme.scroll"
  const depth = path.posix.dirname(out) === "." ? 0 : out.split("/").length - 1
  const importLine = "../".repeat(depth) + "site.scroll"
  const orig = url
  const note = isIndex
    ? `p This is a Scroll copy of the first web page. <a href="${orig}">Original at info.cern.ch</a>`
    : `p This is a Scroll copy of <a href="${orig}">${orig.replace(/^https:\/\//, "")}</a>`
  const head = [`title ${scrollSafe(title || path.posix.basename(out, ".scroll"))}`]
  if (isIndex) head.push("description A Scroll copy of the first web page, The World Wide Web project, by Tim Berners-Lee at CERN.", "permalink index.html", "openGraphImage og.png")
  const text = head.join("\n") + "\n" + importLine + "\n\n" + emitBlocks(blocks) + "\n\nhtml <hr>\n" + note + "\n addClass copyNote\n" + (isIndex ? PROCEDURE : "")
  const file = path.join(outDir, out)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  written.push(out)
 }
 fs.writeFileSync(path.join(outDir, "site.scroll"), SITE_SCROLL)
 return written
}

module.exports = { ROOT, START, crawl, links, strip, fetchPage, tokenize, parse, convertAll, outHtmlPath }

if (require.main === module) {
 const { pages, skipped, remaining } = crawl()
 console.log(`pages: ${pages.size}, skipped: ${skipped.length}, remaining in queue: ${remaining}`)
 fs.writeFileSync(path.join(outDir, "skipped.txt"), skipped.map(s => `${s.url}\t${s.reason}`).join("\n") + "\n")
 if (args.includes("--fetch-only")) process.exit(0)
 const written = convertAll(pages)
 console.log(`wrote ${written.length} .scroll files (+ site.scroll)`)
}
