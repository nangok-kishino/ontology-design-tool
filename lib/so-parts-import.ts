// SO部品摘要表の取り込み：読み方は決まっているのでここに固定し、画面で決めるのは「機種の一覧」と「品番ノードに付けるラベル」だけにする。
//   機種は「管理表番号の先頭2文字 → 機種名」（例：C2 → ERL）の一覧で、プロジェクトごとに保存する。
//   機種ごとに「別の呼び方」（例：RL）と「ラベル付与の識別テキスト」（例：ERLP-）も持つ。
//   SO ノードの「対象機種」には、機種名と別の呼び方を「／」でつないで入れる（例：ERL／RL）。
//   品番ノードに付けるラベルは「記号 → 付与するラベル」の一覧（全機種で1つ）で、プロジェクトごとに保存する。
//   部品名の中の「ラベル付与の識別テキスト」の直後の英字が記号と一致したら、その行のラベルをすべて付ける。
//   シートの重複・行の重複は、取り込むたびに見つけて画面に出し、どれを残すかを利用者が選ぶ（保存しない）。
// 画面とサーバの両方から使うので、DB には触らない。

import {
  type ImportPlan,
  type PlannedHeader,
  type ReadTables,
  type SheetRef,
  type TableImportSettingBody,
} from "./table-import"

// aliases：別の呼び方（複数あるときは「／」区切り）。labelMarker：ラベル付与の識別テキスト
export type ModelEntry = { prefix: string; model: string; aliases: string; labelMarker: string }

export const MODEL_PREFIX_LENGTH = 2
const MODEL_MAP_ID = "models"
export const JOIN = "／"

// 機種の一覧の保存先（tableImports コンテナに、プロジェクトごとに1件）
export const modelsDocId = (projectId: string) => `so-parts-models_${projectId}`
export type ModelsDoc = { id: string; projectId: string; kind: "so-parts-models"; models: ModelEntry[]; updatedBy?: string; updatedAt: string }

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "")
// 「／」「/」で区切り、前後の空白と空の要素を除き、重なりを除いて「／」でつなぎ直す
export function cleanAliases(v: string): string {
  return [...new Set(v.split(/[／/]/).map((s) => s.trim()).filter(Boolean))].join(JOIN)
}

export function cleanModels(input: unknown): ModelEntry[] {
  const out: ModelEntry[] = []
  for (const m of Array.isArray(input) ? input : []) {
    const prefix = str(m?.prefix)
    const model = str(m?.model)
    if (prefix.length !== MODEL_PREFIX_LENGTH || !model) continue
    if (out.some((x) => x.prefix === prefix)) continue
    out.push({ prefix, model, aliases: cleanAliases(str(m?.aliases)), labelMarker: str(m?.labelMarker) })
  }
  return out
}

// SO ノードの「対象機種」に入れる値：機種名と別の呼び方を「／」でつなぐ（例：ERL／RL）
export function modelValue(m: Pick<ModelEntry, "model" | "aliases">): string {
  return [m.model, ...cleanAliases(m.aliases).split(JOIN).filter((a) => a && a !== m.model)].join(JOIN)
}

// ─────────────────────────────────────────────
// 品番ノードに付けるラベル（記号 → 付与するラベル）
// ─────────────────────────────────────────────
export type PartLabelRule = { code: string; labelIds: string[] }

// 保存先（tableImports コンテナに、プロジェクトごとに1件）
export const labelRulesDocId = (projectId: string) => `so-parts-label-rules_${projectId}`
export type LabelRulesDoc = { id: string; projectId: string; kind: "so-parts-label-rules"; rules: PartLabelRule[]; updatedBy?: string; updatedAt: string }

// 記号は全角を半角に寄せて比べる（部品名も同じく寄せてから読む）
export const normCode = (v: string) => v.normalize("NFKC").trim()

export function cleanLabelRules(input: unknown): PartLabelRule[] {
  const out: PartLabelRule[] = []
  for (const r of Array.isArray(input) ? input : []) {
    const code = normCode(str(r?.code))
    const raw: unknown[] = Array.isArray(r?.labelIds) ? r.labelIds : []
    const labelIds = [...new Set(raw.filter((x): x is string => typeof x === "string" && !!x))]
    if (!code || labelIds.length === 0) continue
    if (out.some((x) => x.code === code)) continue
    out.push({ code, labelIds })
  }
  return out
}

// 部品名から付けるラベルを求める。
//   部品名（全角は半角に寄せる）の中の「ラベル付与の識別テキスト」をすべて探し、その直後の英字を記号として読む。
//   記号が一覧にあれば、その行のラベルをすべて付ける。一覧にない記号は unmatched に入れる（英字がないときは空文字）。
export function partLabels(partName: string, markers: string[], rules: PartLabelRule[]): { labelIds: string[]; unmatched: string[] } {
  const text = (partName ?? "").normalize("NFKC")
  const byCode = new Map(rules.map((r) => [r.code, r.labelIds]))
  const labelIds: string[] = []
  const unmatched: string[] = []
  for (const marker of [...new Set(markers.map(normCode).filter(Boolean))]) {
    for (let i = text.indexOf(marker); i >= 0; i = text.indexOf(marker, i + marker.length)) {
      const code = text.slice(i + marker.length).match(/^[A-Za-z]*/)?.[0] ?? ""
      const ids = byCode.get(code)
      if (ids) {
        for (const id of ids) if (!labelIds.includes(id)) labelIds.push(id)
      } else if (!unmatched.includes(code)) unmatched.push(code)
    }
  }
  return { labelIds, unmatched }
}

export const labelMarkers = (models: ModelEntry[]) => models.map((m) => m.labelMarker).filter(Boolean)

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
    valueMaps: [{ id: MODEL_MAP_ID, name: "機種", entries: models.map((m) => ({ from: m.prefix, to: modelValue(m) })) }],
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

// 同じ SO のまとめ：別のシートに、管理表番号・工事名・発行日が同じ SO の行があれば、1つの SO として登録する（人には選ばせない）
//   同じシートの中で同じ SO が何度目に出てきたか（recordKey の末尾）も揃っているものを同じとみなす。
//   残す行（代表）：前の取り込みで登録した行があればそれ、なければ最初の行。
//   プロパティ：値が食い違うもの（シート名から取る担当者など）は、出てきた順に「／」でつなぐ。
//   品番：まとめた行すべての品番を、代表の SO につなぐ（同じ品番は1回だけ）。
export type MergedSo = {
  name: string
  markerValue: string
  suffixValue: string
  sheets: SheetRef[]
  // まとめた行がすべて、中身がまったく同じシートの組の中にあるか（シートの重複で説明がつくもの）
  bySheet: boolean
}

export function mergeSameSos(
  plan: ImportPlan,
  recorded: Set<string>,
  sheetGroups: SheetDuplicate[],
): { plan: ImportPlan; merged: MergedSo[] } {
  const groupOf = new Map<string, string>()
  for (const g of sheetGroups) for (const s of g.sheets) groupOf.set(sheetKey(s), g.id)
  const occurrence = (h: PlannedHeader) => h.recordKey.slice(h.recordKey.lastIndexOf("\u0000") + 1)
  const byKey = new Map<string, PlannedHeader[]>()
  for (const h of plan.headers) {
    const k = [h.baseName, h.markerValue, h.suffixValue, occurrence(h)].join("\u0000")
    byKey.set(k, [...(byKey.get(k) ?? []), h])
  }
  const repOf = new Map<string, string>()
  const headers: PlannedHeader[] = []
  const merged: MergedSo[] = []
  for (const hs of byKey.values()) {
    if (hs.length === 1) {
      headers.push(hs[0])
      continue
    }
    const rep = hs.find((h) => recorded.has(h.recordKey)) ?? hs[0]
    const properties: Record<string, string> = {}
    for (const key of new Set(hs.flatMap((h) => Object.keys(h.properties)))) {
      const values = [...new Set(hs.map((h) => (h.properties[key] ?? "").trim()).filter(Boolean))]
      if (values.length > 0) properties[key] = values.join("／")
    }
    headers.push({ ...rep, properties })
    for (const h of hs) repOf.set(h.recordKey, rep.recordKey)
    const groups = new Set(hs.map((h) => groupOf.get(sheetKey(h))))
    merged.push({
      name: rep.baseName,
      markerValue: rep.markerValue,
      suffixValue: rep.suffixValue,
      sheets: hs.map(({ file, sheet }) => ({ file, sheet })),
      bySheet: groups.size === 1 && !groups.has(undefined),
    })
  }
  // 元の並び（エクセルの順）を保つ
  const order = new Map(plan.headers.map((h, i) => [h.recordKey, i]))
  headers.sort((a, b) => order.get(a.recordKey)! - order.get(b.recordKey)!)
  const seen = new Set<string>()
  const links = plan.links.flatMap((l) => {
    const headerKey = repOf.get(l.headerKey) ?? l.headerKey
    const k = headerKey + "\u0000" + l.detailName
    if (seen.has(k)) return []
    seen.add(k)
    return [{ ...l, headerKey }]
  })
  return { plan: { ...plan, headers, links }, merged }
}
