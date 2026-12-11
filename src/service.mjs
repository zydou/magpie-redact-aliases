// The page's local service: the part of the plugin that runs in magpie's
// Bun host, outside the page's sandbox, and the only part that can touch
// settings.json. The page (sandboxed to allow-scripts, connect-src none)
// reaches it two ways and both end here: magpie's own proxy under the
// page's token (magpie web, where 127.0.0.1 is the server's loopback), or
// a direct fetch to 127.0.0.1:<port> from the desktop window — which is
// why this service checks the Host and Origin the way magpie's proxy
// does, and why it answers CORS for an opaque (null) origin only.
//
// It reads and writes exactly two keys of settings.json — redactWords and
// redactAliases — and nothing else, so the file the gateway's own save
// wrote is rewritten with only those keys changed. The gateway re-reads
// settings.json on each request (settings.Shared), so a write here takes
// effect on the next request, no restart involved.

import fs from "node:fs"
import http from "node:http"
import { checkAliases } from "./aliases.mjs"

const MAX_BODY = 64 * 1024

// stateView is what the page needs and nothing else: the word list, the
// two matching switches as they stand, and the stand-in table. The rest
// of settings.json (keys, addresses, tokens) never leaves this process.
export function stateView(obj) {
  const aliases = obj.redactAliases && typeof obj.redactAliases === "object" && !Array.isArray(obj.redactAliases)
    ? obj.redactAliases
    : {}
  return {
    words: Array.isArray(obj.redactWords) ? obj.redactWords.map(String) : [],
    wordsAnyCase: obj.redactWordsAnyCase === true,
    wordsWhole: obj.redactWordsWhole === true,
    aliases,
  }
}

function readSettings(file) {
  let raw
  try {
    raw = fs.readFileSync(file, "utf8")
  } catch (e) {
    if (e && e.code === "ENOENT") return {} // magpie treats a missing file as defaults
    throw e
  }
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1) // a BOM, as magpie's reader takes
  const obj = JSON.parse(raw)
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error(`${file} 不是一个 JSON 对象`)
  return obj
}

// writeSettings replaces the file whole, atomically: a temp file in the
// same folder, synced, renamed over — a reader (the gateway, per request)
// sees the old file or the new one, never half of either. The file's mode
// is kept (settings.json is 0600 where magpie wrote it).
function writeSettings(file, obj) {
  let mode = 0o600
  try { mode = fs.statSync(file).mode & 0o777 } catch { /* new file: the default above */ }
  const tmp = `${file}.tmp-${process.pid}`
  const data = JSON.stringify(obj, null, 2) + "\n"
  const fd = fs.openSync(tmp, "w", mode)
  try {
    fs.writeFileSync(fd, data, "utf8")
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, file)
}

// applyState validates the page's table against the word list it will be
// saved with (words removed here already count as gone, words added here
// already count as present — a dormant row is one whose word is in
// neither), then rewrites the two keys. Nothing is written when the table
// is refused. Returns the new state.
export function applyState(file, body) {
  const aliases = body && typeof body === "object" ? body.aliases : undefined
  const addWords = body && Array.isArray(body.addWords) ? body.addWords.map((w) => String(w).trim()).filter(Boolean) : []
  const removeWords = body && Array.isArray(body.removeWords) ? body.removeWords.map(String) : []

  const obj = readSettings(file)
  let words = Array.isArray(obj.redactWords) ? obj.redactWords.map(String) : []
  if (removeWords.length) {
    const gone = new Set(removeWords)
    words = words.filter((w) => !gone.has(w))
  }
  for (const w of addWords) {
    if (!words.includes(w)) words.push(w)
  }
  const cleaned = checkAliases(words, obj.redactWordsAnyCase === true, aliases)

  if (words.length) obj.redactWords = words
  else delete obj.redactWords
  if (cleaned) obj.redactAliases = cleaned
  else delete obj.redactAliases
  writeSettings(file, obj)
  return stateView(obj)
}

const loopbackHost = (host) => {
  if (!host) return false
  const name = host.startsWith("[") ? host.slice(1, host.indexOf("]")) : host.split(":")[0]
  return name === "127.0.0.1" || name === "localhost" || name === "::1"
}

function sendJSON(res, status, value) {
  const data = JSON.stringify(value)
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
    "Access-Control-Allow-Origin": "*",
  })
  res.end(data)
}

// createService is the HTTP service over one settings file, not yet
// listening — tests bind it to an ephemeral port.
export function createService(file) {
  return http.createServer((req, res) => {
    // The sandbox's way in is the page token behind magpie's proxy, or
    // loopback from the desktop window. A browser on another site reaches
    // 127.0.0.1 too, so the Host must name this loopback service and the
    // Origin must be absent (an HTTP client) or null (a sandboxed frame):
    // anything else is another origin asking.
    if (!loopbackHost(req.headers.host)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" })
      return res.end("forbidden host")
    }
    const origin = req.headers.origin
    if (origin !== undefined && origin !== "null") {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" })
      return res.end("forbidden origin")
    }
    const url = new URL(req.url || "/", "http://127.0.0.1")
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "86400",
      })
      return res.end()
    }
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Access-Control-Allow-Origin": "*" })
      return res.end("ok")
    }
    if (req.method === "GET" && url.pathname === "/api/state") {
      try {
        return sendJSON(res, 200, stateView(readSettings(file)))
      } catch (e) {
        return sendJSON(res, 500, { error: `读不到 settings.json：${e?.message ?? e}` })
      }
    }
    if (req.method === "POST" && url.pathname === "/api/state") {
      const chunks = []
      let size = 0
      req.on("data", (c) => {
        size += c.length
        if (size > MAX_BODY) req.destroy()
        else chunks.push(c)
      })
      req.on("end", () => {
        let body
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
        } catch {
          return sendJSON(res, 400, { error: "请求不是 JSON" })
        }
        try {
          return sendJSON(res, 200, applyState(file, body))
        } catch (e) {
          const msg = e?.message ?? String(e)
          // A refusal from checkAliases is the user's table to fix (400);
          // anything else is this service's problem (500).
          return sendJSON(res, e?.isRefusal === true ? 400 : 500, { error: msg })
        }
      })
      return
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
    res.end("not found")
  })
}

// startService listens on 127.0.0.1:port, retrying while another program
// holds the port (the previous host going away on a restart) rather than
// failing the plugin's load — the page retries its fetch meanwhile, and
// magpie's proxy answers its own 502 page until the service is up.
export function startService(file, port) {
  const server = createService(file)
  const attempt = () => {
    server.once("error", (e) => {
      if (e && e.code === "EADDRINUSE") setTimeout(attempt, 200)
      // any other refusal to listen leaves the page with its retry; the
      // host log is not this plugin's to shout into
    })
    server.listen(port, "127.0.0.1")
  }
  attempt()
  return server
}
