"use client"

// SO部品摘要表の取り込み：エクセルから SO・品番のノードと、そのあいだのリレーションシップをまとめて作る。
//   1) 取り込む機種を選ぶ（管理表番号の先頭2文字 → 機種名・別の呼び方・ラベル付与の識別テキスト。一覧はプロジェクトに保存する）
//   2) 品番ノードに付けるラベルを決める（記号 → 付与するラベル。全機種で1つ。一覧はプロジェクトに保存する）。「AはBを構成部品に持つ」を抽出するときだけ出す
//   3) エクセルを選ぶ。抽出するもの（SO →「AはBを構成部品に持つ」→ 品番、SO →「AはBを仕様に持つ」→ SO仕様）を選んで抽出する
//   4) 抽出結果を確かめる。別のシートにある同じ SO（管理表番号・工事名・発行日が同じ）は、自動で1つの SO にまとめる（mergeSameSos）。
//      同じ SO のノードが今あれば、新しく作らずにそれにつなぐ。登録済みのものは出さない・数えない。
//      登録しないノードはチェックを外す。一番下の「登録する」で登録する（その横に登録する数を出す）
//      SO の品目名から SO仕様も読み取り（lib/so-spec-import.ts）、「SO仕様ノード」「リレーションシップ（AはBを仕様に持つ）」のタブに出す。
//      SO仕様ノードの名前は登録の前に直せる。直した行は、元の言葉をそのノードの別名に入れる
// 読み方は lib/so-parts-import.ts に固定してある。組み立ては lib/table-import.ts。

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { AlertTriangle, FileSpreadsheet, Loader2, Plus, RotateCw, Save, X } from "lucide-react"
import { Button, buttonVariants } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { TopBar } from "@/components/top-bar"
import { cn } from "@/lib/utils"
import { widthFoldName } from "@/lib/normalize"
import { useProject } from "@/app/project-context"
import { readXlsx } from "@/lib/xlsx-read"
import { runWithConcurrency } from "@/lib/concurrency"
import {
  SPEC_LABEL_NAME,
  SPEC_METHOD_LABEL,
  SPEC_REL_TYPE_NAME,
  SPEC_SOURCE_PROPERTY,
  specKey,
  specNodeIndex,
  type SpecMethod,
  type SpecNode,
  type SpecTextResult,
} from "@/lib/so-spec-import"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { LabelChip, LabelChips } from "@/components/label-chip"
import { sortByOrder } from "@/lib/organize"
import type { Label } from "@/lib/graph-types"
import {
  TRUE_VALUE,
  at,
  buildPlan,
  type CodeNameRules,
  detailProperties,
  headerNodeName,
  readTables,
  sameProperties,
  type ImportPlan,
  type PlannedDetail,
  type PlannedHeader,
  type ReadTables,
  type TableFile,
  type TableImportSettingBody,
} from "@/lib/table-import"
import {
  MODEL_PREFIX_LENGTH,
  cleanLabelRules,
  cleanModels,
  findSheetDuplicates,
  mergeSameSos,
  sheetKey,
  labelMarkers,
  normCode,
  partLabels,
  soPartsSetting,
  type MergedSo,
  type ModelEntry,
  type PartLabelRule,
} from "@/lib/so-parts-import"

// 抽出するもの（SO → 品番、SO → SO仕様）。選んだものだけを読み取り、出し、登録する
const PART_REL = "AはBを構成部品に持つ"
type Targets = { parts: boolean; spec: boolean }

type CheckResult = {
  // SO仕様：読み取れない理由（ラベル・リレーションシップタイプの欠け）、登録済みのノードと「AはBを仕様に持つ」
  spec: { problems: string[]; nodes: SpecNode[]; links: { startNodeId: string; endNodeId: string }[] }
  // 登録済みの「AはBを構成部品に持つ」
  partLinks: { startNodeId: string; endNodeId: string }[]
  problems: string[]
  missingProps: { labelName: string; name: string; dataType: string }[]
  headerNames: string[]
  // recordSources：そのノードのラベルの「出典を記録する」がオンか（オンのノードにだけ出典を足す）
  headerNodes: { id: string; name: string; properties: Record<string, string>; recordSources: boolean }[]
  records: { recordKey: string; nodeId: string }[]
  details: { id: string; name: string; labelIds: string[]; properties: Record<string, string>; recordSources: boolean }[]
  // 始点・終点のラベルの、ノード名の制約（半角の英数字・記号だけ）
  codeName: CodeNameRules
  // 始点・終点のラベルの「出典を記録する」（新しく作るノードに出典を足すか）
  recordSources: { header: boolean; detail: boolean }
}

// new：新しく作る／registered：前の取り込みで作った（飛ばす）／reuse：新しく作らず、同じ SO の今あるノードにつなぐ
// recordSources：このノードに出典（ファイル名）を足すか
type HeaderRow = PlannedHeader & { status: "new" | "registered" | "reuse"; name: string; reuseNodeId?: string; recordSources: boolean }

// 同じ SO かを見分けるプロパティ（管理表番号はノード名）。工事名は前後の空白、発行日は書き方（2011/1/5 と 2011-01-05）の違いを区別しない
const SAME_SO_TEXT = "工事名"
const SAME_SO_DATE = "発行日"
const dateKey = (v: string | undefined) => (v ?? "").match(/\d+/g)?.map((x) => String(Number(x))).join("-") ?? ""
const sameSo = (a: Record<string, string>, b: Record<string, string>) =>
  (a[SAME_SO_TEXT] ?? "").trim() === (b[SAME_SO_TEXT] ?? "").trim() && dateKey(a[SAME_SO_DATE]) === dateKey(b[SAME_SO_DATE])

// SOノードの名前を決める。管理表番号・工事名・発行日がすべて同じ SO ノードが今あれば、新しく作らずにそれにつなぐ（選ばせない）。
// 管理表番号が同じで工事名か発行日が違うものは別の SO として、名前に発行日を添えて新しく作る
function resolveHeaders(plan: ImportPlan, check: CheckResult): HeaderRow[] {
  const recorded = new Set(check.records.map((r) => r.recordKey))
  // 今あるノードを、名前の元（「C2Z-116(2011/1/5)」なら「C2Z-116」）ごとにまとめる
  const byBase = new Map<string, CheckResult["headerNodes"]>()
  for (const n of check.headerNodes) {
    const base = n.name.replace(/\(.*\)$/, "")
    byBase.set(base, [...(byBase.get(base) ?? []), n])
  }
  const taken = new Set(check.headerNames)
  return plan.headers.map((h) => {
    if (recorded.has(h.recordKey)) return { ...h, status: "registered", name: h.baseName, recordSources: false }
    const existing = (byBase.get(h.baseName) ?? []).find((n) => sameSo(n.properties, h.properties))
    if (existing) return { ...h, status: "reuse", name: existing.name, reuseNodeId: existing.id, recordSources: existing.recordSources }
    const name = headerNodeName(h.baseName, h.suffixValue, (n) => taken.has(n), check.codeName.header)
    taken.add(name)
    return { ...h, status: "new", name, recordSources: check.recordSources.header }
  })
}
// labelNames：登録後に付いているラベル（今あるノードは、付いているラベルに足りないものを足した結果）
// addedLabels：部品名から求めて新しく足すラベル。changedProps：プロパティの値が変わるか
// unmatched：部品名の「ラベル付与の識別テキスト」の直後の英字のうち、記号の一覧にないもの
type DetailRow = PlannedDetail & {
  status: "new" | "updated" | "unchanged"
  properties: Record<string, string>
  recordSources: boolean
  labelNames: string[]
  addedLabels: string[]
  changedProps: boolean
  unmatched: string[]
}

type Preview = {
  plan: ImportPlan
  check: CheckResult
  headers: HeaderRow[]
  details: DetailRow[]
  // 1つにまとめた同じ SO
  merged: MergedSo[]
  // 登録済みの「AはBを構成部品に持つ」の linkKey。画面に出さず、数えず、登録もしない
  registeredLinks: Set<string>
}

// SO仕様ノードの行。key は登録する名前の照合キー（名前が空の行は、元のキーの前に \u0000 を付けたもの）
//   baseKeys：この行にまとまった、読み取ったときの名前のキー（名前を直すと、これらをまとめて直す）
//   aliases：名前を直した行の、元の言葉（読み取ったときの名前）。登録するときに別名に入れる
type SpecNodeRow = {
  key: string
  name: string
  input: string
  baseKeys: string[]
  words: string[]
  methods: SpecMethod[]
  status: "new" | "existing"
  nodeId?: string
  aliases: string[]
  soCount: number
  firstText: string
  firstAt: string
  empty: boolean
}
// registered：前の取り込みで登録済みのリレーションシップ（同じ SO から同じ SO仕様ノードへ）
type SpecLinkRow = { headerKey: string; nodeKey: string; method: SpecMethod; registered: boolean; sourceDocName: string; at: string }
type SpecView = { nodes: SpecNodeRow[]; links: SpecLinkRow[]; rejected: { text: string; words: string[] }[] }
type SpecToRegister = { nodes: SpecNodeRow[]; links: SpecLinkRow[]; noLink: Set<string>; newNodes: number }
const specLinkKey = (l: { headerKey: string; nodeKey: string }) => `${l.headerKey}\u0001${l.nodeKey}`

const LIST_LIMIT = 500

// ─────────────────────────────────────────────
// 小さな部品
// ─────────────────────────────────────────────
// fold を渡すと、たためる区画になる。たたんだときは見出しと要約（summary）を1行で出し、「変更する」で開く。
// fold.locked のときは開いたままにする（設定がない・保存していない変更があるなど、隠すと困るとき）
function Section({ title, children, fold, sectionRef }: {
  title: string
  children: React.ReactNode
  fold?: { open: boolean; locked: boolean; summary: string; onToggle: (open: boolean) => void }
  sectionRef?: React.Ref<HTMLElement>
}) {
  if (fold && !fold.open && !fold.locked) {
    return (
      <section ref={sectionRef} className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-card px-4 py-3">
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
        <span className="min-w-0 flex-1 text-sm text-muted-foreground">{fold.summary}</span>
        <Button variant="outline" className={cn("h-7 px-3 text-xs", OFF)} onClick={() => fold.onToggle(true)}>変更する</Button>
      </section>
    )
  }
  return (
    <section ref={sectionRef} className="rounded-lg border border-border bg-card p-4">
      <div className="mb-2 flex items-center gap-3">
        <h3 className="flex-1 text-sm font-semibold text-foreground">{title}</h3>
        {fold && !fold.locked && <Button variant="outline" className={cn("h-7 px-3 text-xs", OFF)} onClick={() => fold.onToggle(false)}>閉じる</Button>}
      </div>
      {children}
    </section>
  )
}

function Stat({ label, value, tone }: { label: string; value: number | string; tone?: "warn" }) {
  return (
    <div className={cn("rounded-md border border-border px-3 py-2", tone === "warn" && "border-amber-400/60 bg-amber-50 dark:bg-amber-950/30")}>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-lg font-semibold tabular-nums text-foreground">{value}</div>
    </div>
  )
}

function Limited<T>({ items, render }: { items: T[]; render: (item: T, i: number) => React.ReactNode }) {
  return (
    <>
      {items.slice(0, LIST_LIMIT).map(render)}
      {items.length > LIST_LIMIT && (
        <tr><td colSpan={9} className="px-2 py-2 text-xs text-muted-foreground">ほか {items.length - LIST_LIMIT} 件（先頭の {LIST_LIMIT} 件だけを表示しています）</td></tr>
      )}
    </>
  )
}

const th = "sticky top-0 bg-muted px-2 py-1.5 text-left text-xs font-medium text-muted-foreground"
const td = "min-w-16 border-t border-border px-2 py-1 align-top text-xs"
const HEADER_COLUMN = "管理表番号"
const linkKey = (l: { headerKey: string; detailName: string }) => `${l.headerKey}${l.detailName}`
// 押せないボタン：薄く塗るのではなく、点線の枠・薄い文字にして、押せないことがひと目でわかるようにする
const OFF = "disabled:opacity-100 disabled:border-dashed disabled:border-border disabled:bg-transparent disabled:text-muted-foreground/70 disabled:shadow-none"

// ─────────────────────────────────────────────
// 画面
// ─────────────────────────────────────────────
export function TableImportScreen({ active }: { active?: boolean }) {
  const { currentProject } = useProject()
  const projectId = currentProject?.id

  // 機種の一覧（保存してあるもの）と、編集中のもの
  const [savedModels, setSavedModels] = useState<ModelEntry[]>([])
  const [models, setModels] = useState<ModelEntry[]>([])
  // 今回取り込む機種（先頭2文字）
  const [selected, setSelected] = useState<Set<string>>(new Set())
  // 1（機種）と2（品番ノードに付けるラベル）を開いているか。めったに変えないので、普段はたたむ
  const [openModels, setOpenModels] = useState(false)
  const [openRules, setOpenRules] = useState(false)
  // ファイルを読み込んだら、3 に表示を合わせる
  const fileSectionRef = useRef<HTMLElement>(null)
  // 品番ノードに付けるラベルの一覧（保存してあるもの）と、編集中のもの。ラベルはプロジェクトのもの（予約ラベルを除く）
  const [savedRules, setSavedRules] = useState<PartLabelRule[]>([])
  const [rules, setRules] = useState<PartLabelRule[]>([])
  const [labels, setLabels] = useState<Label[]>([])
  const [files, setFiles] = useState<TableFile[]>([])
  const [reading, setReading] = useState(false)
  // 抽出した時点の、DB の状態（登録済みのもの・今あるノード）。null＝まだ抽出していない
  const [check, setCheck] = useState<CheckResult | null>(null)
  // 抽出するもの。変えたら抽出し直す
  const [targets, setTargets] = useState<Targets>({ parts: true, spec: true })
  const [building, setBuilding] = useState(false)
  const [applying, setApplying] = useState(false)
  const [progress, setProgress] = useState("")
  const [result, setResult] = useState<string>("")
  const [error, setError] = useState("")
  const [tab, setTab] = useState<Tab>("headers")
  // 一覧で「登録する」のチェックを外したもの（SO は記録の鍵、品番は名前）
  const [skipHeaders, setSkipHeaders] = useState<Set<string>>(new Set())
  const [skipDetails, setSkipDetails] = useState<Set<string>>(new Set())
  const [skipLinks, setSkipLinks] = useState<Set<string>>(new Set())
  // SO仕様：品目名ごとの読み取り結果、読み取りの進み具合・失敗、直した名前（読み取ったときの名前のキー → 直した名前）、チェックを外したもの
  const [specReads, setSpecReads] = useState<Record<string, SpecTextResult>>({})
  const [specReading, setSpecReading] = useState<{ done: number; total: number } | null>(null)
  const [specError, setSpecError] = useState("")
  const [specRenames, setSpecRenames] = useState<Record<string, string>>({})
  const [skipSpecNodes, setSkipSpecNodes] = useState<Set<string>>(new Set())
  const [skipSpecLinks, setSkipSpecLinks] = useState<Set<string>>(new Set())
  // 読み取りを頼んだ品目名（同じものを二度頼まない）
  const specRequested = useRef<Set<string>>(new Set())
  const resetSpec = () => {
    specRequested.current = new Set()
    setSpecReads({})
    setSpecReading(null)
    setSpecError("")
    setSpecRenames({})
    setSkipSpecNodes(new Set())
    setSkipSpecLinks(new Set())
  }

  const load = useCallback(async () => {
    if (!projectId) return
    const [json, ruleJson, labelJson] = await Promise.all([
      fetch(`/api/table-imports?projectId=${projectId}`).then((r) => r.json()),
      fetch(`/api/table-imports/label-rules?projectId=${projectId}`).then((r) => r.json()),
      fetch(`/api/labels?projectId=${projectId}`).then((r) => r.json()),
    ])
    const list = cleanModels(json?.models)
    setSavedModels(list)
    setModels(list)
    setSelected(new Set(list.map((m) => m.prefix)))
    const ruleList = cleanLabelRules(ruleJson?.rules)
    setSavedRules(ruleList)
    setRules(ruleList)
    setLabels(sortByOrder((Array.isArray(labelJson) ? labelJson : []).filter((l: Label) => !l.system)))
  }, [projectId])

  // 機種の一覧は、プロジェクトごとに一度だけ読む（ほかのメニューと行き来しても、選んだ機種や入力中の内容を戻さない）
  const loadedFor = useRef<string | null>(null)
  useEffect(() => {
    if (!projectId || !active || loadedFor.current === projectId) return
    loadedFor.current = projectId
    load()
  }, [projectId, active, load])

  // プロジェクトを切り替えたら、読み込んだ表と抽出結果を捨てる
  useEffect(() => {
    setFiles([])
    setCheck(null)
    setResult("")
    setError("")
    resetSpec()
  }, [projectId])

  const trimmedModels = models.map((m) => ({ prefix: m.prefix.trim(), model: m.model.trim(), aliases: m.aliases.trim(), labelMarker: m.labelMarker.trim() }))
  const modelsDirty = JSON.stringify(cleanModels(trimmedModels)) !== JSON.stringify(savedModels) || trimmedModels.length !== savedModels.length
  // 入力の誤り（黙って捨てずに、保存の前に知らせる）
  const modelProblems = trimmedModels.flatMap((m, i) => {
    const out: string[] = []
    const n = i + 1
    if (m.prefix.length !== MODEL_PREFIX_LENGTH) out.push(`${n}行目：管理表番号の先頭は${MODEL_PREFIX_LENGTH}文字で入れてください`)
    if (!m.model) out.push(`${n}行目：機種名を入れてください`)
    if (m.prefix && trimmedModels.findIndex((x) => x.prefix === m.prefix) < i) out.push(`${n}行目：先頭${MODEL_PREFIX_LENGTH}文字「${m.prefix}」が、ほかの行と重なっています`)
    return out
  })
  const chosenModels = useMemo(() => savedModels.filter((m) => selected.has(m.prefix)), [savedModels, selected])

  // 品番ノードに付けるラベルの一覧：入力の誤り（黙って捨てずに、保存の前に知らせる）
  const labelName = useMemo(() => {
    const m = new Map(labels.map((l) => [l.id, l.name]))
    return (id: string) => m.get(id) ?? "（消されたラベル）"
  }, [labels])
  const rulesDirty = JSON.stringify(rules.map((r) => ({ code: normCode(r.code), labelIds: r.labelIds }))) !== JSON.stringify(savedRules)
  const ruleProblems = rules.flatMap((r, i) => {
    const out: string[] = []
    const n = i + 1
    const code = normCode(r.code)
    if (!code) out.push(`${n}行目：記号を入れてください`)
    else if (!/^[A-Za-z]+$/.test(code)) out.push(`${n}行目：記号は英字だけで入れてください`)
    if (r.labelIds.length === 0) out.push(`${n}行目：付与するラベルを1つ以上選んでください`)
    if (code && rules.findIndex((x) => normCode(x.code) === code) < i) out.push(`${n}行目：記号「${code}」が、ほかの行と重なっています`)
    return out
  })
  // たたんだときの要約
  const summarize = (xs: string[]) => (xs.length > 3 ? `${xs.slice(0, 3).join("、")} ほか ${xs.length - 3} 件` : xs.join("、"))
  const modelsSummary = chosenModels.length === 0 ? "取り込む機種が選ばれていません" : summarize(chosenModels.map((m) => {
    const extra = [m.aliases && `別の呼び方 ${m.aliases}`, m.labelMarker && `ラベル付与の識別テキスト ${m.labelMarker}`].filter(Boolean).join("、")
    return `${m.prefix}：${m.model}${extra ? `（${extra}）` : ""}`
  }))
  const rulesSummary = `記号 ${savedRules.length} 件` +
    (savedRules.length > 0 ? `（${savedRules.slice(0, 3).map((r) => `${r.code}：${r.labelIds.map(labelName).join("・")}`).join("、")}${savedRules.length > 3 ? " ほか" : ""}）` : "")

  const saveRules = async () => {
    if (!projectId) return
    setError("")
    const res = await fetch("/api/table-imports/label-rules", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId, rules: cleanLabelRules(rules) }),
    })
    const json = await res.json()
    if (!res.ok) { setError(json.error ?? "保存に失敗しました"); return }
    const list = cleanLabelRules(json.rules)
    setSavedRules(list)
    setRules(list)
  }
  const setting = useMemo(() => soPartsSetting(chosenModels), [chosenModels])

  const saveModels = async () => {
    if (!projectId) return
    setError("")
    const res = await fetch("/api/table-imports", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId, models: cleanModels(models) }),
    })
    const json = await res.json()
    if (!res.ok) { setError(json.error ?? "保存に失敗しました"); return }
    const list = cleanModels(json.models)
    // 新しく足した機種は、今回取り込むものに入れる
    const added = list.filter((m) => !savedModels.some((x) => x.prefix === m.prefix)).map((m) => m.prefix)
    setSavedModels(list)
    setModels(list)
    setSelected((cur) => new Set([...[...cur].filter((p) => list.some((m) => m.prefix === p)), ...added]))
    setCheck(null)
  }

  const tables: ReadTables | null = useMemo(() => (files.length > 0 ? readTables(files, HEADER_COLUMN) : null), [files])

  // シートの重複（取り込む機種の行があるシートだけ）
  const sheetDups = useMemo(() => {
    if (!tables) return []
    const prefixes = new Set(chosenModels.map((m) => m.prefix))
    const hasTarget = new Set(
      tables.rows.filter((r) => prefixes.has((r.values[HEADER_COLUMN] ?? "").trim().slice(0, MODEL_PREFIX_LENGTH))).map((r) => sheetKey(r)),
    )
    return findSheetDuplicates(tables).filter((g) => g.sheets.some((s) => hasTarget.has(sheetKey(s))))
  }, [tables, chosenModels])
  // 抽出結果。別のシートにある同じ SO は1つにまとめる（前の取り込みで登録した行を残す）
  const preview: Preview | null = useMemo(() => {
    if (!check || !tables) return null
    const s = soPartsSetting(chosenModels)
    const { plan, merged } = mergeSameSos(buildPlan(s, tables, check.codeName), new Set(check.records.map((r) => r.recordKey)), sheetDups)
    const headers = resolveHeaders(plan, check)
    const existing = new Map(check.details.map((d) => [d.name, d]))
    // 品番ノードに付けるラベル（保存してある一覧で決める。登録のときもサーバが同じ一覧で決める）
    const markers = labelMarkers(chosenModels)
    const known = new Set(labels.map((l) => l.id))
    const detailLabelName = s.detail.labelName
    const details: DetailRow[] = plan.details.map((d) => {
      const e = existing.get(d.name)
      const properties = detailProperties(d, s.detail, e?.properties)
      const found = partLabels(properties["部品名"] ?? "", markers, savedRules)
      const ids = found.labelIds.filter((id) => known.has(id))
      const before = e ? e.labelIds : []
      const addedLabels = ids.filter((id) => !before.includes(id)).map(labelName)
      const labelNames = e
        ? [...before.map(labelName), ...addedLabels]
        : [detailLabelName, ...ids.map(labelName).filter((n) => n !== detailLabelName)]
      const changedProps = !e || !sameProperties(e.properties, properties)
      return {
        ...d,
        properties,
        status: !e ? "new" : !changedProps && addedLabels.length === 0 ? "unchanged" : "updated",
        recordSources: e ? e.recordSources : check.recordSources.detail,
        labelNames,
        addedLabels: e ? addedLabels : [],
        changedProps,
        unmatched: found.unmatched,
      }
    })
    const nodeIdOfRecord = new Map(check.records.map((r) => [r.recordKey, r.nodeId]))
    const startIdOf = new Map(headers.map((h) => [h.recordKey, h.status === "registered" ? nodeIdOfRecord.get(h.recordKey) : h.status === "reuse" ? h.reuseNodeId : undefined]))
    const endIdOf = new Map(check.details.map((d) => [d.name, d.id]))
    const pairs = new Set(check.partLinks.map((l) => `${l.startNodeId}|${l.endNodeId}`))
    const registeredLinks = new Set(plan.links.filter((l) => {
      const a = startIdOf.get(l.headerKey)
      const b = endIdOf.get(l.detailName)
      return !!a && !!b && pairs.has(`${a}|${b}`)
    }).map(linkKey))
    return { plan, check, headers, details, merged, registeredLinks }
  }, [check, tables, chosenModels, sheetDups, savedRules, labels, labelName])

  // 登録するもの（チェックを外したもの・登録済みのものを除く）
  const toRegister = useMemo(() => {
    if (!preview) return null
    const headers = preview.headers.filter((h) => !skipHeaders.has(h.recordKey))
    const keys = new Set(headers.map((h) => h.recordKey))
    const chosen = preview.details.filter((d) => !skipDetails.has(d.name))
    const names = new Set(chosen.map((d) => d.name))
    // 「AはBを構成部品に持つ」を抽出しないときは、品番もリレーションシップも登録しない
    const all = targets.parts ? preview.plan.links.filter((l) => keys.has(l.headerKey) && names.has(l.detailName) && !skipLinks.has(linkKey(l))) : []
    // 登録済みのリレーションシップは登録しない
    const links = all.filter((l) => !preview.registeredLinks.has(linkKey(l)))
    // リレーションシップが1本もない品番ノードは、登録しない（登録済みのリレーションシップがあれば、更新はする）
    const linked = new Set(all.map((l) => l.detailName))
    const newLinked = new Set(links.map((l) => l.detailName))
    // 登録済みで変わらない品番ノードも、新しいリレーションシップの終点なら、そのノードを使うためにサーバへ送る（数えない）
    const details = chosen.filter((d) => linked.has(d.name) && (d.status !== "unchanged" || newLinked.has(d.name)))
    const noLink = new Set(targets.parts ? chosen.filter((d) => !linked.has(d.name)).map((d) => d.name) : [])
    return {
      headers, details, links, noLink,
      // 新しく作る SO だけを数える（前の取り込みで登録したもの・今あるノードにつなぐものは数えない）
      writtenHeaders: headers.filter((h) => h.status === "new").length,
      writtenDetails: details.filter((d) => d.status !== "unchanged").length,
    }
  }, [preview, targets.parts, skipHeaders, skipDetails, skipLinks])

  // SO仕様：読み取り結果を、ノードの行とリレーションシップの行にする（直した名前を当てて、同じ名前の行は1つにまとめる）
  const specView: SpecView | null = useMemo(() => {
    if (!preview || !targets.spec) return null
    const { check: c } = preview
    const index = specNodeIndex(c.spec.nodes)
    const nodeIdOfRecord = new Map(c.records.map((r) => [r.recordKey, r.nodeId]))
    const registeredPairs = new Set(c.spec.links.map((l) => `${l.startNodeId}|${l.endNodeId}`))
    const rows = new Map<string, SpecNodeRow & { so: Set<string> }>()
    const links = new Map<string, SpecLinkRow>()
    const rejected = new Map<string, string[]>()
    for (const h of preview.headers) {
      const text = h.properties[SPEC_SOURCE_PROPERTY] ?? ""
      const res = specReads[text]
      if (!res) continue
      if (res.rejected.length > 0) rejected.set(text, res.rejected)
      for (const r of res.reads) {
        const baseKey = specKey(r.name)
        const input = specRenames[baseKey] ?? r.name
        const name = input.trim()
        const hit = name ? index.get(specKey(name)) : undefined
        const key = name ? specKey(name) : `\u0000${baseKey}`
        let row = rows.get(key)
        if (!row) {
          row = {
            key, name: hit ? hit.node.name : name, input, baseKeys: [], words: [], methods: [],
            status: hit ? "existing" : "new", nodeId: hit?.node.id, aliases: [], soCount: 0,
            firstText: text, firstAt: at(h), empty: !name, so: new Set(),
          }
          rows.set(key, row)
        }
        if (!row.baseKeys.includes(baseKey)) row.baseKeys.push(baseKey)
        if (!row.words.includes(r.word)) row.words.push(r.word)
        if (!row.methods.includes(r.method)) row.methods.push(r.method)
        // 名前を直した言葉は、元の言葉（読み取ったときの名前）を別名に入れる
        if (name && specKey(r.name) !== specKey(row.name) && !row.aliases.some((a) => specKey(a) === specKey(r.name))) row.aliases.push(r.name)
        row.so.add(h.recordKey)
        const lk = specLinkKey({ headerKey: h.recordKey, nodeKey: key })
        if (!links.has(lk)) {
          const startId = h.status === "registered" ? nodeIdOfRecord.get(h.recordKey) : h.status === "reuse" ? h.reuseNodeId : undefined
          const registered = !!startId && !!row.nodeId && registeredPairs.has(`${startId}|${row.nodeId}`)
          links.set(lk, { headerKey: h.recordKey, nodeKey: key, method: r.method, registered, sourceDocName: h.file, at: at(h) })
        }
      }
    }
    return {
      nodes: [...rows.values()].map(({ so, ...row }) => ({ ...row, soCount: so.size })),
      links: [...links.values()],
      rejected: [...rejected].map(([text, words]) => ({ text, words })),
    }
  }, [preview, targets.spec, specReads, specRenames])

  // SO仕様で登録するもの（チェックを外したもの・登録済みのもの・名前が空のものを除く）
  const toRegisterSpec: SpecToRegister | null = useMemo(() => {
    if (!specView || !toRegister) return null
    const headerOn = new Set(toRegister.headers.map((h) => h.recordKey))
    const nodeByKey = new Map(specView.nodes.map((n) => [n.key, n]))
    const links = specView.links.filter((l) =>
      headerOn.has(l.headerKey) && !l.registered && !skipSpecNodes.has(l.nodeKey) && !nodeByKey.get(l.nodeKey)?.empty && !skipSpecLinks.has(specLinkKey(l)))
    // 登録するリレーションシップが1本もない SO仕様ノードは、登録しない
    const linked = new Set(links.map((l) => l.nodeKey))
    const nodes = specView.nodes.filter((n) => linked.has(n.key))
    const noLink = new Set(specView.nodes.filter((n) => !n.empty && !skipSpecNodes.has(n.key) && !linked.has(n.key)).map((n) => n.key))
    return { nodes, links, noLink, newNodes: nodes.filter((n) => n.status === "new").length }
  }, [specView, toRegister, skipSpecNodes, skipSpecLinks])

  // ファイルを読み込んだら、3（抽出するもの・抽出する）が見える位置に表示を合わせる（ページの長さが変わっても位置が飛ばないように）
  useEffect(() => {
    if (files.length > 0) fileSectionRef.current?.scrollIntoView({ block: "start" })
  }, [files])

  const onFiles = async (list: FileList | null) => {
    if (!list || list.length === 0) return
    setReading(true)
    setError("")
    setCheck(null)
    setResult("")
    try {
      const out: TableFile[] = []
      for (const f of Array.from(list)) out.push({ file: f.name, sheets: await readXlsx(await f.arrayBuffer()) })
      setFiles(out)
    } catch (e) {
      setError(e instanceof Error ? e.message : "ファイルを読めませんでした")
    } finally {
      setReading(false)
    }
  }

  const post = async (action: string, extra: Record<string, unknown> = {}) => {
    const res = await fetch("/api/table-imports/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId, models: chosenModels, action, ...extra }),
    })
    const json = await res.json()
    if (!res.ok) throw new Error(json.error ?? (action === "check" ? "抽出に失敗しました" : "登録に失敗しました"))
    return json
  }

  // 登録の小分けの1回分が失敗したら、少し待って同じものを送り直す（サーバ側は、登録済みのものを二重に登録しない）
  const postRetry = async (action: string, extra: Record<string, unknown>) => {
    for (let i = 0; ; i++) {
      try {
        return await post(action, extra)
      } catch (e) {
        if (i >= 4) throw e
        await new Promise((r) => setTimeout(r, 3000 * 2 ** i))
      }
    }
  }

  const extract = async () => {
    if (!tables) return
    setBuilding(true)
    setError("")
    setResult("")
    try {
      setCheck(await post("check"))
      setSkipHeaders(new Set())
      setSkipDetails(new Set())
      setSkipLinks(new Set())
      resetSpec()
      setTab("headers")
    } catch (e) {
      setError(e instanceof Error ? e.message : "抽出に失敗しました")
    } finally {
      setBuilding(false)
    }
  }

  // SO仕様の読み取り：抽出結果が出たら、まだ読んでいない品目名を小分けにして読む（照らし合わせ → 残りを LLM）。
  // 抽出し直して品目名が増えたら、増えた分だけ読む
  useEffect(() => {
    if (!preview || !targets.spec || preview.check.spec.problems.length > 0 || specError) return
    const texts = [...new Set(preview.headers.map((h) => (h.properties[SPEC_SOURCE_PROPERTY] ?? "").trim()))]
      .filter((t) => t && !specRequested.current.has(t))
    if (texts.length === 0) return
    for (const t of texts) specRequested.current.add(t)
    setSpecReading((cur) => ({ done: cur?.done ?? 0, total: (cur?.total ?? 0) + texts.length }))
    const batches: string[][] = []
    for (let i = 0; i < texts.length; i += 50) batches.push(texts.slice(i, i + 50))
    ;(async () => {
      try {
        await runWithConcurrency(batches.map((b) => async () => {
          const json = await postRetry("specRead", { texts: b })
          setSpecReads((cur) => {
            const next = { ...cur }
            for (const r of json.results as SpecTextResult[]) next[r.text] = r
            return next
          })
          setSpecReading((cur) => (cur ? { ...cur, done: cur.done + b.length } : cur))
        }), 3)
        setSpecReading((cur) => (cur && cur.done >= cur.total ? null : cur))
      } catch (e) {
        setSpecError(e instanceof Error ? e.message : "SO仕様の読み取りに失敗しました")
        setSpecReading(null)
      }
    })()
  }, [targets.spec, preview, specError]) // eslint-disable-line react-hooks/exhaustive-deps

  // 読み取りに失敗したとき：読めていない品目名を読み直す
  const retrySpec = () => {
    specRequested.current = new Set(Object.keys(specReads))
    setSpecReading(null)
    setSpecError("")
  }

  const apply = async () => {
    if (!preview || !toRegister) return
    // チェックを外したもの・登録済みのものを除いて登録する
    const sendDetails = new Set(toRegister.details.map((d) => d.name))
    const p = {
      ...preview,
      headers: toRegister.headers,
      plan: { ...preview.plan, details: preview.plan.details.filter((d) => sendDetails.has(d.name)), links: toRegister.links },
    }
    const H = setting.header.labelName
    const D = setting.detail.labelName
    const msg = [
      "次の内容で登録します。",
      `・${H}ノード：${toRegister.writtenHeaders} 件`,
      ...(targets.parts ? [
        `・${D}ノード：${toRegister.writtenDetails} 件`,
        `・リレーションシップ（${PART_REL}）：${toRegister.links.length} 件`,
      ] : []),
      ...(toRegisterSpec ? [
        `・${SPEC_LABEL_NAME}ノード：新規 ${toRegisterSpec.newNodes} 件`,
        `・リレーションシップ（${SPEC_REL_TYPE_NAME}）：${toRegisterSpec.links.length} 件`,
      ] : []),
    ].join("\n")
    if (!confirm(msg)) return
    setApplying(true)
    setError("")
    setResult("")
    try {
      if (p.check.missingProps.length > 0) {
        setProgress("プロパティ定義を登録しています")
        await post("schema")
      }
      const headerIds = new Map<string, string>()
      let createdHeaders = 0
      let reusedHeaders = 0
      for (let i = 0; i < p.headers.length; i += 100) {
        setProgress(`${H}ノード ${Math.min(i + 100, p.headers.length)} / ${p.headers.length}`)
        const items = p.headers.slice(i, i + 100).map(({ status, name, reuseNodeId, recordSources, ...h }) => ({ ...h, ...(status === "reuse" ? { reuseNodeId } : {}) }))
        const json = await postRetry("headers", { items })
        for (const r of json.results) {
          headerIds.set(r.recordKey, r.nodeId)
          if (r.created) createdHeaders++
          if (r.reused) reusedHeaders++
        }
      }
      const detailIds = new Map<string, string>()
      const detailCount = { created: 0, updated: 0 }
      const items = p.plan.details.map((d) => ({ name: d.name, variants: d.variants, expanded: d.expanded }))
      for (let i = 0; i < items.length; i += 200) {
        setProgress(`${D}ノード ${Math.min(i + 200, items.length)} / ${items.length}`)
        const json = await postRetry("details", { items: items.slice(i, i + 200) })
        for (const r of json.results) {
          detailIds.set(r.name, r.nodeId)
          if (r.status === "created") detailCount.created++
          if (r.status === "updated") detailCount.updated++
        }
      }
      const links = p.plan.links.flatMap((l) => {
        const startNodeId = headerIds.get(l.headerKey)
        const endNodeId = detailIds.get(l.detailName)
        return startNodeId && endNodeId ? [{ startNodeId, endNodeId, sourceDocName: l.sourceDocName }] : []
      })
      let createdLinks = 0
      let skippedLinks = 0
      for (let i = 0; i < links.length; i += 300) {
        setProgress(`リレーションシップ ${Math.min(i + 300, links.length)} / ${links.length}`)
        const json = await postRetry("links", { items: links.slice(i, i + 300) })
        createdLinks += json.created
        skippedLinks += json.skipped
      }
      // SO仕様：ノード（今あるノードは使う。名前を直した行は元の言葉を別名に入れる）→「AはBを仕様に持つ」
      const spec = { created: 0, aliases: 0, links: 0, skipped: 0 }
      if (toRegisterSpec && toRegisterSpec.links.length > 0) {
        const specIds = new Map<string, string>()
        const nodeItems = toRegisterSpec.nodes.map((n) => ({ key: n.key, name: n.name, aliases: n.aliases }))
        for (let i = 0; i < nodeItems.length; i += 100) {
          setProgress(`${SPEC_LABEL_NAME}ノード ${Math.min(i + 100, nodeItems.length)} / ${nodeItems.length}`)
          const json = await postRetry("specNodes", { items: nodeItems.slice(i, i + 100) })
          for (const r of json.results) {
            specIds.set(r.key, r.nodeId)
            if (r.created) spec.created++
            spec.aliases += r.addedAliases
          }
        }
        const specLinks = toRegisterSpec.links.flatMap((l) => {
          const startNodeId = headerIds.get(l.headerKey)
          const endNodeId = specIds.get(l.nodeKey)
          return startNodeId && endNodeId ? [{ startNodeId, endNodeId, sourceDocName: l.sourceDocName }] : []
        })
        for (let i = 0; i < specLinks.length; i += 300) {
          setProgress(`リレーションシップ（${SPEC_REL_TYPE_NAME}） ${Math.min(i + 300, specLinks.length)} / ${specLinks.length}`)
          const json = await postRetry("links", { kind: "spec", items: specLinks.slice(i, i + 300) })
          spec.links += json.created
          spec.skipped += json.skipped
        }
      }
      setResult("登録しました。" + [
        `${H}ノード：新規 ${createdHeaders} 件`,
        ...(targets.parts ? [
          `${D}ノード：新規 ${detailCount.created} 件・今あるノードにプロパティの値やラベルを登録したもの ${detailCount.updated} 件`,
          `リレーションシップ（${PART_REL}）：新規 ${createdLinks} 件`,
        ] : []),
        ...(toRegisterSpec ? [
          `${SPEC_LABEL_NAME}ノード：新規 ${spec.created} 件（別名に入れた元の言葉 ${spec.aliases} 件）`,
          `リレーションシップ（${SPEC_REL_TYPE_NAME}）：新規 ${spec.links} 件`,
        ] : []),
      ].join("／"))
      setCheck(null)
    } catch (e) {
      setError(`${e instanceof Error ? e.message : "登録に失敗しました"}（途中まで登録されています。もう一度抽出すると、登録済みのものは登録しません）`)
    } finally {
      setApplying(false)
      setProgress("")
    }
  }

  if (!currentProject) return null

  const sheetLabel = (s: { file: string; sheet: string }) => (files.length > 1 ? `${s.file}／${s.sheet}` : s.sheet)

  return (
    <div className="flex h-full flex-col">
      <TopBar group="データ取り込み" title="SO部品摘要表の取り込み" />
      <div className="flex-1 space-y-4 overflow-y-auto p-6">
        {/* 機種 */}
        <Section title="1. 取り込む機種を選ぶ"
          fold={{ open: openModels, locked: chosenModels.length === 0 || modelsDirty, summary: modelsSummary, onToggle: setOpenModels }}>
          <p className="mb-2 text-xs text-muted-foreground">
            管理表番号の先頭{MODEL_PREFIX_LENGTH}文字で機種を見分けます。機種名と別の呼び方は「／」でつないで、SOノードのプロパティ「対象機種」に入ります。ラベル付与の識別テキストは、品番ノードに付けるラベルを決めるのに使います。チェックを付けた機種の行だけを取り込みます。
          </p>
          <table className="text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground">
                <th className="px-1 pb-1 font-medium">今回取り込む</th>
                <th className="px-1 pb-1 font-medium">管理表番号の先頭{MODEL_PREFIX_LENGTH}文字</th>
                <th className="px-1 pb-1 font-medium">機種名</th>
                <th className="px-1 pb-1 font-medium">別の呼び方</th>
                <th className="px-1 pb-1 font-medium">ラベル付与の識別テキスト</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {models.map((m, i) => {
                const saved = savedModels.some((x) => x.prefix === m.prefix.trim() && x.model === m.model.trim())
                return (
                  <tr key={i}>
                    <td className="px-1 py-0.5 text-center">
                      <input type="checkbox" disabled={!saved} title={saved ? undefined : "保存すると選べます"} checked={saved && selected.has(m.prefix.trim())}
                        onChange={(e) => {
                          const next = new Set(selected)
                          if (e.target.checked) next.add(m.prefix.trim())
                          else next.delete(m.prefix.trim())
                          setSelected(next)
                          setCheck(null)
                        }} />
                    </td>
                    <td className="px-1 py-0.5">
                      <Input className="h-8 w-24" maxLength={MODEL_PREFIX_LENGTH} value={m.prefix}
                        onChange={(e) => setModels(models.map((x, j) => (j === i ? { ...x, prefix: e.target.value } : x)))} />
                    </td>
                    <td className="px-1 py-0.5">
                      <Input className="h-8 w-40" value={m.model}
                        onChange={(e) => setModels(models.map((x, j) => (j === i ? { ...x, model: e.target.value } : x)))} />
                    </td>
                    <td className="px-1 py-0.5">
                      <Input className="h-8 w-40" value={m.aliases} placeholder="複数は「／」で区切る"
                        onChange={(e) => setModels(models.map((x, j) => (j === i ? { ...x, aliases: e.target.value } : x)))} />
                    </td>
                    <td className="px-1 py-0.5">
                      <Input className="h-8 w-40" value={m.labelMarker}
                        onChange={(e) => setModels(models.map((x, j) => (j === i ? { ...x, labelMarker: e.target.value } : x)))} />
                    </td>
                    <td className="px-1 py-0.5">
                      <Button size="icon" variant="ghost" className="h-8 w-8" aria-label="この機種を消す"
                        onClick={() => setModels(models.filter((_, j) => j !== i))}>
                        <X className="h-4 w-4" />
                      </Button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          {modelsDirty && modelProblems.length > 0 && (
            <ul className="mt-1 space-y-0.5 text-xs text-destructive">{modelProblems.map((p) => <li key={p}>{p}</li>)}</ul>
          )}
          <div className="mt-2 flex items-center gap-2">
            <Button variant="outline" className="h-8 gap-1.5 shadow-sm" onClick={() => setModels([...models, { prefix: "", model: "", aliases: "", labelMarker: "" }])}>
              <Plus className="h-3.5 w-3.5" />機種を足す
            </Button>
            {modelsDirty && (
              <>
                <Button className={cn("h-8 gap-1.5", OFF)} disabled={modelProblems.length > 0} onClick={saveModels}>
                  <Save className="h-3.5 w-3.5" />機種の一覧を保存
                </Button>
                <span className="text-xs text-amber-700">
                  {modelProblems.length > 0 ? "入力を直すと保存できます" : "保存していない変更があります（保存すると取り込みに使えます）"}
                </span>
              </>
            )}
          </div>
        </Section>

        {/* 品番ノードに付けるラベル（「AはBを構成部品に持つ」を抽出するときだけ使う） */}
        {targets.parts && <Section title="2. 品番ノードに付けるラベル"
          fold={{ open: openRules, locked: savedRules.length === 0 || rulesDirty, summary: rulesSummary, onToggle: setOpenRules }}>
          <p className="mb-2 text-xs text-muted-foreground">
            部品名の中の「ラベル付与の識別テキスト」の直後の英字が記号と一致したら、その行のラベルをすべて付けます。
          </p>
          {rules.length > 0 && (
            <table className="text-sm">
              <thead>
                <tr className="text-left text-xs text-muted-foreground">
                  <th className="px-1 pb-1 font-medium">記号</th>
                  <th className="px-1 pb-1 font-medium">付与するラベル</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rules.map((r, i) => (
                  <tr key={i}>
                    <td className="px-1 py-1 align-top">
                      <Input className="h-8 w-24" value={r.code}
                        onChange={(e) => setRules(rules.map((x, j) => (j === i ? { ...x, code: e.target.value } : x)))} />
                    </td>
                    <td className="px-1 py-1 align-top">
                      <div className="flex min-h-8 flex-wrap items-center gap-1.5">
                        {r.labelIds.map((id) => (
                          <LabelChip key={id} name={labelName(id)}
                            onRemove={() => setRules(rules.map((x, j) => (j === i ? { ...x, labelIds: x.labelIds.filter((v) => v !== id) } : x)))} />
                        ))}
                        <Select value="" onValueChange={(v) => {
                          if (v) setRules(rules.map((x, j) => (j === i && !x.labelIds.includes(v) ? { ...x, labelIds: [...x.labelIds, v] } : x)))
                        }}>
                          <SelectTrigger className="h-7 w-auto gap-1 border-dashed px-2 text-xs">
                            <SelectValue><span className="flex items-center gap-1"><Plus className="h-3 w-3" />ラベルを追加</span></SelectValue>
                          </SelectTrigger>
                          <SelectContent className="max-h-72">
                            {labels.filter((l) => !r.labelIds.includes(l.id)).map((l) => (
                              <SelectItem key={l.id} value={l.id}>{l.name}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </td>
                    <td className="px-1 py-1 align-top">
                      <Button size="icon" variant="ghost" className="h-8 w-8" aria-label="この記号を消す"
                        onClick={() => setRules(rules.filter((_, j) => j !== i))}>
                        <X className="h-4 w-4" />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {rulesDirty && ruleProblems.length > 0 && (
            <ul className="mt-1 space-y-0.5 text-xs text-destructive">{ruleProblems.map((p) => <li key={p}>{p}</li>)}</ul>
          )}
          <div className="mt-2 flex items-center gap-2">
            <Button variant="outline" className="h-8 gap-1.5 shadow-sm" onClick={() => setRules([...rules, { code: "", labelIds: [] }])}>
              <Plus className="h-3.5 w-3.5" />記号を足す
            </Button>
            {rulesDirty && (
              <>
                <Button className={cn("h-8 gap-1.5", OFF)} disabled={ruleProblems.length > 0} onClick={saveRules}>
                  <Save className="h-3.5 w-3.5" />品番ノードに付けるラベルの一覧を保存
                </Button>
                <span className="text-xs text-amber-700">
                  {ruleProblems.length > 0 ? "入力を直すと保存できます" : "保存していない変更があります（保存すると取り込みに使えます）"}
                </span>
              </>
            )}
          </div>
        </Section>}

        {/* エクセル */}
        <Section title="3. SO部品摘要表のファイル（エクセル）を選ぶ" sectionRef={fileSectionRef}>
          <div className="flex flex-wrap items-center gap-3">
            <label className={cn(buttonVariants({ variant: "outline" }), "h-8 cursor-pointer gap-1.5 shadow-sm")}>
              <FileSpreadsheet className="h-4 w-4" />ファイルを選ぶ（.xlsx・複数可）
              <input type="file" accept=".xlsx" multiple className="hidden" onChange={(e) => { onFiles(e.target.files); e.target.value = "" }} />
            </label>
            {reading && <span className="flex items-center gap-1.5 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />読み込んでいます</span>}
            {files.map((f) => (
              <span key={f.file} className="text-sm text-foreground">{f.file}（シート {f.sheets.length} 枚）</span>
            ))}
          </div>
          {/* 抽出するもの。変えたら抽出結果を閉じ、抽出し直す */}
          {tables && (
            <div className="mt-3 space-y-1">
              <div className="text-sm font-medium">抽出するもの</div>
              {([
                ["parts", `${setting.header.labelName} →「${PART_REL}」→ ${setting.detail.labelName}`],
                ["spec", `${setting.header.labelName} →「${SPEC_REL_TYPE_NAME}」→ ${SPEC_LABEL_NAME}`],
              ] as const).map(([k, label]) => (
                <label key={k} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" disabled={applying} checked={targets[k]} onChange={(e) => {
                    setTargets({ ...targets, [k]: e.target.checked })
                    setCheck(null)
                    setResult("")
                    resetSpec()
                  }} />
                  {label}
                </label>
              ))}
            </div>
          )}
          {/* 抽出する（抽出したあとは出さない。機種・ファイル・抽出するものを変えると、また出る） */}
          {tables && !check && (
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <Button className={cn("h-8", OFF)} onClick={extract} disabled={chosenModels.length === 0 || (!targets.parts && !targets.spec) || building}>
                {building && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}抽出する
              </Button>
              {chosenModels.length === 0 && <span className="text-xs text-amber-700">取り込む機種を選んでください</span>}
              {chosenModels.length > 0 && !targets.parts && !targets.spec && <span className="text-xs text-amber-700">抽出するものを選んでください</span>}
            </div>
          )}
          {error && !check && <p className="mt-2 whitespace-pre-wrap text-sm text-destructive">{error}</p>}
        </Section>

        {/* 登録の結果（登録が済むと抽出結果は閉じるので、その場所に出す） */}
        {result && !check && (
          <Section title="4. 登録の結果">
            <p className="text-sm text-foreground">{result}</p>
          </Section>
        )}

        {/* 抽出結果 */}
        {check && tables && (
          <Section title="4. 抽出結果を確かめて登録する">
            {/* 登録している間は、選択やチェックを変えられないようにする */}
            <fieldset disabled={applying} className="min-w-0 space-y-4">
              {tables.sheetsWithoutHeader.length > 0 && (
                <p className="text-sm text-muted-foreground">
                  読み込まなかったシート：{tables.sheetsWithoutHeader.map(sheetLabel).join("、")}（「{HEADER_COLUMN}」の列がないため）
                </p>
              )}

              {preview && preview.merged.length > 0 && (() => {
                const sheetMerged = preview.merged.filter((m) => m.bySheet).length
                const soMerged = preview.merged.length - sheetMerged
                const parts = [
                  ...(sheetDups.length > 0 ? [`シート ${sheetDups.length} 件（${sheetDups.map((g) => g.sheets.map((x) => x.sheet).join(" と ")).join("、")}）`] : []),
                  ...(soMerged > 0 ? [`SO ${soMerged} 件`] : []),
                ]
                return parts.length > 0 && (
                  <p className="text-sm text-muted-foreground">同じ中身のため1つにまとめたもの：{parts.join("、")}</p>
                )
              })()}

              {preview && toRegister && (
                <>
                  <PreviewView preview={preview} draft={setting} targets={targets} tab={tab} setTab={setTab}
                    toRegister={toRegister} skipHeaders={skipHeaders} skipDetails={skipDetails} skipLinks={skipLinks}
                    spec={{
                      view: specView, toRegister: toRegisterSpec, reading: specReading, error: specError, onRetry: retrySpec,
                      skipNodes: skipSpecNodes, skipLinks: skipSpecLinks,
                      onToggleNode: (keys, on) => {
                        const next = new Set(skipSpecNodes)
                        for (const k of keys) if (on) next.delete(k); else next.add(k)
                        setSkipSpecNodes(next)
                      },
                      onToggleLink: (keys, on) => {
                        const next = new Set(skipSpecLinks)
                        for (const k of keys) if (on) next.delete(k); else next.add(k)
                        setSkipSpecLinks(next)
                      },
                      onRename: (row, value) => {
                        const next = { ...specRenames }
                        // ノード名は一意にするので、全角・半角を揃えてから入れる
                        for (const k of row.baseKeys) next[k] = widthFoldName(value)
                        setSpecRenames(next)
                      },
                    }}
                    onToggleLink={(keys, on) => {
                      const next = new Set(skipLinks)
                      for (const k of keys) if (on) next.delete(k); else next.add(k)
                      setSkipLinks(next)
                    }}
                    onToggleHeader={(keys, on) => {
                      const next = new Set(skipHeaders)
                      for (const k of keys) if (on) next.delete(k); else next.add(k)
                      setSkipHeaders(next)
                    }}
                    onToggleDetail={(names, on) => {
                      const next = new Set(skipDetails)
                      for (const k of names) if (on) next.delete(k); else next.add(k)
                      setSkipDetails(next)
                    }}
                  />
                  {/* 登録する（一覧の一番下） */}
                  <div className="flex flex-wrap items-center justify-end gap-3 border-t border-border pt-3">
                    {progress && <span className="text-xs text-muted-foreground">{progress}</span>}
                    {specReading && <span className="text-xs text-muted-foreground">{SPEC_LABEL_NAME}を読み取り終わると、登録できます</span>}
                    {/* 登録する数（選んだものだけ） */}
                    {!progress && !specReading && (() => {
                      const counts: [string, number][] = [
                        [`${setting.header.labelName}ノード`, toRegister.writtenHeaders],
                        ...(targets.parts ? [
                          [`${setting.detail.labelName}ノード`, toRegister.writtenDetails],
                          [`リレーションシップ（${PART_REL}）`, toRegister.links.length],
                        ] as [string, number][] : []),
                        ...(toRegisterSpec ? [
                          [`${SPEC_LABEL_NAME}ノード`, toRegisterSpec.newNodes],
                          [`リレーションシップ（${SPEC_REL_TYPE_NAME}）`, toRegisterSpec.links.length],
                        ] as [string, number][] : []),
                      ]
                      return (
                        <span className="text-sm text-muted-foreground">
                          登録するもの：{counts.map(([label, n], i) => (
                            <span key={label}>{i > 0 && "、"}{label} <span className="font-medium tabular-nums text-foreground">{n.toLocaleString()}</span> 件</span>
                          ))}
                        </span>
                      )
                    })()}
                    <Button variant="success" className={cn("h-9 px-4", OFF)} onClick={apply} disabled={applying || preview.check.problems.length > 0 || !!specReading}>
                      {applying && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}登録する
                    </Button>
                  </div>
                </>
              )}
              {error && <p className="whitespace-pre-wrap text-sm text-destructive">{error}</p>}
            </fieldset>
          </Section>
        )}
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────
// 抽出結果の一覧
// ─────────────────────────────────────────────
type Tab = "headers" | "details" | "links" | "specNodes" | "specLinks" | "skipped" | "other"

type SpecProps = {
  view: SpecView | null
  toRegister: SpecToRegister | null
  reading: { done: number; total: number } | null
  error: string
  onRetry: () => void
  skipNodes: Set<string>
  skipLinks: Set<string>
  onToggleNode: (keys: string[], on: boolean) => void
  onToggleLink: (keys: string[], on: boolean) => void
  onRename: (row: SpecNodeRow, value: string) => void
}

// SO仕様ノードの名前の入力欄。打っている途中で行がまとまって入力が途切れないよう、確定（Enter・欄を離れる）したときに反映する
function SpecNameInput({ row, onRename }: { row: SpecNodeRow; onRename: (row: SpecNodeRow, value: string) => void }) {
  const [value, setValue] = useState(row.input)
  useEffect(() => setValue(row.input), [row.input])
  const commit = () => { if (value !== row.input) onRename(row, value) }
  return (
    <Input className="h-7 min-w-44 text-xs font-medium" value={value}
      onChange={(e) => setValue(e.target.value)} onBlur={commit}
      onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur() }} />
  )
}

function PreviewView({
  preview,
  draft,
  targets,
  tab,
  setTab,
  toRegister,
  skipHeaders,
  skipDetails,
  skipLinks,
  onToggleLink,
  onToggleHeader,
  onToggleDetail,
  spec,
}: {
  preview: Preview
  draft: TableImportSettingBody
  targets: Targets
  tab: Tab
  setTab: (t: Tab) => void
  toRegister: { headers: HeaderRow[]; details: DetailRow[]; links: ImportPlan["links"]; noLink: Set<string>; writtenHeaders: number; writtenDetails: number }
  skipHeaders: Set<string>
  skipDetails: Set<string>
  skipLinks: Set<string>
  onToggleLink: (keys: string[], on: boolean) => void
  onToggleHeader: (recordKeys: string[], on: boolean) => void
  onToggleDetail: (names: string[], on: boolean) => void
  spec: SpecProps
}) {
  const { plan, check, headers, details, merged } = preview
  const reasons = useMemo(() => {
    const m = new Map<string, typeof plan.skippedRows>()
    for (const s of plan.skippedRows) m.set(s.reason, [...(m.get(s.reason) ?? []), s])
    return [...m]
  }, [plan.skippedRows])
  const [reason, setReason] = useState<string>("")
  const shownSkipped = reasons.find(([r]) => r === reason)?.[1] ?? reasons[0]?.[1] ?? []
  const headerProps = draft.header.properties.map((p) => p.property)
  const detailProps = [...draft.detail.properties.map((p) => p.property), ...(draft.detail.expansion ? [draft.detail.expansion.property] : [])]
  const expansionProp = draft.detail.expansion?.property
  // 品番ノードの出典：その品番が出てくるエクセルのファイル名（リレーションシップの出典と同じ）
  const detailSources = useMemo(() => {
    const m = new Map<string, string[]>()
    for (const l of plan.links) {
      const list = m.get(l.detailName) ?? []
      if (!list.includes(l.sourceDocName)) list.push(l.sourceDocName)
      m.set(l.detailName, list)
    }
    return m
  }, [plan.links])
  const headerByKey = useMemo(() => new Map(headers.map((h) => [h.recordKey, h])), [headers])
  const unmatched = useMemo(() => details.filter((d) => d.unmatched.length > 0), [details])

  // 一覧の絞り込みとページ送り（全件を見られるように。1ページ PAGE 件）
  const PAGE = 200
  const [query, setQuery] = useState("")
  const [page, setPage] = useState(0)
  useEffect(() => setPage(0), [query, tab, reason])
  // 全角・半角の違い（ＴＯＰ と TOP など）を区別せずに探す
  const fold = (v: string) => v.normalize("NFKC").toLowerCase()
  const q = fold(query.trim())
  const fHeaders = useMemo(() => {
    const hit = (vals: string[]) => !q || vals.some((v) => fold(v).includes(q))
    // 新しく作る SO だけを出す（前の取り込みで登録したもの・今あるノードにつなぐものは出さない）
    return headers.filter((h) => h.status === "new" && hit([h.name, h.sheet, ...Object.values(h.properties)]))
  }, [headers, q]) // eslint-disable-line react-hooks/exhaustive-deps
  const fDetails = useMemo(() => {
    const hit = (vals: string[]) => !q || vals.some((v) => fold(v).includes(q))
    return details.filter((d) => d.status !== "unchanged" && hit([d.name, ...Object.values(d.properties)]))
  }, [details, q]) // eslint-disable-line react-hooks/exhaustive-deps
  const fLinks = useMemo(() => {
    const hit = (vals: string[]) => !q || vals.some((v) => fold(v).includes(q))
    return plan.links.filter((l) => !preview.registeredLinks.has(linkKey(l)) && hit([headerByKey.get(l.headerKey)?.name ?? "", l.detailName]))
  }, [plan.links, preview.registeredLinks, headerByKey, q]) // eslint-disable-line react-hooks/exhaustive-deps
  const fSkipped = useMemo(() => {
    const hit = (vals: string[]) => !q || vals.some((v) => fold(v).includes(q))
    return shownSkipped.filter((s) => hit([s.at, s.summary]))
  }, [shownSkipped, q]) // eslint-disable-line react-hooks/exhaustive-deps
  const specNodeByKey = useMemo(() => new Map((spec.view?.nodes ?? []).map((n) => [n.key, n])), [spec.view])
  const fSpecNodes = useMemo(() => {
    const hit = (vals: string[]) => !q || vals.some((v) => fold(v).includes(q))
    // 今あるノードで、つながるリレーションシップがすべて登録済みのものは出さない
    const pending = new Set((spec.view?.links ?? []).filter((l) => !l.registered).map((l) => l.nodeKey))
    return (spec.view?.nodes ?? []).filter((n) => pending.has(n.key) && hit([n.name, n.input, ...n.words, n.firstText]))
  }, [spec.view, q]) // eslint-disable-line react-hooks/exhaustive-deps
  const fSpecLinks = useMemo(() => {
    const hit = (vals: string[]) => !q || vals.some((v) => fold(v).includes(q))
    return (spec.view?.links ?? []).filter((l) => !l.registered && hit([headerByKey.get(l.headerKey)?.name ?? "", specNodeByKey.get(l.nodeKey)?.name ?? ""]))
  }, [spec.view, headerByKey, specNodeByKey, q]) // eslint-disable-line react-hooks/exhaustive-deps
  const total = tab === "headers" ? fHeaders.length : tab === "details" ? fDetails.length : tab === "links" ? fLinks.length
    : tab === "specNodes" ? fSpecNodes.length : tab === "specLinks" ? fSpecLinks.length : tab === "skipped" ? fSkipped.length : 0
  const pageOf = <T,>(xs: T[]) => xs.slice(page * PAGE, (page + 1) * PAGE)

  // 見出しのチェックボックスでまとめて付け外しする対象：絞り込んだ行（全ページ）のうち、付け外しできるもの
  const bulk = useMemo(() => {
    const headerKeys = fHeaders.map((h) => h.recordKey)
    const detailKeys = fDetails.filter((d) => !toRegister.noLink.has(d.name)).map((d) => d.name)
    const linkKeys = fLinks.filter((l) => {
      const h = headerByKey.get(l.headerKey)
      const startOff = !h || h.status === "registered" ? false : skipHeaders.has(l.headerKey)
      return !startOff && !skipDetails.has(l.detailName)
    }).map((l) => `${l.headerKey}\u0001${l.detailName}`)
    const specNodeKeys = fSpecNodes.filter((n) => !n.empty && !spec.toRegister?.noLink.has(n.key)).map((n) => n.key)
    const specLinkKeys = fSpecLinks.filter((l) => {
      const h = headerByKey.get(l.headerKey)
      const n = specNodeByKey.get(l.nodeKey)
      const startOff = !!h && h.status !== "registered" && skipHeaders.has(l.headerKey)
      return !l.registered && !startOff && !(!n || n.empty || spec.skipNodes.has(l.nodeKey))
    }).map((l) => specLinkKey(l))
    return { headerKeys, detailKeys, linkKeys, specNodeKeys, specLinkKeys }
  }, [fHeaders, fDetails, fLinks, fSpecNodes, fSpecLinks, toRegister.noLink, headerByKey, specNodeByKey, skipHeaders, skipDetails, spec.toRegister, spec.skipNodes])
  const allHead = (keys: string[], skip: Set<string>, onSet: (keys: string[], on: boolean) => void) => (
    <th className={cn(h2, plainHead)}>
      <div>登録する</div>
      <input type="checkbox" aria-label="絞り込んだ行をすべて登録する" disabled={keys.length === 0}
        checked={keys.length > 0 && keys.every((k) => !skip.has(k))}
        onChange={(e) => onSet(keys, e.target.checked)} />
    </th>
  )

  // 登録する内容の列は色を付け、確認用の列（登録しない）と分ける。見出しは透けない色にする
  const reg = "bg-sky-50/70 dark:bg-sky-950/20"
  const regHead = "bg-sky-100 dark:bg-sky-900"
  const plainHead = "bg-muted"
  const h1 = "border-b border-border px-2 py-1 text-left text-xs font-semibold"
  const h2 = "whitespace-nowrap px-2 py-1.5 text-left text-xs font-medium text-muted-foreground"
  // 長い文の列は幅をとって折り返し、短い値の列は折り返さない（1文字ずつ折り返して読みにくくならないように）
  const LONG_PROPS = new Set(["工事名", "部品名"])
  const propCell = (p: string) => (LONG_PROPS.has(p) ? "min-w-56" : "whitespace-nowrap")

  return (
    <div className="space-y-3">
      {check.problems.length > 0 && (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
          <div className="mb-1 flex items-center gap-1.5 font-medium"><AlertTriangle className="h-4 w-4" />このままでは登録できません</div>
          {check.problems.map((p) => <div key={p}>・{p}</div>)}
        </div>
      )}
      {check.missingProps.length > 0 && (
        <div className="rounded-md border border-border p-3 text-sm">
          登録するときに、次のプロパティ定義も登録します：
          {check.missingProps.map((m) => `${m.labelName}の「${m.name}」（${m.dataType}）`).join("、")}
        </div>
      )}
      {/* SO仕様の読み取りの状態（読み取れないとき・読み取り中・失敗したとき） */}
      {targets.spec && check.spec.problems.length > 0 && (
        <div className="rounded-md border border-amber-400/60 bg-amber-50 p-3 text-sm dark:bg-amber-950/30">
          <div className="mb-1 font-medium">{SPEC_LABEL_NAME}は読み取りません（{draft.header.labelName}・{draft.detail.labelName}は、このまま登録できます）</div>
          {check.spec.problems.map((p) => <div key={p}>・{p}</div>)}
        </div>
      )}
      {spec.reading && (
        <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          {SPEC_LABEL_NAME}を読み取っています（品目名 {spec.reading.done.toLocaleString()} / {spec.reading.total.toLocaleString()} 件）
        </div>
      )}
      {spec.error && (
        <div className="flex flex-wrap items-center gap-3 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
          <span>{spec.error}（{draft.header.labelName}・{draft.detail.labelName}は、このまま登録できます）</span>
          <Button variant="outline" className="h-8 gap-1.5" onClick={spec.onRetry}><RotateCw className="h-3.5 w-3.5" />読み直す</Button>
        </div>
      )}

      <div className="flex gap-1 border-b border-border">
        {([
          ["headers", `${draft.header.labelName}ノード`, true],
          ["details", `${draft.detail.labelName}ノード`, targets.parts],
          ["links", `リレーションシップ（${draft.relTypeName}）`, targets.parts],
          ["specNodes", `${SPEC_LABEL_NAME}ノード`, targets.spec],
          ["specLinks", `リレーションシップ（${SPEC_REL_TYPE_NAME}）`, targets.spec],
          ["skipped", "登録しない行", true],
          ["other", "対象外・そのほか", true],
        ] as const).filter(([, , shown]) => shown).map(([id, label]) => (
          <button key={id} onClick={() => setTab(id)}
            className={cn("-mb-px border-b-2 px-3 py-1.5 text-sm", tab === id ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground")}>
            {label}
          </button>
        ))}
      </div>

      {tab !== "other" && (
        <div className="flex flex-wrap items-center gap-3">
          <Input className="h-8 w-80"
            placeholder={tab === "links" || tab === "specLinks" ? "絞り込む（始点・終点のノード名）" : tab === "skipped" ? "絞り込む（場所・行の中身）"
              : tab === "specNodes" ? "絞り込む（ノード名・読み取った言葉・品目名）" : "絞り込む（ノード名・プロパティの値）"}
            value={query} onChange={(e) => setQuery(e.target.value)} />
          <span className="text-xs tabular-nums text-muted-foreground">
            {total === 0 ? "該当なし" : `${(page * PAGE + 1).toLocaleString()}〜${Math.min(total, (page + 1) * PAGE).toLocaleString()} 件目 ／ ${total.toLocaleString()} 件`}
          </span>
          <Button variant="outline" className={cn("h-8", OFF)} disabled={page === 0} onClick={() => setPage(page - 1)}>前へ</Button>
          <Button variant="outline" className={cn("h-8", OFF)} disabled={(page + 1) * PAGE >= total} onClick={() => setPage(page + 1)}>次へ</Button>
        </div>
      )}

      <div className="max-h-[60vh] overflow-auto rounded-md border border-border">
        {tab === "headers" && (
          <table className="w-full border-separate border-spacing-0">
            <thead className="sticky top-0 z-10">
              <tr>
                <th className={cn(h1, plainHead)} />
                <th colSpan={3 + headerProps.length} className={cn(h1, regHead)}>登録する内容</th>
                <th colSpan={2} className={cn(h1, plainHead, "border-l text-muted-foreground")}>確認用（登録しません）</th>
              </tr>
              <tr>
                {allHead(bulk.headerKeys, skipHeaders, onToggleHeader)}
                <th className={cn(h2, regHead)}>ラベル</th><th className={cn(h2, regHead)}>ノード名</th>
                {headerProps.map((p) => <th key={p} className={cn(h2, regHead)}>プロパティ「{p}」</th>)}
                <th className={cn(h2, regHead)}>出典</th>
                <th className={cn(h2, plainHead, "border-l")}>状態</th><th className={cn(h2, plainHead)}>ファイル上の場所</th>
              </tr>
            </thead>
            <tbody>
              <Limited items={pageOf(fHeaders)} render={(h, i) => {
                const on = h.status !== "registered" && !skipHeaders.has(h.recordKey)
                return (
                  <tr key={i} className={cn(!on && "opacity-50")}>
                    <td className={cn(td, "text-center")}>
                      <input type="checkbox" disabled={h.status === "registered"} checked={on} onChange={(e) => onToggleHeader([h.recordKey], e.target.checked)} />
                    </td>
                    <td className={cn(td, reg, "whitespace-nowrap")}>{draft.header.labelName}</td>
                    <td className={cn(td, reg, "whitespace-nowrap font-medium")}>{h.name}</td>
                    {headerProps.map((p) => (
                      <td key={p} className={cn(td, reg, propCell(p), h.status !== "new" && "text-muted-foreground line-through")}>{h.properties[p] ?? ""}</td>
                    ))}
                    <td className={cn(td, reg, "whitespace-nowrap", h.status === "registered" && "text-muted-foreground line-through")}>{h.status === "registered" || h.recordSources ? h.file : ""}</td>
                    <td className={cn(td, "min-w-48 border-l")}>
                      {h.status === "new" ? (h.name !== h.baseName ? "新規（同じ名前があるため、名前に値を添える）" : "新規")
                        : h.status === "reuse" ? (h.recordSources ? "今あるノードに登録（出典だけ登録する。プロパティは登録しない）" : "今あるノードに登録（プロパティは登録しない）")
                        : "前の取り込みで登録済み（今回は登録しない）"}
                    </td>
                    <td className={cn(td, "whitespace-nowrap text-muted-foreground")}>{at(h)}</td>
                  </tr>
                )
              }} />
            </tbody>
          </table>
        )}
        {tab === "details" && (
          <table className="w-full border-separate border-spacing-0">
            <thead className="sticky top-0 z-10">
              <tr>
                <th className={cn(h1, plainHead)} />
                <th colSpan={3 + detailProps.length} className={cn(h1, regHead)}>登録する内容</th>
                <th colSpan={2} className={cn(h1, plainHead, "border-l text-muted-foreground")}>確認用（登録しません）</th>
              </tr>
              <tr>
                {allHead(bulk.detailKeys, skipDetails, onToggleDetail)}
                <th className={cn(h2, regHead)}>ラベル</th><th className={cn(h2, regHead)}>ノード名</th>
                {detailProps.map((p) => <th key={p} className={cn(h2, regHead)}>プロパティ「{p}」</th>)}
                <th className={cn(h2, regHead)}>出典</th>
                <th className={cn(h2, plainHead, "border-l")}>状態</th><th className={cn(h2, plainHead)}>ファイル上の場所（最初に出てくる行）</th>
              </tr>
            </thead>
            <tbody>
              <Limited items={pageOf(fDetails)} render={(d, i) => {
                const noLink = toRegister.noLink.has(d.name)
                const on = !skipDetails.has(d.name) && !noLink
                return (
                  <tr key={i} className={cn(!on && "opacity-50")}>
                    <td className={cn(td, "text-center")}>
                      <input type="checkbox" disabled={noLink} checked={on} onChange={(e) => onToggleDetail([d.name], e.target.checked)} />
                    </td>
                    <td className={cn(td, reg, "min-w-40")}>
                      <LabelChips names={d.labelNames} />
                      {d.addedLabels.length > 0 && <div className="mt-0.5 text-xs text-muted-foreground">足すラベル：{d.addedLabels.join("、")}</div>}
                    </td>
                    <td className={cn(td, reg, "whitespace-nowrap")}>
                      <div className="font-medium">{d.name}</div>
                      {d.writtenAs.some((w) => w !== d.name) && (
                        <div className="text-xs text-muted-foreground">ファイル上の品目番号：{d.writtenAs.join(" ／ ")}</div>
                      )}
                    </td>
                    {detailProps.map((p) => (
                      <td key={p} className={cn(td, reg, propCell(p), d.status === "unchanged" && "text-muted-foreground")}>
                        {p === expansionProp ? (d.properties[p] === TRUE_VALUE ? "はい" : "いいえ") : d.properties[p] ?? ""}
                      </td>
                    ))}
                    <td className={cn(td, reg, "whitespace-nowrap")}>{d.recordSources && (detailSources.get(d.name) ?? []).map((x) => <div key={x}>{x}</div>)}</td>
                    <td className={cn(td, "min-w-48 border-l")}>
                      {noLink ? "登録しない（登録するリレーションシップがないため）" : d.status === "new" ? "新規"
                        : d.status === "updated" ? `今あるノードに登録（${[d.changedProps && "プロパティの値", d.addedLabels.length > 0 && "ラベル", d.recordSources && "出典"].filter(Boolean).join("と")}を登録する）`
                        : d.recordSources ? "今あるノードに登録（同じ値が登録済みのため、出典だけ登録する）" : "今あるノードに登録（同じ値が登録済みのため、プロパティは登録しない）"}
                    </td>
                    <td className={cn(td, "whitespace-nowrap text-muted-foreground")}>{d.firstAt}</td>
                  </tr>
                )
              }} />
            </tbody>
          </table>
        )}
        {tab === "links" && (
          <table className="w-full border-separate border-spacing-0">
            <thead className="sticky top-0 z-10">
              <tr>
                <th className={cn(h1, plainHead)} />
                <th colSpan={4} className={cn(h1, regHead)}>登録する内容</th>
                <th colSpan={2} className={cn(h1, plainHead, "border-l text-muted-foreground")}>確認用（登録しません）</th>
              </tr>
              <tr>
                {allHead(bulk.linkKeys, skipLinks, onToggleLink)}
                <th className={cn(h2, regHead)}>始点ノード</th><th className={cn(h2, regHead)}>リレーションシップタイプ</th><th className={cn(h2, regHead)}>終点ノード</th>
                <th className={cn(h2, regHead)}>出典</th>
                <th className={cn(h2, plainHead, "border-l")}>状態</th><th className={cn(h2, plainHead)}>ファイル上の場所</th>
              </tr>
            </thead>
            <tbody>
              <Limited items={pageOf(fLinks)} render={(l, i) => {
                const h = headerByKey.get(l.headerKey)
                const startOff = !h || h.status === "registered" ? false : skipHeaders.has(l.headerKey)
                const endOff = skipDetails.has(l.detailName)
                const key = `${l.headerKey}\u0001${l.detailName}`
                const on = !startOff && !endOff && !skipLinks.has(key)
                return (
                  <tr key={i} className={cn(!on && "opacity-50")}>
                    <td className={cn(td, "text-center")}>
                      <input type="checkbox" disabled={startOff || endOff} checked={on} onChange={(e) => onToggleLink([key], e.target.checked)} />
                    </td>
                    <td className={cn(td, reg, "whitespace-nowrap")}>
                      <span className="text-muted-foreground">{draft.header.labelName}：</span>
                      <span className="font-medium">{h?.name ?? ""}</span>
                    </td>
                    <td className={cn(td, reg, "whitespace-nowrap")}>{draft.relTypeName}</td>
                    <td className={cn(td, reg, "whitespace-nowrap")}>
                      <span className="text-muted-foreground">{draft.detail.labelName}：</span>
                      <span className="font-medium">{l.detailName}</span>
                    </td>
                    <td className={cn(td, reg, "whitespace-nowrap")}>{l.sourceDocName}</td>
                    <td className={cn(td, "min-w-48 border-l")}>
                      {startOff ? `登録しない（始点の${draft.header.labelName}ノードを登録しないため）`
                        : endOff ? `登録しない（終点の${draft.detail.labelName}ノードを登録しないため）`
                        : "新規"}
                    </td>
                    <td className={cn(td, "whitespace-nowrap text-muted-foreground")}>{l.at}</td>
                  </tr>
                )
              }} />
            </tbody>
          </table>
        )}
        {tab === "specNodes" && (
          <table className="w-full border-separate border-spacing-0">
            <thead className="sticky top-0 z-10">
              <tr>
                <th className={cn(h1, plainHead)} />
                <th className={cn(h1, regHead)}>登録する内容</th>
                <th colSpan={3} className={cn(h1, plainHead, "border-l text-muted-foreground")}>確認用（登録しません）</th>
              </tr>
              <tr>
                {allHead(bulk.specNodeKeys, spec.skipNodes, spec.onToggleNode)}
                <th className={cn(h2, regHead)}>ノード名</th>
                <th className={cn(h2, plainHead, "border-l")}>状態</th>
                <th className={cn(h2, plainHead)}>読み取った言葉</th><th className={cn(h2, plainHead)}>つながる{draft.header.labelName}</th>
              </tr>
            </thead>
            <tbody>
              {fSpecNodes.length === 0 && (
                <tr><td colSpan={5} className="px-2 py-3 text-xs text-muted-foreground">
                  {spec.reading ? `${SPEC_LABEL_NAME}を読み取っています` : check.spec.problems.length > 0 ? `${SPEC_LABEL_NAME}は読み取りません` : "該当なし"}
                </td></tr>
              )}
              <Limited items={pageOf(fSpecNodes)} render={(n) => {
                const noLink = !!spec.toRegister?.noLink.has(n.key)
                const on = !n.empty && !noLink && !spec.skipNodes.has(n.key)
                return (
                  <tr key={n.key} className={cn(!on && "opacity-50")}>
                    <td className={cn(td, "text-center")}>
                      <input type="checkbox" disabled={n.empty || noLink} checked={on} onChange={(e) => spec.onToggleNode([n.key], e.target.checked)} />
                    </td>
                    <td className={cn(td, reg)}><SpecNameInput row={n} onRename={spec.onRename} /></td>
                    <td className={cn(td, "min-w-48 border-l")}>
                      {n.empty ? "登録しない（ノード名が空のため）"
                        : noLink ? "登録しない（登録するリレーションシップがないため）"
                        : n.status === "existing" ? (n.aliases.length > 0 ? `今あるノード「${n.name}」につなぐ（元の言葉を別名に入れる）` : `今あるノード「${n.name}」につなぐ`)
                        : n.aliases.length > 0 ? "新規（元の言葉を別名に入れる）" : "新規"}
                    </td>
                    <td className={cn(td, "whitespace-nowrap")}>{n.words.join(" ／ ")}</td>
                    <td className={cn(td, "tabular-nums")}>{n.soCount}</td>
                  </tr>
                )
              }} />
            </tbody>
          </table>
        )}
        {tab === "specLinks" && (
          <table className="w-full border-separate border-spacing-0">
            <thead className="sticky top-0 z-10">
              <tr>
                <th className={cn(h1, plainHead)} />
                <th colSpan={4} className={cn(h1, regHead)}>登録する内容</th>
                <th colSpan={3} className={cn(h1, plainHead, "border-l text-muted-foreground")}>確認用（登録しません）</th>
              </tr>
              <tr>
                {allHead(bulk.specLinkKeys, spec.skipLinks, spec.onToggleLink)}
                <th className={cn(h2, regHead)}>始点ノード</th><th className={cn(h2, regHead)}>リレーションシップタイプ</th><th className={cn(h2, regHead)}>終点ノード</th>
                <th className={cn(h2, regHead)}>出典</th>
                <th className={cn(h2, plainHead, "border-l")}>状態</th><th className={cn(h2, plainHead)}>読み取り方</th><th className={cn(h2, plainHead)}>ファイル上の場所</th>
              </tr>
            </thead>
            <tbody>
              {fSpecLinks.length === 0 && (
                <tr><td colSpan={8} className="px-2 py-3 text-xs text-muted-foreground">
                  {spec.reading ? `${SPEC_LABEL_NAME}を読み取っています` : check.spec.problems.length > 0 ? `${SPEC_LABEL_NAME}は読み取りません` : "該当なし"}
                </td></tr>
              )}
              <Limited items={pageOf(fSpecLinks)} render={(l) => {
                const h = headerByKey.get(l.headerKey)
                const n = specNodeByKey.get(l.nodeKey)
                const key = specLinkKey(l)
                const startOff = !!h && h.status !== "registered" && skipHeaders.has(l.headerKey)
                const endOff = !n || n.empty || spec.skipNodes.has(l.nodeKey)
                const on = !l.registered && !startOff && !endOff && !spec.skipLinks.has(key)
                return (
                  <tr key={key} className={cn(!on && "opacity-50")}>
                    <td className={cn(td, "text-center")}>
                      <input type="checkbox" disabled={l.registered || startOff || endOff} checked={on} onChange={(e) => spec.onToggleLink([key], e.target.checked)} />
                    </td>
                    <td className={cn(td, reg, "whitespace-nowrap")}>
                      <span className="text-muted-foreground">{draft.header.labelName}：</span>
                      <span className="font-medium">{h?.name ?? ""}</span>
                    </td>
                    <td className={cn(td, reg, "whitespace-nowrap")}>{SPEC_REL_TYPE_NAME}</td>
                    <td className={cn(td, reg, "whitespace-nowrap")}>
                      <span className="text-muted-foreground">{SPEC_LABEL_NAME}：</span>
                      <span className="font-medium">{n?.name || "（名前が空）"}</span>
                    </td>
                    <td className={cn(td, reg, "whitespace-nowrap", l.registered && "text-muted-foreground line-through")}>{l.sourceDocName}</td>
                    <td className={cn(td, "min-w-48 border-l")}>
                      {l.registered ? "前の取り込みで登録済み（今回は登録しない）"
                        : startOff ? `登録しない（始点の${draft.header.labelName}ノードを登録しないため）`
                        : endOff ? `登録しない（終点の${SPEC_LABEL_NAME}ノードを登録しないため）`
                        : "新規"}
                    </td>
                    <td className={cn(td, "whitespace-nowrap")}>{SPEC_METHOD_LABEL[l.method]}</td>
                    <td className={cn(td, "whitespace-nowrap text-muted-foreground")}>{l.at}</td>
                  </tr>
                )
              }} />
            </tbody>
          </table>
        )}
        {tab === "skipped" && (
          <div>
            <div className="flex flex-wrap gap-1.5 border-b border-border p-2">
              {reasons.map(([r, list]) => (
                <button key={r} onClick={() => setReason(r)}
                  className={cn("rounded-full border px-2.5 py-0.5 text-xs", (reason || reasons[0]?.[0]) === r ? "border-primary bg-primary/10" : "border-border")}>
                  {r}（{list.length}）
                </button>
              ))}
            </div>
            <table className="w-full border-separate border-spacing-0">
              <thead className="sticky top-0 z-10"><tr><th className={cn(h2, plainHead)}>場所</th><th className={cn(h2, plainHead)}>行の中身</th></tr></thead>
              <tbody>
                <Limited items={pageOf(fSkipped)} render={(s, i) => (
                  <tr key={i}>
                    <td className={cn(td, "whitespace-nowrap")}>{s.at}</td>
                    <td className={cn(td, "text-muted-foreground")}>{s.summary}</td>
                  </tr>
                )} />
              </tbody>
            </table>
          </div>
        )}
        {tab === "other" && (
          <div className="space-y-4 p-3 text-sm">
            <div>
              <div className="mb-1 font-medium">同じ中身のため1つにまとめた SO（管理表番号・工事名・発行日が同じ）</div>
              {merged.length === 0 ? <div className="text-muted-foreground">ありません</div> : merged.map((m, i) => (
                <div key={i}>{m.name}　{m.markerValue}　{m.suffixValue}<span className="text-muted-foreground">　{m.sheets.map((x) => x.sheet).join(" ／ ")}</span></div>
              ))}
            </div>
            <div>
              <div className="mb-1 font-medium">取り込む機種に当たらない行（管理表番号の先頭2文字ごと）</div>
              {plan.outOfTarget.length === 0 ? <div className="text-muted-foreground">ありません</div> : (
                <table className="w-auto">
                  <thead><tr><th className={cn(h2, plainHead)}>先頭の文字</th><th className={cn(h2, plainHead)}>行数</th><th className={cn(h2, plainHead)}>例</th></tr></thead>
                  <tbody>
                    {plan.outOfTarget.map((o) => (
                      <tr key={o.value}><td className={td}>{o.value}</td><td className={cn(td, "tabular-nums")}>{o.rows}</td><td className={cn(td, "text-muted-foreground")}>{o.example}</td></tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            <div>
              <div className="mb-1 font-medium">記号に合わなかった品番（部品名の「ラベル付与の識別テキスト」の直後の英字が、記号の一覧にないもの）</div>
              {unmatched.length === 0 ? <div className="text-muted-foreground">ありません</div> : (
                <table className="w-auto">
                  <thead><tr><th className={cn(h2, plainHead)}>ノード名</th><th className={cn(h2, plainHead)}>読んだ英字</th><th className={cn(h2, plainHead)}>部品名</th></tr></thead>
                  <tbody>
                    {unmatched.slice(0, LIST_LIMIT).map((d) => (
                      <tr key={d.name}>
                        <td className={cn(td, "whitespace-nowrap")}>{d.name}</td>
                        <td className={cn(td, "whitespace-nowrap")}>{d.unmatched.map((c) => c || "（英字なし）").join("、")}</td>
                        <td className={cn(td, "text-muted-foreground")}>{d.properties["部品名"] ?? ""}</td>
                      </tr>
                    ))}
                    {unmatched.length > LIST_LIMIT && (
                      <tr><td colSpan={3} className="px-2 py-2 text-xs text-muted-foreground">ほか {unmatched.length - LIST_LIMIT} 件（先頭の {LIST_LIMIT} 件だけを表示しています）</td></tr>
                    )}
                  </tbody>
                </table>
              )}
            </div>
            <div>
              <div className="mb-1 font-medium">{SPEC_LABEL_NAME}の読み取りで、LLM が返したが品目名に書かれていないため使わなかった言葉</div>
              {(spec.view?.rejected.length ?? 0) === 0 ? <div className="text-muted-foreground">ありません</div> : (
                <table className="w-auto">
                  <thead><tr><th className={cn(h2, plainHead)}>使わなかった言葉</th><th className={cn(h2, plainHead)}>品目名</th></tr></thead>
                  <tbody>
                    {spec.view!.rejected.slice(0, LIST_LIMIT).map((r) => (
                      <tr key={r.text}><td className={cn(td, "whitespace-nowrap")}>{r.words.join("、")}</td><td className={cn(td, "text-muted-foreground")}>{r.text}</td></tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            <div>
              <div className="mb-1 font-medium">全角を半角に直した・空白を除いた品目番号</div>
              {plan.correctedNames.length === 0 ? <div className="text-muted-foreground">ありません</div>
                : plan.correctedNames.map((m) => (
                  <div key={m.name}>{m.name}<span className="text-muted-foreground">（ファイル上の品目番号：{m.writtenAs.join(" ／ ")}）</span></div>
                ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
