"use client"

// LLMによる解析の候補を、登録する前に直すダイアログ。6種類の候補（ラベル・リレーションシップタイプ・
// プロパティ定義・成立条件の項目・ノード・リレーションシップ）を1つの部品で扱う。
//
// 直した内容は解析結果の候補そのものに保存する（PATCH /api/extractions/[id] の edit）。
// 直した欄の AI の元の案はサーバ側で original に残り、ここで見比べたり「AIの案に戻す」で戻したりできる。
// 入力の作りは、登録後に直す画面（ノード管理・リレーションシップ管理など）に揃えている。
// 既存ノード・既存リレーションシップへのプロパティ設定の提案は、設定先を変えられないので、プロパティだけを直す。

import { useMemo, useState } from "react"
import { Loader2, Plus, RotateCcw, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Label as FieldLabel } from "@/components/ui/label"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { LabelChip } from "@/components/label-chip"
import { NodePicker } from "@/components/relationship-add-dialog"
import { PropertyValueList } from "@/components/property-section"
import { ConditionValueList, hasIncompleteConditions } from "@/components/condition-fields"
import { formatCondition } from "@/lib/relation-conditions"
import type { GraphNode, Label, PropertyDef, RelationshipConditions, RelationshipType } from "@/lib/graph-types"
import {
  PROPERTY_DATA_TYPES, isPropertyProposal, relTypeNameIssue,
  type CandidateKind, type ConditionSlotCandidate, type LabelCandidate, type LabelRef, type NodeCandidate,
  type NodeRef, type PropertyCandidate, type RelTypeCandidate, type RelationshipCandidate,
} from "@/lib/llm-analysis-types"

export type EditableCandidate =
  | LabelCandidate | RelTypeCandidate | PropertyCandidate | ConditionSlotCandidate | NodeCandidate | RelationshipCandidate

export type CandidateEditContext = {
  // ラベル管理と同じ並びの、予約ラベルを除いたラベル
  labels: Label[]
  labelName: (id: string) => string
  relTypes: RelationshipType[]
  propertyDefs: PropertyDef[]
  nodes: GraphNode[]
  // 同じ解析の候補（参照先として選べるように）
  labelCands: LabelCandidate[]
  nodeCands: NodeCandidate[]
}

const KIND_NAME: Record<CandidateKind, string> = {
  labels: "ラベル候補",
  relTypes: "リレーションシップタイプ候補",
  properties: "プロパティ定義候補",
  conditionSlots: "成立条件の項目候補",
  nodes: "ノード候補",
  relationships: "リレーションシップ候補",
}

const FIELD_NAME: Record<string, string> = {
  name: "名前", nameEn: "英名", description: "説明", source: "始点(A)", target: "終点(B)",
  dataType: "データ型", required: "必須・任意", variable: "対象データ", unit: "単位",
  labelIds: "ラベル", suggestedLabelIds: "実績から足すラベル", properties: "プロパティ",
  start: "始点ノード(A)", end: "終点ノード(B)", relTypeId: "リレーションシップタイプ",
  conditionSets: "成立条件", evidence: "根拠",
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
const sortedIds = (ids: string[]) => [...ids].sort()

// 始点・終点のノードを NodePicker で選ぶための、既存ノードと候補をまとめた一覧（id に種類を付けて区別する）
const refKey = (r: NodeRef) => `${r.kind}:${r.id}`
const parseNodeKey = (key: string): NodeRef | null => {
  const i = key.indexOf(":")
  if (i < 0) return null
  const kind = key.slice(0, i)
  const id = key.slice(i + 1)
  return kind === "node" || kind === "candidate" ? { kind, id } : null
}

export function CandidateEditDialog({
  kind,
  candidate,
  initialLabelIds,
  ctx,
  onClose,
  onSave,
  onRevert,
}: {
  kind: CandidateKind
  candidate: EditableCandidate
  // ノード候補で、今の画面で付ける予定のラベル（実績から足すラベルを含む）
  initialLabelIds?: string[]
  ctx: CandidateEditContext
  onClose: () => void
  // 直した欄だけを渡す。失敗したらエラーの文言を返す
  onSave: (fields: Record<string, unknown>) => Promise<string | null>
  onRevert: () => Promise<string | null>
}) {
  const c = candidate as Record<string, unknown> & EditableCandidate
  const str = (k: string) => (typeof c[k] === "string" ? (c[k] as string) : "")

  // ─── 下書き ───
  const [name, setName] = useState(kind === "conditionSlots" ? str("variable") : str("name"))
  const [nameEn, setNameEn] = useState(str("nameEn"))
  const [description, setDescription] = useState(str("description"))
  const [unit, setUnit] = useState(str("unit"))
  const [dataType, setDataType] = useState(str("dataType"))
  const [required, setRequired] = useState(str("required"))
  const [source, setSource] = useState<LabelRef | null>((c as RelTypeCandidate).source ?? null)
  const [target, setTarget] = useState<LabelRef | null>((c as RelTypeCandidate).target ?? null)
  const [labelIds, setLabelIds] = useState<string[]>(initialLabelIds ?? (c as NodeCandidate).labelIds ?? [])
  const [values, setValues] = useState<Record<string, string>>(
    ((c as NodeCandidate | RelationshipCandidate).properties ?? {}) as Record<string, string>,
  )
  const [start, setStart] = useState<NodeRef | null>((c as RelationshipCandidate).start ?? null)
  const [end, setEnd] = useState<NodeRef | null>((c as RelationshipCandidate).end ?? null)
  const [relTypeId, setRelTypeId] = useState(str("relTypeId"))
  const [conditionSets, setConditionSets] = useState<RelationshipConditions[]>(
    (c as RelationshipCandidate).conditionSets ?? [],
  )
  const [evidence, setEvidence] = useState(str("evidence"))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const labelById = useMemo(() => new Map(ctx.labels.map((l) => [l.id, l])), [ctx.labels])
  // 既存ノード・既存リレーションシップへのプロパティ設定の提案（直せるのはプロパティだけ）
  const proposal = isPropertyProposal(c as NodeCandidate & RelationshipCandidate)
  const currentProps = ((c as NodeCandidate | RelationshipCandidate).currentProperties ?? {}) as Record<string, string>
  const typeById = useMemo(() => new Map(ctx.relTypes.map((t) => [t.id, t])), [ctx.relTypes])
  const nodeById = useMemo(() => new Map(ctx.nodes.map((n) => [n.id, n])), [ctx.nodes])
  const nodeCandById = useMemo(() => new Map(ctx.nodeCands.map((n) => [n.id, n])), [ctx.nodeCands])
  const labelCandById = useMemo(() => new Map(ctx.labelCands.map((l) => [l.id, l])), [ctx.labelCands])
  const pendingLabelCands = ctx.labelCands.filter((l) => l.status === "pending")

  // ─── 表示用の名前 ───
  const labelRefName = (r: LabelRef | null | undefined) => {
    if (!r) return "（未選択）"
    if (r.kind === "label") return ctx.labelName(r.id)
    const lc = labelCandById.get(r.id)
    if (!lc) return "（候補が見つかりません）"
    return lc.resultLabelId ? ctx.labelName(lc.resultLabelId) : `${lc.name}（候補）`
  }
  const nodeRefName = (r: NodeRef | null | undefined) => {
    if (!r) return "（未選択）"
    if (r.kind === "node") return nodeById.get(r.id)?.name ?? "（削除済み）"
    const nc = nodeCandById.get(r.id)
    if (!nc) return "（候補が見つかりません）"
    return nc.resultNodeId ? (nodeById.get(nc.resultNodeId)?.name ?? nc.name) : `${nc.name}（候補）`
  }
  // 元の案の表示（欄ごとに、人が読める形にする）
  const describe = (field: string, v: unknown): string => {
    if (v === null || v === undefined || v === "") return "（なし）"
    switch (field) {
      case "labelIds":
      case "suggestedLabelIds": {
        const ids = v as string[]
        return ids.length ? ids.map(ctx.labelName).join("、") : "（なし）"
      }
      case "source":
      case "target":
        return labelRefName(v as LabelRef)
      case "start":
      case "end":
        return nodeRefName(v as NodeRef)
      case "relTypeId":
        return typeById.get(v as string)?.name ?? "（削除済み）"
      case "properties": {
        const entries = Object.entries(v as Record<string, string>)
        return entries.length ? entries.map(([k, x]) => `${k}：${x}`).join("、") : "（なし）"
      }
      case "conditionSets": {
        const sets = v as RelationshipConditions[]
        if (sets.length === 0) return "（なし）"
        const slots = typeById.get(((c.original?.relTypeId as string) ?? str("relTypeId")))?.conditions ?? []
        return sets
          .map((set) => Object.entries(set).map(([id, x]) => formatCondition(slots.find((s) => s.id === id), x)).join(" かつ "))
          .join(" ／ または ／ ")
      }
    }
    return String(v)
  }

  // ─── 種類ごとの入力欄 ───
  // ノード・リレーションシップに入れられるプロパティ（ノードは付けるラベル、リレーションシップはタイプで決まる）
  const applicableProps = useMemo(() => {
    const picked = new Map<string, PropertyDef>()
    for (const p of ctx.propertyDefs) {
      const belongs =
        p.targetType === "project" ||
        (kind === "nodes" && p.targetType === "label" && labelIds.includes(p.targetId)) ||
        (kind === "relationships" && p.targetType === "relationshipType" && p.targetId === relTypeId)
      if (belongs && !picked.has(p.name)) picked.set(p.name, p)
    }
    return [...picked.values()].sort((a, b) => a.name.localeCompare(b.name, "ja"))
  }, [ctx.propertyDefs, kind, labelIds, relTypeId])

  const relType = typeById.get(relTypeId) ?? null
  const slots = relType?.conditions ?? []

  // 始点・終点に選べるもの：既存ノード（統合済みを除く）と、同じ解析の未登録のノード候補
  const pickerNodes = useMemo<GraphNode[]>(() => {
    const live = ctx.nodes.filter((n) => n.status !== "merged").map((n) => ({ ...n, id: `node:${n.id}` }))
    const cands = ctx.nodeCands
      .filter((n) => n.status === "pending")
      .map((n) => ({ id: `candidate:${n.id}`, name: `${n.name}（候補）`, labelIds: n.labelIds }) as unknown as GraphNode)
    return [...cands, ...live]
  }, [ctx.nodes, ctx.nodeCands])
  const pickerValue = (r: NodeRef | null) => {
    if (!r) return ""
    // 実行済みの候補は、登録したノードとして選ばれた状態にする
    if (r.kind === "candidate") {
      const nc = nodeCandById.get(r.id)
      if (nc?.resultNodeId) return `node:${nc.resultNodeId}`
    }
    return refKey(r)
  }

  const LabelRefSelect = ({ value, onChange }: { value: LabelRef | null; onChange: (r: LabelRef | null) => void }) => {
    const v = value
      ? value.kind === "candidate" && labelCandById.get(value.id)?.resultLabelId
        ? `label:${labelCandById.get(value.id)!.resultLabelId}`
        : `${value.kind}:${value.id}`
      : ""
    return (
      <select className="h-8 w-full rounded-md border border-border bg-background px-2 text-sm" value={v}
        onChange={(e) => {
          const [k, id] = e.target.value.split(":")
          onChange(!e.target.value ? null : k === "label" ? { kind: "label", id } : { kind: "candidate", id })
        }}>
        <option value="">（選んでください）</option>
        <optgroup label="既存ラベル">
          {ctx.labels.map((l) => <option key={l.id} value={`label:${l.id}`}>{l.name}</option>)}
        </optgroup>
        {pendingLabelCands.length > 0 && (
          <optgroup label="ラベル候補（未登録）">
            {pendingLabelCands.map((l) => <option key={l.id} value={`candidate:${l.id}`}>{l.name}（候補）</option>)}
          </optgroup>
        )}
      </select>
    )
  }

  // ─── 保存（直した欄だけを送る） ───
  const buildFields = (): Record<string, unknown> => {
    const f: Record<string, unknown> = {}
    const put = (field: string, v: unknown, before: unknown = c[field]) => {
      if (!sameJson(v, before)) f[field] = v
    }
    const keepApplicable = (vals: Record<string, string>) => {
      const allowed = new Set(applicableProps.map((p) => p.name))
      return Object.fromEntries(Object.entries(vals).filter(([k, v]) => allowed.has(k) && v.trim() !== ""))
    }
    if (proposal) {
      put("properties", keepApplicable(values), (c as NodeCandidate | RelationshipCandidate).properties ?? {})
      return f
    }
    if (kind === "conditionSlots") put("variable", name.trim())
    else if (kind !== "relationships") put("name", name.trim())
    if (kind === "labels" || kind === "relTypes") put("nameEn", nameEn.trim())
    if (kind !== "nodes" && kind !== "relationships") put("description", description.trim())
    if (kind === "conditionSlots") put("unit", unit.trim())
    if (kind === "properties") { put("dataType", dataType); put("required", required) }
    if (kind === "relTypes") { put("source", source); put("target", target) }
    if (kind === "nodes") {
      // 付けるラベルを変えたときだけ送る。実績から足すラベルは、ここで決めたラベルに含めたので空にする
      if (!sameJson(sortedIds(labelIds), sortedIds(initialLabelIds ?? (c as NodeCandidate).labelIds))) {
        f.labelIds = labelIds
        if (((c as NodeCandidate).suggestedLabelIds ?? []).length > 0) f.suggestedLabelIds = []
      }
      put("properties", keepApplicable(values), (c as NodeCandidate).properties ?? {})
    }
    if (kind === "relationships") {
      put("relTypeId", relTypeId)
      put("start", start)
      put("end", end)
      put("properties", keepApplicable(values), (c as RelationshipCandidate).properties ?? {})
      put("conditionSets", conditionSets.filter((s) => Object.keys(s).length > 0), (c as RelationshipCandidate).conditionSets ?? [])
      put("evidence", evidence.trim())
    }
    return f
  }

  const nameMissing = kind !== "relationships" && !name.trim()
  const incomplete =
    (kind === "relationships" && (!relTypeId || !start || !end || conditionSets.some((s) => hasIncompleteConditions(slots, s))))
  const fields = buildFields()
  const changed = Object.keys(fields).length > 0

  const handleSave = async () => {
    setSaving(true); setError(null)
    try {
      const err = await onSave(fields)
      if (err) setError(err)
      else onClose()
    } finally {
      setSaving(false)
    }
  }
  const handleRevert = async () => {
    setSaving(true); setError(null)
    try {
      const err = await onRevert()
      if (err) setError(err)
      else onClose()
    } finally {
      setSaving(false)
    }
  }

  const original = c.original ?? {}
  const originalEntries = Object.entries(original)

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader><DialogTitle>{proposal ? "プロパティ設定の提案を修正" : `${KIND_NAME[kind]}を修正`}</DialogTitle></DialogHeader>
        <div className="max-h-[65vh] space-y-3 overflow-y-auto pr-1">
          {originalEntries.length > 0 && (
            <div className="space-y-1.5 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-900 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-100">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">AIの案から直しています。AIの元の案：</span>
                <Button size="sm" variant="outline" className="h-6 gap-1 bg-transparent px-2 text-xs"
                  onClick={handleRevert} disabled={saving}>
                  <RotateCcw className="h-3 w-3" />AIの案に戻す
                </Button>
              </div>
              <ul className="space-y-0.5">
                {originalEntries.map(([field, v]) => (
                  <li key={field}><span className="text-sky-700 dark:text-sky-300">{FIELD_NAME[field] ?? field}：</span>{describe(field, v)}</li>
                ))}
              </ul>
            </div>
          )}

          {proposal && (
            <div className="space-y-1 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              <p>
                {kind === "nodes"
                  ? <>既存ノード「<span className="font-medium text-foreground">{str("name")}</span>」に設定するプロパティの値です。</>
                  : <>既存のリレーションシップ（{typeById.get(str("relTypeId"))?.name ?? "（削除済み）"}）に設定するプロパティの値です。</>}
                空にした項目は設定しません（今の値のまま）。
              </p>
              {Object.keys(currentProps).length > 0 && (
                <p>今の値：{Object.entries(currentProps).map(([k, v]) => `${k}＝${v}`).join("、")}</p>
              )}
            </div>
          )}

          {/* 名前（リレーションシップ以外） */}
          {kind !== "relationships" && !proposal && (
            <div className="space-y-1.5">
              <FieldLabel className="text-sm font-medium">
                {kind === "conditionSlots" ? "対象データ" : kind === "nodes" ? "ノード名" : "名前"} <span className="text-destructive">*</span>
              </FieldLabel>
              <Input value={name} onChange={(e) => setName(e.target.value)} className="h-8" autoFocus />
              {kind === "relTypes" && relTypeNameIssue(name) && (
                <p className="text-xs text-amber-700 dark:text-amber-400">
                  名前の書き方が決まり（AはB＋を／に／で＋動詞）に合っていません：{relTypeNameIssue(name)}
                </p>
              )}
              {kind === "nodes" && (c as NodeCandidate).sourceText && (
                <p className="text-xs text-muted-foreground">文書の表記：{(c as NodeCandidate).sourceText}</p>
              )}
            </div>
          )}
          {(kind === "labels" || kind === "relTypes") && (
            <div className="space-y-1.5">
              <FieldLabel className="text-sm font-medium">英名</FieldLabel>
              <Input value={nameEn} onChange={(e) => setNameEn(e.target.value)} className="h-8" />
            </div>
          )}
          {kind === "relTypes" && (
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <FieldLabel className="text-sm font-medium">始点(A)</FieldLabel>
                <LabelRefSelect value={source} onChange={setSource} />
              </div>
              <div className="space-y-1.5">
                <FieldLabel className="text-sm font-medium">終点(B)</FieldLabel>
                <LabelRefSelect value={target} onChange={setTarget} />
              </div>
            </div>
          )}
          {kind === "conditionSlots" && (
            <div className="space-y-1.5">
              <FieldLabel className="text-sm font-medium">単位</FieldLabel>
              <Input value={unit} onChange={(e) => setUnit(e.target.value)} className="h-8" placeholder="例：℃" />
            </div>
          )}
          {kind === "properties" && (
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <FieldLabel className="text-sm font-medium">データ型</FieldLabel>
                <select className="h-8 w-full rounded-md border border-border bg-background px-2 text-sm"
                  value={dataType} onChange={(e) => setDataType(e.target.value)}>
                  {PROPERTY_DATA_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
              </div>
              <div className="space-y-1.5">
                <FieldLabel className="text-sm font-medium">必須・任意</FieldLabel>
                <select className="h-8 w-full rounded-md border border-border bg-background px-2 text-sm"
                  value={required} onChange={(e) => setRequired(e.target.value)}>
                  <option value="必須">必須</option>
                  <option value="任意">任意</option>
                </select>
              </div>
            </div>
          )}
          {kind !== "nodes" && kind !== "relationships" && (
            <div className="space-y-1.5">
              <FieldLabel className="text-sm font-medium">説明</FieldLabel>
              <Textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
            </div>
          )}

          {/* ノード：ラベルとプロパティ */}
          {kind === "nodes" && !proposal && (
            <div className="space-y-1.5">
              <FieldLabel className="text-sm font-medium">ラベル</FieldLabel>
              <div className="flex flex-wrap gap-1.5">
                {labelIds.length === 0 && <span className="text-xs text-muted-foreground">ラベルなし</span>}
                {labelIds.map((id) => (
                  <LabelChip key={id} name={ctx.labelName(id)} onRemove={() => setLabelIds((prev) => prev.filter((v) => v !== id))} />
                ))}
              </div>
              <Select value="" onValueChange={(v) => { if (v && !labelIds.includes(v)) setLabelIds((prev) => [...prev, v]) }}>
                <SelectTrigger className="h-8"><SelectValue>ラベルを追加</SelectValue></SelectTrigger>
                <SelectContent className="max-h-72">
                  {ctx.labels.filter((l) => !labelIds.includes(l.id)).map((l) => (
                    <SelectItem key={l.id} value={l.id}>{l.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                登録済みのラベルから選びます。新しいラベルが要るときは、先にラベルのタブ（またはラベル管理）で登録してください。
              </p>
            </div>
          )}

          {/* リレーションシップ：タイプ・始点・終点・成立条件・根拠 */}
          {kind === "relationships" && !proposal && (
            <>
              <div className="space-y-1.5">
                <FieldLabel className="text-sm font-medium">リレーションシップタイプ <span className="text-destructive">*</span></FieldLabel>
                <Select value={relTypeId}
                  onValueChange={(v) => {
                    if (!v || v === relTypeId) return
                    // 成立条件の項目はタイプごとに違うので、タイプを変えたら条件は入れ直す
                    setRelTypeId(v); setConditionSets([])
                  }}>
                  <SelectTrigger className="h-8"><SelectValue>{relType?.name ?? "選択してください"}</SelectValue></SelectTrigger>
                  <SelectContent className="max-h-72">
                    {ctx.relTypes.map((t) => <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>)}
                  </SelectContent>
                </Select>
                {relType && (relType.labelPairs ?? []).length > 0 && (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    ラベルペア：
                    {(relType.labelPairs ?? []).map((p, i) => (
                      <span key={i} className="inline-flex items-center gap-1">
                        <LabelChip name={ctx.labelName(p.sourceLabelId)} />→<LabelChip name={ctx.labelName(p.targetLabelId)} />
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <div className="space-y-1.5">
                <FieldLabel className="text-sm font-medium">始点ノード(A) <span className="text-destructive">*</span></FieldLabel>
                <NodePicker nodes={pickerNodes} labelName={ctx.labelName} value={pickerValue(start)}
                  filterLabelIds={(relType?.labelPairs ?? []).map((p) => p.sourceLabelId)}
                  onChange={(k) => setStart(parseNodeKey(k))} placeholder="始点にするノードを探す" />
              </div>
              <div className="space-y-1.5">
                <FieldLabel className="text-sm font-medium">終点ノード(B) <span className="text-destructive">*</span></FieldLabel>
                <NodePicker nodes={pickerNodes} labelName={ctx.labelName} value={pickerValue(end)}
                  filterLabelIds={(relType?.labelPairs ?? []).map((p) => p.targetLabelId)}
                  onChange={(k) => setEnd(parseNodeKey(k))} placeholder="終点にするノードを探す" />
                <p className="text-xs text-muted-foreground">既存ノードのほか、同じ解析の未登録のノード候補も選べます（候補はノードのタブで先に登録します）。</p>
              </div>
              <div className="space-y-1.5">
                <FieldLabel className="text-sm font-medium">成立条件</FieldLabel>
                {slots.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-border py-2 text-center text-xs text-muted-foreground">
                    このタイプに条件項目が定義されていません（常に成立）
                  </p>
                ) : (
                  <div className="space-y-2">
                    {conditionSets.map((set, i) => (
                      <div key={i} className="space-y-2">
                        {i > 0 && <p className="text-center text-xs font-medium text-muted-foreground">または</p>}
                        <div className="space-y-2 rounded-lg border border-border p-2.5">
                          <div className="flex items-center justify-between">
                            <span className="text-xs font-semibold text-foreground">条件セット{i + 1}</span>
                            <button type="button"
                              className="flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-destructive"
                              onClick={() => setConditionSets((prev) => prev.filter((_, j) => j !== i))}>
                              <Trash2 className="h-3 w-3" />セットを削除
                            </button>
                          </div>
                          <ConditionValueList hideHint slots={slots} values={set}
                            onChange={(next) => setConditionSets((prev) => prev.map((x, j) => (j === i ? next : x)))} />
                        </div>
                      </div>
                    ))}
                    <Button size="sm" variant="outline" className="h-7 gap-1.5 bg-transparent"
                      onClick={() => setConditionSets((prev) => [...prev, {}])}>
                      <Plus className="h-3.5 w-3.5" />条件セットを追加
                    </Button>
                  </div>
                )}
              </div>
              <div className="space-y-1.5">
                <FieldLabel className="text-sm font-medium">根拠</FieldLabel>
                <Textarea rows={3} value={evidence} onChange={(e) => setEvidence(e.target.value)} />
              </div>
            </>
          )}

          {/* プロパティ（ノード・リレーションシップ） */}
          {(kind === "nodes" || kind === "relationships") && (
            <div className="space-y-1.5">
              <FieldLabel className="text-sm font-medium">プロパティ</FieldLabel>
              {applicableProps.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border py-2 text-center text-xs text-muted-foreground">
                  {kind === "nodes" ? "付けるラベルにプロパティが定義されていません" : "このタイプにプロパティが定義されていません"}
                </p>
              ) : (
                <PropertyValueList properties={applicableProps} values={values}
                  onChange={(n, v) => setValues((prev) => ({ ...prev, [n]: v }))} />
              )}
            </div>
          )}

          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>キャンセル</Button>
          <Button onClick={handleSave} disabled={saving || !changed || nameMissing || incomplete}>
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
