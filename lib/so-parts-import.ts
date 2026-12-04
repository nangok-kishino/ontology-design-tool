// SO部品摘要表の取り込み：読み方は決まっているのでここに固定し、画面で選べるのは「取り込む機種」だけにする。
//   機種は「管理表番号の先頭2文字 → 機種名」（例：C2 → ERL）の一覧で、プロジェクトごとに保存する。
//   シートの重複・行の重複は、取り込むたびに見つけて画面に出し、どれを残すかを利用者が選ぶ（保存しない）。
// 画面とサーバの両方から使うので、DB には触らない。

import {
  type ImportPlan,
  type ReadTables,
  type SheetRef,
  type TableImportSettingBody,
} from "./table-import"

export type ModelEntry = { prefix: string; model: string }

export const MODEL_PREFIX_LENGTH = 2
const MODEL_MAP_ID = "models"

// 機種の一覧の保存先（tableImports コンテナに、プロジェクトごとに1件）
export const modelsDocId = (projectId: string) => `so-parts-models_${projectId}`
export type ModelsDoc = { id: string; projectId: string; kind: "so-parts-models"; models: ModelEntry[]; updatedBy?: string; updatedAt: string }

export function cleanModels(input: unknown): ModelEntry[] {
  const out: ModelEntry[] = []
  for (const m of Array.isArray(input) ? input : []) {
    const prefix = typeof m?.prefix === "string" ? m.prefix.trim() : ""
    const model = typeof m?.model === "string" ? m.model.trim() : ""
    if (prefix.length !== MODEL_PREFIX_LENGTH || !model) continue
    if (out.some((x) => x.prefix === prefix)) continue
    out.push({ prefix, model })
  }
  return out
}

// SO部品摘要表の読み方（ご相談して決めた内容。変えるときはここを直す）
export function soPartsSetting(
  models: ModelEntry[],
  exclude: { sheets?: SheetRef[]; headerKeys?: string[] } = {},
): TableImportSettingBody {
  return {
    name: "SO部品摘要表",
    headerColumn: "管理表番号",
    target: { prefixLength: MODEL_PREFIX_LENGTH, valueMapId: MODEL_MAP_ID },
    excludeSheets: exclude.sheets ?? [],
    excludeRows: [],
    excludeHeaderKeys: exclude.headerKeys ?? [],
    header: {
      labelName: "SO",
      nameColumn: "管理表番号",
      markerColumn: "工事名",
      suffixColumn: "発行日",
      properties: [
        { property: "工事名", dataType: "文字列", source: { kind: "column", column: "工事名" } },
        { property: "対象機種", dataType: "文字列", source: { kind: "prefixMap", column: "管理表番号", prefixLength: MODEL_PREFIX_LENGTH, valueMapId: MODEL_MAP_ID } },
        { property: "発行日", dataType: "日付", source: { kind: "column", column: "発行日" } },
        { property: "部品名", dataType: "文字列", source: { kind: "column", column: "品目名" } },
        { property: "担当者", dataType: "文字列", source: { kind: "sheetSuffix", separator: "_" } },
      ],
    },
    detail: {
      labelName: "品番",
      nameColumn: "品目番号",
      requiredColumns: ["品目名", "品目番号"],
      properties: [{ property: "部品名", dataType: "文字列", source: { kind: "column", column: "品目名" } }],
      joinSeparator: "／",
      expansion: { column: "展開1", property: "展開有無" },
      fromLoneHeaderRow: true,
    },
    relTypeName: "AはBを構成部品に持つ",
    valueMaps: [{ id: MODEL_MAP_ID, name: "機種", entries: models.map((m) => ({ from: m.prefix, to: m.model })) }],
  }
}

// ─────────────────────────────────────────────
// 重複
// ─────────────────────────────────────────────
export const sheetKey = (s: SheetRef) => `${s.file}\u0000${s.sheet}`

// シートの重複：中身（列名の行より下のすべての行）がまったく同じシート
export type SheetDuplicate = { id: string; sheets: (SheetRef & { rows: number })[] }

export function findSheetDuplicates(tables: ReadTables): SheetDuplicate[] {
  const bySheet = new Map<string, { ref: SheetRef; lines: string[] }>()
  for (const r of tables.rows) {
    const k = sheetKey(r)
    const e = bySheet.get(k) ?? { ref: { file: r.file, sheet: r.sheet }, lines: [] }
    e.lines.push(JSON.stringify(Object.entries(r.values).sort(([a], [b]) => a.localeCompare(b))))
    bySheet.set(k, e)
  }
  const bySig = new Map<string, { ref: SheetRef; rows: number }[]>()
  for (const { ref, lines } of bySheet.values()) {
    const sig = lines.join("\n")
    bySig.set(sig, [...(bySig.get(sig) ?? []), { ref, rows: lines.length }])
  }
  return [...bySig.values()]
    .filter((g) => g.length > 1)
    .map((g) => {
      const sheets = g.map((x) => ({ ...x.ref, rows: x.rows }))
      return { id: sheets.map(sheetKey).join("\u0001"), sheets }
    })
}

// 行の重複：別のシートに、管理表番号・工事名・発行日がすべて同じ SO の行があるもの
export type RowDuplicateItem = {
  recordKey: string
  file: string
  sheet: string
  rowNumber: number
  // その SO の行に続く品番（品目番号）
  parts: string[]
}
export type RowDuplicate = {
  id: string
  name: string
  markerValue: string
  suffixValue: string
  items: RowDuplicateItem[]
  // 品番の並びがすべて同じか
  samePart: boolean
}

// plan はシートの重複で外すシートを除いて作ったもの。sameGroup はシートの重複で同じ組にあるシート（その間の重なりは行の重複に出さない）
export function findRowDuplicates(plan: ImportPlan, sheetGroups: SheetDuplicate[]): RowDuplicate[] {
  const groupOf = new Map<string, string>()
  for (const g of sheetGroups) for (const s of g.sheets) groupOf.set(sheetKey(s), g.id)
  const parts = new Map<string, string[]>()
  for (const l of plan.links) parts.set(l.headerKey, [...(parts.get(l.headerKey) ?? []), l.detailName])
  const byKey = new Map<string, typeof plan.headers>()
  for (const h of plan.headers) {
    const k = [h.baseName, h.markerValue, h.suffixValue].join("\u0000")
    byKey.set(k, [...(byKey.get(k) ?? []), h])
  }
  const out: RowDuplicate[] = []
  for (const [k, hs] of byKey) {
    const classes = new Set(hs.map((h) => groupOf.get(sheetKey(h)) ?? sheetKey(h)))
    if (classes.size < 2) continue
    const items = hs.map((h) => ({ recordKey: h.recordKey, file: h.file, sheet: h.sheet, rowNumber: h.rowNumber, parts: parts.get(h.recordKey) ?? [] }))
    const first = items[0].parts.join("\u0000")
    out.push({
      id: k,
      name: hs[0].baseName,
      markerValue: hs[0].markerValue,
      suffixValue: hs[0].suffixValue,
      items,
      samePart: items.every((x) => x.parts.join("\u0000") === first),
    })
  }
  return out
}

// 選んだ結果から、外すシート・外す SO の行を決める。choice は「残すもの」（sheetKey／recordKey）か "all"（すべて残す）
export const KEEP_ALL = "all"

export function excludedSheets(groups: SheetDuplicate[], choice: Record<string, string>): SheetRef[] {
  return groups.flatMap((g) => {
    const c = choice[g.id]
    if (!c || c === KEEP_ALL) return []
    return g.sheets.filter((s) => sheetKey(s) !== c).map(({ file, sheet }) => ({ file, sheet }))
  })
}

export function excludedHeaderKeys(groups: RowDuplicate[], choice: Record<string, string>): string[] {
  return groups.flatMap((g) => {
    const c = choice[g.id]
    if (!c || c === KEEP_ALL) return []
    return g.items.filter((x) => x.recordKey !== c).map((x) => x.recordKey)
  })
}
