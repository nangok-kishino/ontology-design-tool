// 表（エクセル）からノードとリレーションシップを作る「表の取り込み」の設定と、取り込み案の組み立て。
// 画面とサーバの両方から使うので、DB には触らない。
//
// 【考え方】
//   列の意味が決まっている表は、LLM に読ませずに、設定どおりに機械的に変換する。
//   設定はプロジェクトに保存して使い回す。
//   表は手入力なので、決まりから外れた行・表記の揺れは必ずある。
//   推測で直したり、同じものとみなしてまとめたりはしない。取り込まない行は理由つきで全部見せる。
//
// 【表の形】始点ノードの行と、その下に続く終点ノードの行でできている表を前提にする。
//   始点ノードの行 … 「見出しの印の列」（例：工事名）に記入がある行。1行が1つの始点ノード（例：SO）になる
//   終点ノードの行   … 同じ「まとまりの列」（例：管理表番号）の値を持つ、始点ノードの行より後の行。終点ノード（例：品番）になる
//   始点ノードから終点ノードへ、リレーションシップを1本ずつつなぐ。出典はファイル名（拡張子を含む）

import { isHalfWidthCode, toHalfWidthCode, trimName } from "./normalize"
import type { XlsxSheet } from "./xlsx-read"

// ─────────────────────────────────────────────
// 設定
// ─────────────────────────────────────────────
export type PropertyDataType = "文字列" | "日付" | "数値" | "真偽値"

export type PropertySource =
  // 列の値をそのまま
  | { kind: "column"; column: string }
  // 列の値の先頭の何文字かを、対応表で置き換える（対応表に無ければ空）
  | { kind: "prefixMap"; column: string; prefixLength: number; valueMapId: string }
  // シート名の、区切り文字より後ろ（例：「2011_担当者名」→「担当者名」）
  | { kind: "sheetSuffix"; separator: string }

export type PropertyMapping = {
  property: string
  dataType: PropertyDataType
  source: PropertySource
}

export type HeaderNodeSetting = {
  labelName: string
  // ノード名にする列（まとまりの列でもある。例：管理表番号）
  nameColumn: string
  // この列に記入がある行を始点ノードの行とみなす（例：工事名）
  markerColumn: string
  // 同じ名前のノードが既にあるとき、名前に添える列（例：発行日 →「C21-016(2012/1/10)」）
  suffixColumn: string
  properties: PropertyMapping[]
}

export type DetailNodeSetting = {
  labelName: string
  // ノード名にする列（例：品目番号）
  nameColumn: string
  // これらの列がすべて記入されている行だけを終点ノードにする（例：品目名・品目番号）
  requiredColumns: string[]
  // 同じノードで値の書き方が違うときは、すべてをこの文字で区切って入れる
  properties: PropertyMapping[]
  joinSeparator: string
  // すぐ下の行が「必須の列がすべて空欄で、この列に記入がある行」なら、真偽値のプロパティを「はい」にする
  expansion: { column: string; property: string } | null
  // 始点ノードの行しかない（終点ノードの行が1行もない）まとまりでは、始点ノードの行からも終点ノードを作る
  fromLoneHeaderRow: boolean
}

export type ValueMapEntry = { from: string; to: string }
export type ValueMap = { id: string; name: string; entries: ValueMapEntry[] }

export type SheetRef = { file: string; sheet: string }
export type RowRange = SheetRef & { from: number; to: number }

export type TableImportSettingBody = {
  name: string
  // 見出し行（列名の行）の手がかり：この名前のセルがある行を列名の行とみなす
  headerColumn: string
  // 取り込む対象の絞り込み：まとまりの列の先頭の何文字かが、対応表に載っている行だけ（null＝絞らない）
  target: { prefixLength: number; valueMapId: string } | null
  // 取り込まないタブ・行
  excludeSheets: SheetRef[]
  excludeRows: RowRange[]
  // 取り込まない始点ノードの行（記録の鍵）。その行に続く終点ノードの行もまとめて取り込まない
  excludeHeaderKeys?: string[]
  header: HeaderNodeSetting
  detail: DetailNodeSetting
  relTypeName: string
  valueMaps: ValueMap[]
}

export type TableImportSetting = TableImportSettingBody & {
  id: string
  projectId: string
  createdBy?: string
  createdAt: string
  updatedBy?: string
  updatedAt: string
}

export const TABLE_IMPORT_CONTAINER = "tableImports"
// 取り込みの記録（どの行からどの始点ノードを作ったか）。同じ表をもう一度取り込んだときに「登録済み」と分かるようにする
export const TABLE_IMPORT_RECORD_CONTAINER = "tableImportRecords"

export type TableImportRecord = {
  id: string
  projectId: string
  recordKey: string
  nodeId: string
  createdAt: string
}

export function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2)
}

export function emptySetting(name = "新しい設定"): TableImportSettingBody {
  return {
    name,
    headerColumn: "",
    target: null,
    excludeSheets: [],
    excludeRows: [],
    header: { labelName: "", nameColumn: "", markerColumn: "", suffixColumn: "", properties: [] },
    detail: {
      labelName: "",
      nameColumn: "",
      requiredColumns: [],
      properties: [],
      joinSeparator: "／",
      expansion: null,
      fromLoneHeaderRow: false,
    },
    relTypeName: "",
    valueMaps: [],
  }
}

const DATA_TYPES: PropertyDataType[] = ["文字列", "日付", "数値", "真偽値"]

// 保存前に整える（空の項目を落とす）。API の入口でも使う
export function cleanSettingBody(input: unknown): TableImportSettingBody {
  const b = (input ?? {}) as Partial<TableImportSettingBody>
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "")
  const raw = (v: unknown) => (typeof v === "string" ? v : "")
  const strs = (v: unknown) => (Array.isArray(v) ? v.map(str).filter(Boolean) : [])
  const int = (v: unknown) => {
    const n = typeof v === "number" ? v : Number(v)
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  }
  const source = (s: Partial<PropertySource> | undefined): PropertySource | null => {
    const x = (s ?? {}) as Record<string, unknown>
    if (x.kind === "prefixMap") {
      const column = str(x.column)
      const prefixLength = int(x.prefixLength)
      const valueMapId = str(x.valueMapId)
      return column && prefixLength && valueMapId ? { kind: "prefixMap", column, prefixLength, valueMapId } : null
    }
    if (x.kind === "sheetSuffix") return { kind: "sheetSuffix", separator: raw(x.separator) || "_" }
    const column = str(x.column)
    return column ? { kind: "column", column } : null
  }
  const props = (v: unknown): PropertyMapping[] =>
    (Array.isArray(v) ? v : []).flatMap((p: Partial<PropertyMapping>) => {
      const property = str(p?.property)
      const s = source(p?.source)
      if (!property || !s) return []
      const dataType = DATA_TYPES.includes(p?.dataType as PropertyDataType) ? (p!.dataType as PropertyDataType) : "文字列"
      return [{ property, dataType, source: s }]
    })
  const sheets = (v: unknown): SheetRef[] =>
    (Array.isArray(v) ? v : [])
      .map((s: Partial<SheetRef>) => ({ file: str(s?.file), sheet: str(s?.sheet) }))
      .filter((s) => s.sheet)
  const ranges = (v: unknown): RowRange[] =>
    (Array.isArray(v) ? v : [])
      .map((r: Partial<RowRange>) => {
        const from = int(r?.from)
        const to = int(r?.to) || from
        return { file: str(r?.file), sheet: str(r?.sheet), from: Math.min(from, to), to: Math.max(from, to) }
      })
      .filter((r) => r.sheet && r.from)
  const valueMaps: ValueMap[] = (Array.isArray(b.valueMaps) ? b.valueMaps : []).map((m) => ({
    id: str(m?.id) || newId(),
    name: str(m?.name),
    entries: (Array.isArray(m?.entries) ? m.entries : [])
      .map((e) => ({ from: str(e?.from), to: str(e?.to) }))
      .filter((e) => e.from),
  }))
  const h = (b.header ?? {}) as Partial<HeaderNodeSetting>
  const d = (b.detail ?? {}) as Partial<DetailNodeSetting>
  const t = b.target as Partial<NonNullable<TableImportSettingBody["target"]>> | null | undefined
  const expansion = d.expansion && str(d.expansion.column) && str(d.expansion.property)
    ? { column: str(d.expansion.column), property: str(d.expansion.property) }
    : null
  return {
    name: str(b.name) || "名前のない設定",
    headerColumn: str(b.headerColumn),
    target: t && int(t.prefixLength) && str(t.valueMapId)
      ? { prefixLength: int(t.prefixLength), valueMapId: str(t.valueMapId) }
      : null,
    excludeSheets: sheets(b.excludeSheets),
    excludeRows: ranges(b.excludeRows),
    header: {
      labelName: str(h.labelName),
      nameColumn: str(h.nameColumn),
      markerColumn: str(h.markerColumn),
      suffixColumn: str(h.suffixColumn),
      properties: props(h.properties),
    },
    detail: {
      labelName: str(d.labelName),
      nameColumn: str(d.nameColumn),
      requiredColumns: strs(d.requiredColumns),
      properties: props(d.properties),
      joinSeparator: raw(d.joinSeparator) || "／",
      expansion,
      fromLoneHeaderRow: d.fromLoneHeaderRow === true,
    },
    relTypeName: str(b.relTypeName),
    valueMaps,
  }
}

// 設定の欠けを、画面に出す文にして返す（空なら取り込める）
export function settingProblems(s: TableImportSettingBody): string[] {
  const out: string[] = []
  if (!s.headerColumn) out.push("列名の行を見つける手がかり（列名）が未設定です")
  if (!s.header.labelName) out.push("始点ノードのラベルが未設定です")
  if (!s.header.nameColumn) out.push("始点ノードの名前にする列が未設定です")
  if (!s.header.markerColumn) out.push("始点ノードの行の印にする列が未設定です")
  if (!s.detail.labelName) out.push("終点ノードのラベルが未設定です")
  if (!s.detail.nameColumn) out.push("終点ノードの名前にする列が未設定です")
  if (!s.relTypeName) out.push("リレーションシップタイプが未設定です")
  if (s.target && !s.valueMaps.some((m) => m.id === s.target!.valueMapId)) out.push("対象の絞り込みに使う対応表がありません")
  return out
}

// ─────────────────────────────────────────────
// 表を行に直す
// ─────────────────────────────────────────────
export type TableRow = {
  file: string
  sheet: string
  // エクセル上の行番号（1 始まり）
  rowNumber: number
  values: Record<string, string>
}

export type TableFile = {
  file: string
  sheets: XlsxSheet[]
}

export type ReadTables = {
  rows: TableRow[]
  // 見出しとして読んだ列名（全タブの和集合。左から順）
  columns: string[]
  sheets: SheetRef[]
  // 列名の行が見つからなかったタブ
  sheetsWithoutHeader: SheetRef[]
}

function colLetter(i: number): string {
  let s = ""
  let n = i + 1
  while (n > 0) {
    const r = (n - 1) % 26
    s = String.fromCharCode(65 + r) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

// 列名を決める。空の列名は「G列」のように列の位置で呼ぶ。同じ名前が2回目以降に出たら「業者(2)」とする
function headerNames(cells: string[]): string[] {
  const seen = new Map<string, number>()
  return cells.map((raw, i) => {
    const base = trimName(raw) || `${colLetter(i)}列`
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    return n === 1 ? base : `${base}(${n})`
  })
}

const HEADER_SEARCH_ROWS = 40

export function readTables(files: TableFile[], headerColumn: string): ReadTables {
  const rows: TableRow[] = []
  const columns: string[] = []
  const columnSet = new Set<string>()
  const sheets: SheetRef[] = []
  const sheetsWithoutHeader: SheetRef[] = []
  const key = trimName(headerColumn)
  for (const f of files) {
    for (const sheet of f.sheets) {
      sheets.push({ file: f.file, sheet: sheet.name })
      const h = key
        ? sheet.rows.slice(0, HEADER_SEARCH_ROWS).findIndex((r) => (r ?? []).some((c) => trimName(c) === key))
        : -1
      if (h < 0) {
        sheetsWithoutHeader.push({ file: f.file, sheet: sheet.name })
        continue
      }
      const names = headerNames(sheet.rows[h] ?? [])
      for (const n of names) {
        if (!columnSet.has(n)) { columnSet.add(n); columns.push(n) }
      }
      for (let i = h + 1; i < sheet.rows.length; i++) {
        const cells = sheet.rows[i] ?? []
        if (!cells.some((c) => c && c.trim())) continue
        const values: Record<string, string> = {}
        names.forEach((n, j) => {
          const v = (cells[j] ?? "").trim()
          if (v) values[n] = v
        })
        rows.push({ file: f.file, sheet: sheet.name, rowNumber: i + 1, values })
      }
    }
  }
  return { rows, columns, sheets, sheetsWithoutHeader }
}

// ─────────────────────────────────────────────
// 値の変換
// ─────────────────────────────────────────────

// 「2011/1/13」→「2011-01-13」（日付のプロパティの入力欄の形）。日付として読めなければそのまま
export function toIsoDate(v: string): string {
  const m = v.match(/^(\d{4})[/\-.](\d{1,2})[/\-.](\d{1,2})$/)
  if (!m) return v
  return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`
}

function sourceValue(r: TableRow, src: PropertySource, maps: Map<string, Map<string, string>>): string {
  if (src.kind === "sheetSuffix") {
    const i = r.sheet.indexOf(src.separator)
    return i >= 0 ? r.sheet.slice(i + src.separator.length).trim() : ""
  }
  const v = r.values[src.column] ?? ""
  if (!v || src.kind === "column") return v
  // 先頭の文字は、絞り込み（対象の機種か）と同じく全角を半角に直し、空白を除いてから対応表で引く（ファイルに「Ｃ２…」と書かれていても当たるように）
  const map = maps.get(src.valueMapId)
  return map?.get(toHalfWidthCode(trimName(v)).slice(0, src.prefixLength)) ?? map?.get(v.slice(0, src.prefixLength)) ?? ""
}

function propertyValue(r: TableRow, p: PropertyMapping, maps: Map<string, Map<string, string>>): string {
  const v = sourceValue(r, p.source, maps)
  return v && p.dataType === "日付" ? toIsoDate(v) : v
}

export const TRUE_VALUE = "true"
export const FALSE_VALUE = "false"

// 「／」でつないだ値を、書き方の並びに戻す
export function splitJoined(v: string | undefined, sep: string): string[] {
  return (v ?? "").split(sep).map((x) => x.trim()).filter(Boolean)
}

// 書き方の並びに、まだ無い書き方を後ろに足す
export function appendVariants(current: string[], add: string[]): string[] {
  const out = [...current]
  for (const a of add) if (!out.includes(a)) out.push(a)
  return out
}

// ─────────────────────────────────────────────
// 取り込み案
// ─────────────────────────────────────────────
export type PlannedHeader = {
  // 取り込みの記録の鍵（ファイル・タブ・名前・印の列・添える列・タブの中で何回目か）
  recordKey: string
  // 名前の元（例：管理表番号）と、重複したときに添える値（例：発行日）
  baseName: string
  suffixValue: string
  // 印の列の値（例：工事名）。重複の見つけ方に使う
  markerValue: string
  properties: Record<string, string>
  file: string
  sheet: string
  rowNumber: number
}

export type PlannedDetail = {
  // 登録するノード名。終点のラベルにノード名の制約（Label.codeName）が入っているときは、
  // 全角を半角に直し、空白を除いたもの（toHalfWidthCode）。直した結果が同じになる行は、同じノードとして扱う
  name: string
  // ファイルに書かれていた品目番号（出てきた順）
  writtenAs: string[]
  // プロパティごとの書き方の並び（出てきた順）
  variants: Record<string, string[]>
  // 展開ありの印（どこかで「はい」なら「はい」）
  expanded: boolean
  occurrences: number
  firstAt: string
}

export type PlannedLink = {
  headerKey: string
  detailName: string
  sourceDocName: string
  // エクセルの場所（品番の行）
  at: string
}

export type SkippedRow = {
  at: string
  reason: string
  summary: string
}

export type OutOfTarget = { value: string; rows: number; example: string }

export type ImportPlan = {
  headers: PlannedHeader[]
  details: PlannedDetail[]
  links: PlannedLink[]
  skippedRows: SkippedRow[]
  // 対象の絞り込みで外れた値（先頭の何文字か）と行数
  outOfTarget: OutOfTarget[]
  excludedSheets: SheetRef[]
  excludedRowCount: number
  sheetsWithoutHeader: SheetRef[]
  // ノード名の制約で、全角を半角に直した・空白を除いた終点ノードの名前（登録する名前と、ファイルに書かれていた名前）
  correctedNames: { name: string; writtenAs: string[] }[]
  stats: { rows: number; targetRows: number }
}

export const at = (r: { file: string; sheet: string; rowNumber: number }) => `${r.file}／${r.sheet}／${r.rowNumber}行目`

function rowSummary(r: TableRow, columns: string[]): string {
  return columns
    .filter((c) => r.values[c])
    .slice(0, 7)
    .map((c) => `${c}:${r.values[c]}`)
    .join("　")
}

const sameSheet = (a: SheetRef, file: string, sheet: string) => (!a.file || a.file === file) && a.sheet === sheet

// 始点・終点のラベルに、ノード名の制約（ラベルの「ノード名は半角の英数字・記号だけ」＝ Label.codeName）が入っているか
export type CodeNameRules = { header: boolean; detail: boolean }
export const NO_CODE_NAME_RULES: CodeNameRules = { header: false, detail: false }

export function buildPlan(setting: TableImportSettingBody, tables: ReadTables, rules: CodeNameRules = NO_CODE_NAME_RULES): ImportPlan {
  const maps = new Map(setting.valueMaps.map((m) => [m.id, new Map(m.entries.map((e) => [e.from, e.to]))]))
  const { header: H, detail: D } = setting
  const groupCol = H.nameColumn
  const skippedRows: SkippedRow[] = []
  const outOfTarget = new Map<string, OutOfTarget>()
  const excludedSheets = tables.sheets.filter((s) => setting.excludeSheets.some((x) => sameSheet(x, s.file, s.sheet)))
  let excludedRowCount = 0
  let targetRows = 0

  const headers: PlannedHeader[] = []
  const details = new Map<string, PlannedDetail>()
  const links = new Map<string, PlannedLink>()
  const skip = (r: TableRow, reason: string) => skippedRows.push({ at: at(r), reason, summary: rowSummary(r, tables.columns) })

  const hasAll = (r: TableRow) => D.requiredColumns.every((c) => r.values[c])
  const noneOf = (r: TableRow) => D.requiredColumns.every((c) => !r.values[c])
  const isExpansionRow = (r: TableRow | undefined) => !!r && !!D.expansion && noneOf(r) && !!r.values[D.expansion.column]

  // 終点のラベルにノード名の制約が入っていれば、終点ノードの名前（品目番号）の全角を半角に直し、空白を除く。
  // それでも半角以外の文字が残る行は登録しない。直した結果が同じ名前になる行は同じノードとして扱い、部品名は「／」でつないで併記する
  const addDetail = (r: TableRow, headerKey: string, expanded: boolean) => {
    const written = trimName(r.values[D.nameColumn] ?? "")
    const code = rules.detail ? toHalfWidthCode(written) : written
    if (rules.detail && !isHalfWidthCode(code)) {
      skip(r, `「${D.nameColumn}」に半角の英数字・記号以外の文字がある（ラベル「${D.labelName}」のノード名は半角の英数字・記号だけ）`)
      return
    }
    let d = details.get(code)
    if (!d) {
      d = { name: code, writtenAs: [], variants: {}, expanded: false, occurrences: 0, firstAt: at(r) }
      details.set(code, d)
    }
    if (!d.writtenAs.includes(written)) d.writtenAs.push(written)
    d.occurrences++
    if (expanded) d.expanded = true
    for (const p of D.properties) {
      const v = propertyValue(r, p, maps)
      if (v) d.variants[p.property] = appendVariants(d.variants[p.property] ?? [], [v])
    }
    const key = `${headerKey}\u0001${code}`
    if (!links.has(key)) links.set(key, { headerKey, detailName: code, sourceDocName: r.file, at: at(r) })
  }

  // タブごとに、上から順に読む
  type Open = { header: PlannedHeader; row: TableRow; others: number; lastIndex: number; excluded: boolean }
  const excludedKeys = new Set(setting.excludeHeaderKeys ?? [])
  const bySheet = new Map<string, TableRow[]>()
  for (const r of tables.rows) {
    const k = `${r.file}\u0000${r.sheet}`
    const list = bySheet.get(k)
    if (list) list.push(r)
    else bySheet.set(k, [r])
  }
  const opened: Open[] = []
  for (const rows of bySheet.values()) {
    const { file, sheet } = rows[0]
    if (setting.excludeSheets.some((x) => sameSheet(x, file, sheet))) continue
    const ranges = setting.excludeRows.filter((x) => sameSheet(x, file, sheet))
    // このタブで、まとまりの値ごとに、いま開いている見出し
    const current = new Map<string, Open>()
    // 記録の鍵の「タブの中で何回目か」
    const seenKeys = new Map<string, number>()
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      if (ranges.some((x) => r.rowNumber >= x.from && r.rowNumber <= x.to)) { excludedRowCount++; continue }
      // まとまりの値（管理表番号）は始点ノードの名前になる。始点のラベルにノード名の制約が入っていれば、全角を半角に直し、空白を除く。
      // それでも半角以外の文字が残る行は登録しない。
      // 記録の鍵には、これまでの取り込みと突き合わせられるよう、ファイルに書かれていた値（rawG）を使う
      const rawG = trimName(r.values[groupCol] ?? "")
      const g = rules.header ? toHalfWidthCode(rawG) : rawG
      if (setting.target) {
        const prefix = g.slice(0, setting.target.prefixLength)
        if (!g || !maps.get(setting.target.valueMapId)?.has(prefix)) {
          const k = g ? prefix : "（空欄）"
          const o = outOfTarget.get(k)
          if (o) o.rows++
          else outOfTarget.set(k, { value: k, rows: 1, example: at(r) })
          continue
        }
      } else if (!g) {
        skip(r, `「${groupCol}」が空欄`)
        continue
      }
      targetRows++
      if (rules.header && !isHalfWidthCode(g)) {
        skip(r, `「${groupCol}」に半角の英数字・記号以外の文字がある（ラベル「${H.labelName}」のノード名は半角の英数字・記号だけ）`)
        continue
      }
      const open = current.get(g)
      const marker = r.values[H.markerColumn]
      const detailName = r.values[D.nameColumn]

      // 始点ノードの行：印の列に記入があり、明細の名前の列が空欄。
      // 明細の名前の列にも記入があるときは、このまとまりの見出しがまだ無い場合だけ始点ノードの行とみなす。
      // 同じ見出しの続きの行（すぐ上の行が同じ見出しに属し、印の列の値も同じ）に印の列が書き写されているだけのものは、始点ノードの行にしない
      const continuing = !!open && open.lastIndex === i - 1 && open.row.values[H.markerColumn] === marker
      if (marker && (!detailName || !open) && !continuing) {
        const suffixValue = r.values[H.suffixColumn] ?? ""
        const base = [file, sheet, rawG, marker, suffixValue].join("\u0000")
        const n = (seenKeys.get(base) ?? 0) + 1
        seenKeys.set(base, n)
        const properties: Record<string, string> = {}
        for (const p of H.properties) {
          const v = propertyValue(r, p, maps)
          if (v) properties[p.property] = v
        }
        const header: PlannedHeader = {
          recordKey: `${base}\u0000${n}`,
          baseName: g,
          suffixValue,
          markerValue: marker,
          properties,
          file,
          sheet,
          rowNumber: r.rowNumber,
        }
        const excluded = excludedKeys.has(header.recordKey)
        const o: Open = { header, row: r, others: 0, lastIndex: i, excluded }
        current.set(g, o)
        if (excluded) { excludedRowCount++; continue }
        headers.push(header)
        opened.push(o)
        continue
      }
      if (!open) {
        skip(r, `この行より上に、同じ「${groupCol}」の${H.labelName}の行（「${H.markerColumn}」の記入がある行）がない`)
        continue
      }
      open.others++
      open.lastIndex = i
      if (open.excluded) { excludedRowCount++; continue }
      if (isExpansionRow(r)) {
        skip(r, "展開の行（登録しない）")
        continue
      }
      if (!hasAll(r)) {
        skip(r, `「${D.requiredColumns.join("」「")}」がそろっていない`)
        continue
      }
      const next = rows[i + 1]
      const expanded = !!next && next.rowNumber === r.rowNumber + 1 && isExpansionRow(next)
      addDetail(r, open.header.recordKey, expanded)
    }
  }

  // 始点ノードの行しかないまとまりは、始点ノードの行からも終点ノードを作る
  if (D.fromLoneHeaderRow) {
    for (const o of opened) {
      if (o.others === 0 && hasAll(o.row)) addDetail(o.row, o.header.recordKey, false)
    }
  }

  const plannedDetails = [...details.values()]

  return {
    headers,
    details: plannedDetails,
    links: [...links.values()],
    skippedRows,
    outOfTarget: [...outOfTarget.values()].sort((a, b) => b.rows - a.rows),
    excludedSheets,
    excludedRowCount,
    sheetsWithoutHeader: tables.sheetsWithoutHeader,
    correctedNames: plannedDetails
      .filter((d) => d.writtenAs.some((w) => w !== d.name))
      .map((d) => ({ name: d.name, writtenAs: d.writtenAs })),
    stats: { rows: tables.rows.length, targetRows },
  }
}

// ─────────────────────────────────────────────
// 既に登録されているものと突き合わせる（名前の決定）
//   始点ノード：同じ名前のノードが既にあれば「名前(添える値)」、それも埋まっていれば「_01」「_02」…を付ける。
//   先に登録したノードの名前は変えない。
//   始点のラベルにノード名の制約が入っていれば、添える値も全角を半角に直し空白を除く。それでも半角以外の文字が残るときは、値を添えずに番号を付ける。
// ─────────────────────────────────────────────
export function headerNodeName(baseName: string, suffixValue: string, taken: (name: string) => boolean, codeName = false): string {
  if (!taken(baseName)) return baseName
  const suffix = codeName ? toHalfWidthCode(suffixValue) : suffixValue
  const withSuffix = suffix && (!codeName || isHalfWidthCode(suffix)) ? `${baseName}(${suffix})` : baseName
  if (withSuffix !== baseName && !taken(withSuffix)) return withSuffix
  for (let i = 1; ; i++) {
    const n = `${withSuffix}_${String(i).padStart(2, "0")}`
    if (!taken(n)) return n
  }
}

// 終点ノードのプロパティ値（書き方をつないだ値・展開の印）を作る。既存の値があれば、それに足す
export function detailProperties(
  d: Pick<PlannedDetail, "variants" | "expanded">,
  setting: Pick<DetailNodeSetting, "properties" | "joinSeparator" | "expansion">,
  existing?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = { ...(existing ?? {}) }
  for (const p of setting.properties) {
    const add = d.variants[p.property] ?? []
    if (add.length === 0) continue
    const merged = appendVariants(splitJoined(out[p.property], setting.joinSeparator), add)
    out[p.property] = merged.join(setting.joinSeparator)
  }
  if (setting.expansion) {
    const prop = setting.expansion.property
    out[prop] = d.expanded || out[prop] === TRUE_VALUE ? TRUE_VALUE : FALSE_VALUE
  }
  return out
}

export const sameProperties = (a: Record<string, string> | undefined, b: Record<string, string>) => {
  const x = a ?? {}
  const keys = new Set([...Object.keys(x), ...Object.keys(b)])
  return [...keys].every((k) => (x[k] ?? "") === (b[k] ?? ""))
}

// 記録の鍵から、記録の id を作る（Cosmos の id に使えない文字を避けるため、ハッシュにする）
export async function recordId(projectId: string, recordKey: string): Promise<string> {
  const data = new TextEncoder().encode(`${projectId}\u0000${recordKey}`)
  const hash = await crypto.subtle.digest("SHA-256", data)
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("")
}
