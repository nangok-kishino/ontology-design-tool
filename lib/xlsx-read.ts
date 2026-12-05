// エクセル（.xlsx）を読んで、タブごとのセルの表示文字列を取り出す。
//
// 外部ライブラリは使わない。.xlsx は ZIP に XML を詰めたものなので、
//   - ZIP の展開は標準の DecompressionStream("deflate-raw")
//   - XML は必要な要素だけを正規表現で拾う（タブが何十枚・何千行あっても軽く読むため）
// で足りる。ブラウザでも Node でも動く。
//
// 値は「エクセルの画面に見えている文字」に寄せる。
//   - 文字列はそのまま（ふりがな <rPh> は捨てる）
//   - 日付の書式が付いた数値は yyyy/m/d にする
//   - それ以外の数値は数値をそのまま文字にする（桁区切りなどの書式は当てない）

export type XlsxSheet = {
  name: string
  hidden: boolean
  // rows[行][列]。空のセルは ""。行・列とも 0 始まり（A1 が rows[0][0]）
  rows: string[][]
}

// ─────────────────────────────────────────────
// ZIP
// ─────────────────────────────────────────────
type ZipEntry = { name: string; method: number; compSize: number; localOffset: number }

function readZipEntries(buf: Uint8Array): Map<string, ZipEntry> {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  // 末尾から End of Central Directory を探す
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error("エクセルファイル（.xlsx）として読めませんでした")
  const count = view.getUint16(eocd + 10, true)
  let p = view.getUint32(eocd + 16, true)
  const decoder = new TextDecoder()
  const entries = new Map<string, ZipEntry>()
  for (let n = 0; n < count; n++) {
    if (view.getUint32(p, true) !== 0x02014b50) break
    const method = view.getUint16(p + 10, true)
    const compSize = view.getUint32(p + 20, true)
    const nameLen = view.getUint16(p + 28, true)
    const extraLen = view.getUint16(p + 30, true)
    const commentLen = view.getUint16(p + 32, true)
    const localOffset = view.getUint32(p + 42, true)
    const name = decoder.decode(buf.subarray(p + 46, p + 46 + nameLen))
    entries.set(name, { name, method, compSize, localOffset })
    p += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function readZipText(buf: Uint8Array, entries: Map<string, ZipEntry>, name: string): Promise<string | null> {
  const e = entries.get(name)
  if (!e) return null
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const nameLen = view.getUint16(e.localOffset + 26, true)
  const extraLen = view.getUint16(e.localOffset + 28, true)
  const start = e.localOffset + 30 + nameLen + extraLen
  const raw = buf.subarray(start, start + e.compSize)
  const bytes = e.method === 0 ? raw : e.method === 8 ? await inflateRaw(raw) : null
  if (!bytes) throw new Error(`対応していない圧縮形式です（${name}）`)
  return new TextDecoder().decode(bytes)
}

// ─────────────────────────────────────────────
// XML の小道具
// ─────────────────────────────────────────────
function decodeXml(s: string): string {
  return s
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&(#x[0-9A-Fa-f]+|#\d+|amp|lt|gt|quot|apos);/g, (_, ent: string) => {
      if (ent === "amp") return "&"
      if (ent === "lt") return "<"
      if (ent === "gt") return ">"
      if (ent === "quot") return '"'
      if (ent === "apos") return "'"
      const code = ent.startsWith("#x") ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10)
      return String.fromCodePoint(code)
    })
}

function attr(tag: string, name: string): string | undefined {
  const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`))
  return m ? decodeXml(m[1]) : undefined
}

// <t> の中身をつなげる。ふりがな（<rPh>）は捨てる
function textOf(xml: string): string {
  const body = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "")
  let out = ""
  for (const m of body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) out += m[1]
  return decodeXml(out)
}

function colIndex(ref: string): number {
  let n = 0
  for (const ch of ref) {
    const c = ch.charCodeAt(0)
    if (c < 65 || c > 90) break
    n = n * 26 + (c - 64)
  }
  return n - 1
}

// ─────────────────────────────────────────────
// 日付の判定（セルの書式番号から）
// ─────────────────────────────────────────────
const BUILTIN_DATE_FMTS = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58])

function isDateFormat(code: string): boolean {
  // 引用符・角括弧の中（文字の飾りや色指定）を除いてから、年月日の記号があるかを見る
  const plain = code.replace(/"[^"]*"/g, "").replace(/\[[^\]]*\]/g, "").replace(/\\./g, "")
  return /[yd]/i.test(plain)
}

function dateFromSerial(serial: number, date1904: boolean): string {
  const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)
  const d = new Date(base + Math.round(serial * 86400000))
  return `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()}`
}

function numberText(v: string): string {
  const n = Number(v)
  if (!Number.isFinite(n)) return v
  // 浮動小数の誤差（0.30000000000000004 など）を落とす
  return String(Number(n.toPrecision(15)))
}

// ─────────────────────────────────────────────
// 本体
// ─────────────────────────────────────────────
export async function readXlsx(data: ArrayBuffer | Uint8Array): Promise<XlsxSheet[]> {
  const buf = data instanceof Uint8Array ? data : new Uint8Array(data)
  const entries = readZipEntries(buf)

  const workbook = await readZipText(buf, entries, "xl/workbook.xml")
  if (!workbook) throw new Error("エクセルファイル（.xlsx）として読めませんでした")
  const date1904 = /<workbookPr\b[^>]*\sdate1904="(1|true)"/.test(workbook)

  // タブ名 → シートの XML の場所
  const relsXml = (await readZipText(buf, entries, "xl/_rels/workbook.xml.rels")) ?? ""
  const targets = new Map<string, string>()
  for (const m of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = attr(m[0], "Id")
    let target = attr(m[0], "Target")
    if (!id || !target) continue
    target = target.startsWith("/") ? target.slice(1) : `xl/${target}`
    targets.set(id, target.replace(/\/\.\//g, "/"))
  }

  // 共有文字列
  const sstXml = (await readZipText(buf, entries, "xl/sharedStrings.xml")) ?? ""
  const shared: string[] = []
  for (const m of sstXml.matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(textOf(m[1]))

  // 書式（日付かどうか）
  const stylesXml = (await readZipText(buf, entries, "xl/styles.xml")) ?? ""
  const customDate = new Set<number>()
  for (const m of stylesXml.matchAll(/<numFmt\b[^>]*>/g)) {
    const id = Number(attr(m[0], "numFmtId"))
    const code = attr(m[0], "formatCode") ?? ""
    if (isDateFormat(code)) customDate.add(id)
  }
  const xfIsDate: boolean[] = []
  const cellXfs = stylesXml.match(/<cellXfs\b[\s\S]*?<\/cellXfs>/)?.[0] ?? ""
  for (const m of cellXfs.matchAll(/<xf\b[^>]*>/g)) {
    const id = Number(attr(m[0], "numFmtId") ?? "0")
    xfIsDate.push(BUILTIN_DATE_FMTS.has(id) || customDate.has(id))
  }

  const sheets: XlsxSheet[] = []
  for (const m of workbook.matchAll(/<sheet\b[^>]*>/g)) {
    const name = attr(m[0], "name") ?? ""
    const rid = attr(m[0], "r:id")
    const state = attr(m[0], "state")
    const path = rid ? targets.get(rid) : undefined
    if (!path) continue
    const xml = await readZipText(buf, entries, path)
    if (xml === null) continue
    const rows: string[][] = []
    for (const rm of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const rowIdx = Number(attr(rm[0], "r") ?? rows.length + 1) - 1
      const row: string[] = []
      for (const cm of (rm[2] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const open = `<c${cm[1]}>`
        const ref = attr(open, "r")
        const col = ref ? colIndex(ref) : row.length
        const t = attr(open, "t")
        const s = Number(attr(open, "s") ?? "0")
        const inner = cm[2] ?? ""
        const v = inner.match(/<v>([\s\S]*?)<\/v>/)?.[1]
        let text = ""
        if (t === "s") text = v !== undefined ? shared[Number(v)] ?? "" : ""
        else if (t === "inlineStr") text = textOf(inner)
        else if (t === "str" || t === "e") text = v !== undefined ? decodeXml(v) : ""
        else if (t === "b") text = v === "1" ? "TRUE" : v === "0" ? "FALSE" : ""
        else if (v !== undefined) text = xfIsDate[s] ? dateFromSerial(Number(v), date1904) : numberText(v)
        while (row.length < col) row.push("")
        row[col] = text
      }
      while (rows.length < rowIdx) rows.push([])
      rows[rowIdx] = row
    }
    sheets.push({ name, hidden: state === "hidden" || state === "veryHidden", rows })
  }
  return sheets
}
