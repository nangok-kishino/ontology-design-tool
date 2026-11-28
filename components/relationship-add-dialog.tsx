"use client"

// リレーションシップの追加ダイアログと、始点・終点を選ぶ部品。
// リレーションシップ管理とグラフデータ確認の両方から使う（どちらから足しても同じ手順になるように）。
//
// 入力の順番は、リレーションシップタイプ → 始点ノード(A) → 終点ノード(B)。
// 終点は複数選べて、選んだ数だけリレーションシップをまとめて作る（タイプ・始点・出典・根拠は共通）。
// 「このタイプの関係を登録したい」とタイプから考えるのが、スキーマが先のこのアプリの使い方のため。
// ラベルペアのみを表示する指定のときは、選んだタイプのラベルペアで始点・終点の候補を絞る。

import { useEffect, useMemo, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Label as FieldLabel } from "@/components/ui/label"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { LabelChip, LabelChips } from "@/components/label-chip"
import { nextOrder, ORDER_STEP } from "@/lib/organize"
import { cn } from "@/lib/utils"
import { normalizeName } from "@/lib/normalize"
import type { GraphNode, Relationship, RelationshipType } from "@/lib/graph-types"
import { Loader2, Search, X } from "lucide-react"

// 一覧に一度に並べる件数。これを超えたら件数を出し、名前かラベルで絞り込んでもらう
const PICKER_LIMIT = 60

// ノードの名前検索とラベルでの絞り込み（単一選択・複数選択の両方で使う）。
// filterLabelIds を渡すと、そのラベルで絞り込むボタンを出す（ラベルペアの始点・終点ラベルなど）。
// 一覧は先頭の PICKER_LIMIT 件だけなので、多いラベル（部品図面など）に埋もれて他のラベルのノードが
// 見えなくならないように、ラベルで切り替えられるようにしている。
function useNodeSearch(nodes: GraphNode[], filterLabelIds: string[] | undefined) {
  const [query, setQuery] = useState("")
  const [labelFilter, setLabelFilter] = useState("")
  // 絞り込みに使えるラベル（そのラベルのノードが候補に1件以上あるもの）と件数
  const labelCounts = useMemo(() => {
    const ids = [...new Set(filterLabelIds ?? [])]
    return ids
      .map((id) => ({ id, count: nodes.filter((n) => (n.labelIds ?? []).includes(id)).length }))
      .filter((x) => x.count > 0)
  }, [filterLabelIds, nodes])
  const activeLabel = labelCounts.some((x) => x.id === labelFilter) ? labelFilter : ""
  const matched = useMemo(() => {
    const q = normalizeName(query)
    return nodes.filter((n) =>
      (!q || normalizeName(n.name).includes(q)) && (!activeLabel || (n.labelIds ?? []).includes(activeLabel)))
  }, [nodes, query, activeLabel])
  return { query, setQuery, labelCounts, activeLabel, setLabelFilter, matched, shown: matched.slice(0, PICKER_LIMIT) }
}

// 検索欄とラベルの絞り込みボタン
function NodeSearchBar({
  search, total, labelName, placeholder,
}: {
  search: ReturnType<typeof useNodeSearch>
  total: number
  labelName: (id: string) => string
  placeholder: string
}) {
  return (
    <>
      <div className="relative">
        <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input value={search.query} onChange={(e) => search.setQuery(e.target.value)}
          placeholder={placeholder} className="h-8 pl-7" />
      </div>
      {search.labelCounts.length > 1 && (
        <div className="flex flex-wrap gap-1">
          {[{ id: "", name: "すべて", count: total }, ...search.labelCounts.map((x) => ({ ...x, name: labelName(x.id) }))].map((x) => (
            <button key={x.id || "__all__"} type="button"
              className={cn(
                "rounded-full border px-2 py-0.5 text-xs transition-colors",
                search.activeLabel === x.id
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border text-muted-foreground hover:bg-muted",
              )}
              onClick={() => search.setLabelFilter(x.id)}>
              {x.name}（{x.count}）
            </button>
          ))}
        </div>
      )}
    </>
  )
}

function MoreNotice({ search }: { search: ReturnType<typeof useNodeSearch> }) {
  if (search.matched.length <= search.shown.length) return null
  return (
    <p className="text-xs text-muted-foreground">
      ほか{search.matched.length - search.shown.length}件あります。名前で検索するか{search.labelCounts.length > 1 ? "、ラベルで絞り込む" : ""}と表示されます。
    </p>
  )
}

// ノードを名前で絞り込んで1つ選ぶ欄。件数が多いので素の Select では探しにくい。
export function NodePicker({
  nodes,
  labelName,
  value,
  onChange,
  placeholder,
  doneIds,
  allNodes,
  filterLabelIds,
}: {
  nodes: GraphNode[]
  labelName: (id: string) => string
  value: string
  onChange: (id: string) => void
  placeholder: string
  // 今の入力のままこのノードを選ぶと、登録済みの組み合わせになるノード（連続登録で片方だけ変えるときの目印）
  doneIds?: Set<string>
  // 選んであるノードを探す範囲。候補（nodes）に入らないノードが選んである場合でも表示できるように
  allNodes?: GraphNode[]
  // 絞り込みボタンにするラベル（2つ以上あるときだけ出す）
  filterLabelIds?: string[]
}) {
  const search = useNodeSearch(nodes, filterLabelIds)
  const selected = (allNodes ?? nodes).find((n) => n.id === value) ?? null

  if (selected) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-input px-2.5 py-1.5">
        <span className="min-w-0 flex-1 space-y-1">
          <LabelChips names={(selected.labelIds ?? []).map(labelName)} />
          <span className="block truncate text-sm text-foreground">{selected.name}</span>
        </span>
        <button type="button" aria-label="選び直す"
          className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted"
          onClick={() => { onChange(""); search.setQuery("") }}>
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    )
  }
  return (
    <div className="space-y-1.5">
      <NodeSearchBar search={search} total={nodes.length} labelName={labelName} placeholder={placeholder} />
      <div className="max-h-44 overflow-y-auto rounded-lg border border-border">
        {search.shown.length === 0 ? (
          <p className="py-3 text-center text-xs text-muted-foreground">該当するノードがありません</p>
        ) : search.shown.map((n) => (
          <button key={n.id} type="button"
            className="flex w-full flex-col items-start gap-1 px-2.5 py-1.5 text-left transition-colors hover:bg-muted"
            onClick={() => onChange(n.id)}>
            <LabelChips names={(n.labelIds ?? []).map(labelName)} />
            <span className="flex w-full items-center gap-2 text-sm text-foreground">
              <span className="min-w-0 flex-1 truncate">{n.name}</span>
              {doneIds?.has(n.id) && <span className="shrink-0 text-xs text-muted-foreground">登録済み</span>}
            </span>
          </button>
        ))}
      </div>
      <MoreNotice search={search} />
    </div>
  )
}

// ノードを複数選ぶ欄（リレーションシップの一括作成で、終点をまとめて選ぶ）。
// 登録済みの組み合わせになるノード（doneIds）は選べない。
export function NodeMultiPicker({
  nodes,
  labelName,
  values,
  onChange,
  placeholder,
  doneIds,
  filterLabelIds,
}: {
  nodes: GraphNode[]
  labelName: (id: string) => string
  values: string[]
  onChange: (ids: string[]) => void
  placeholder: string
  doneIds?: Set<string>
  filterLabelIds?: string[]
}) {
  const search = useNodeSearch(nodes, filterLabelIds)
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes])
  const picked = new Set(values)
  const toggle = (id: string) => onChange(picked.has(id) ? values.filter((v) => v !== id) : [...values, id])
  // 絞り込んでいる範囲のうち、まだ選んでいない・登録済みでないもの（一覧に出しきれない分も含む）
  const selectable = search.matched.filter((n) => !picked.has(n.id) && !doneIds?.has(n.id))

  return (
    <div className="space-y-1.5">
      {values.length > 0 && (
        <div className="space-y-1 rounded-lg border border-input px-2.5 py-1.5">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>{values.length}件を選んでいます</span>
            <button type="button" className="rounded px-1 transition-colors hover:bg-muted hover:text-foreground"
              onClick={() => onChange([])}>すべて外す</button>
          </div>
          <div className="flex flex-wrap gap-1">
            {values.map((id) => (
              <span key={id} className="flex items-center gap-0.5 rounded-md bg-muted px-1.5 py-0.5 text-xs text-foreground">
                {nodeById.get(id)?.name ?? "（見つかりません）"}
                <button type="button" aria-label={`${nodeById.get(id)?.name ?? ""}を外す`}
                  className="rounded text-muted-foreground hover:text-foreground" onClick={() => toggle(id)}>
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        </div>
      )}
      <NodeSearchBar search={search} total={nodes.length} labelName={labelName} placeholder={placeholder} />
      <div className="max-h-52 overflow-y-auto rounded-lg border border-border">
        {search.shown.length === 0 ? (
          <p className="py-3 text-center text-xs text-muted-foreground">該当するノードがありません</p>
        ) : search.shown.map((n) => {
          const done = !!doneIds?.has(n.id)
          return (
            <label key={n.id}
              className={cn(
                "flex w-full items-start gap-2 px-2.5 py-1.5 text-left transition-colors",
                done ? "cursor-not-allowed opacity-60" : "cursor-pointer hover:bg-muted",
              )}>
              <input type="checkbox" className="mt-1" checked={picked.has(n.id)} disabled={done}
                onChange={() => toggle(n.id)} />
              <span className="min-w-0 flex-1 space-y-1">
                <LabelChips names={(n.labelIds ?? []).map(labelName)} />
                <span className="flex w-full items-center gap-2 text-sm text-foreground">
                  <span className="min-w-0 flex-1 truncate">{n.name}</span>
                  {done && <span className="shrink-0 text-xs text-muted-foreground">登録済み</span>}
                </span>
              </span>
            </label>
          )
        })}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <MoreNotice search={search} />
        {selectable.length > 0 && (
          <Button type="button" size="sm" variant="outline" className="ml-auto h-7 bg-transparent text-xs"
            onClick={() => onChange([...values, ...selectable.map((n) => n.id)])}>
            {search.query || search.activeLabel ? "絞り込んだ" : "表示中の"}{selectable.length}件をすべて選ぶ
          </Button>
        )}
      </div>
    </div>
  )
}

// 始点・終点の候補。ラベルペアのみを表示する指定のときは、タイプのラベルペアで絞る。
// 終点は、選んだ始点のラベルから許される終点ラベルを持つノードだけにする。
export function useEndChoices(
  nodes: GraphNode[],
  type: RelationshipType | null,
  start: GraphNode | null,
  restrictToSchema: boolean,
) {
  const liveNodes = useMemo(() => nodes.filter((n) => n.status !== "merged"), [nodes])
  const startChoices = useMemo(() => {
    if (!restrictToSchema || !type) return liveNodes
    const allowed = new Set((type.labelPairs ?? []).map((p) => p.sourceLabelId))
    return liveNodes.filter((n) => (n.labelIds ?? []).some((id) => allowed.has(id)))
  }, [liveNodes, restrictToSchema, type])
  const endChoices = useMemo(() => {
    if (!restrictToSchema || !type || !start) return liveNodes
    const allowed = new Set(
      (type.labelPairs ?? [])
        .filter((p) => (start.labelIds ?? []).includes(p.sourceLabelId))
        .map((p) => p.targetLabelId),
    )
    return liveNodes.filter((n) => (n.labelIds ?? []).some((id) => allowed.has(id)))
  }, [liveNodes, restrictToSchema, type, start])
  // 絞り込みボタンにするラベル：タイプのラベルペアの始点ラベル・終点ラベル（終点は選んだ始点で使えるもの）
  const startLabelIds = useMemo(
    () => (type?.labelPairs ?? []).map((p) => p.sourceLabelId),
    [type],
  )
  const endLabelIds = useMemo(
    () => (type?.labelPairs ?? [])
      .filter((p) => !start || (start.labelIds ?? []).includes(p.sourceLabelId))
      .map((p) => p.targetLabelId),
    [type, start],
  )
  return { startChoices, endChoices, startLabelIds, endLabelIds }
}

export function RelationshipAddDialog({
  open,
  onOpenChange,
  projectId,
  relationships,
  nodes,
  orderedTypes,
  labelName,
  initialTypeId,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: string | undefined
  relationships: Relationship[]
  nodes: GraphNode[]
  // タイプの選択肢。リレーションシップタイプ管理と同じ並びで渡す
  orderedTypes: RelationshipType[]
  labelName: (id: string) => string
  // 開いたときに選んでおくタイプ（グラフデータ確認で見ているタイプなど）
  initialTypeId?: string
  // keepOpen: ［追加して続ける］で足したとき（ダイアログは開いたまま）
  onCreated: (created: Relationship, keepOpen: boolean) => void
}) {
  const [newStartId, setNewStartId] = useState("")
  const [newTypeId, setNewTypeId] = useState("")
  // 終点は複数選べる（選んだ数だけリレーションシップを作る）
  const [newEndIds, setNewEndIds] = useState<string[]>([])
  const [restrictToSchema, setRestrictToSchema] = useState(true)
  const [newSource, setNewSource] = useState("")
  const [newEvidence, setNewEvidence] = useState("")
  const [adding, setAdding] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  // 連続追加で、このダイアログを開いてから登録したもの（作業の控え）
  const [addedLabels, setAddedLabels] = useState<string[]>([])

  useEffect(() => {
    if (!open) return
    setNewStartId(""); setNewTypeId(initialTypeId ?? ""); setNewEndIds([])
    setRestrictToSchema(true); setAddError(null); setAddedLabels([])
    setNewSource(""); setNewEvidence("")
  }, [open, initialTypeId])

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes])
  const newType = orderedTypes.find((t) => t.id === newTypeId) ?? null
  const newStart = newStartId ? nodeById.get(newStartId) ?? null : null
  const { startChoices, endChoices, startLabelIds, endLabelIds } = useEndChoices(nodes, newType, newStart, restrictToSchema)

  // 選んだタイプ・始点で既に繋いである終点と、選んだタイプ・終点で既に繋いである始点。
  // 同じ組み合わせはサーバーでも 409 で止まるが、選ぶ前に分かるようにする
  const linkedEndIds = useMemo(() => new Set(
    relationships
      .filter((r) => r.relTypeId === newTypeId && r.startNodeId === newStartId)
      .map((r) => r.endNodeId),
  ), [relationships, newTypeId, newStartId])
  // 終点を1つだけ選んでいるときは、その終点と既に繋いである始点に目印を付ける
  const linkedStartIds = useMemo(() => new Set(
    newEndIds.length === 1
      ? relationships
        .filter((r) => r.relTypeId === newTypeId && r.endNodeId === newEndIds[0])
        .map((r) => r.startNodeId)
      : [],
  ), [relationships, newTypeId, newEndIds])
  // 始点を選び直したら、その始点と既に繋いである終点は外す（登録済みの組み合わせになるため）
  const duplicates = newEndIds.filter((id) => linkedEndIds.has(id))

  // 始点を選び直しても終点は残す（始点だけ変えて続けて登録するため）。
  // ただしラベルペアで絞っているときに、新しい始点では許されない終点になったら外す
  useEffect(() => {
    if (!restrictToSchema || !newStartId || newEndIds.length === 0) return
    const allowed = new Set(endChoices.map((n) => n.id))
    if (newEndIds.some((id) => !allowed.has(id))) setNewEndIds((prev) => prev.filter((id) => allowed.has(id)))
  }, [restrictToSchema, newStartId, newEndIds, endChoices])

  // 選んだ終点の数だけ作る。登録済みの組み合わせ（サーバーも 409 で止める）は作らずに知らせる。
  // keepOpen: ダイアログを閉じず、タイプ・始点・出典・根拠を残して終点だけ空にする（同じ始点から続けて登録する使い方）
  const handleAdd = async (keepOpen: boolean) => {
    if (!projectId || !newStartId || !newTypeId || newEndIds.length === 0 || !newSource.trim()) return
    setAdding(true); setAddError(null)
    try {
      const base = nextOrder(relationships)
      const created: Relationship[] = []
      const failed: { id: string; name: string; error: string }[] = []
      // 一覧の並びが選んだ順になるよう、1件ずつ順に作る
      for (const [i, endId] of newEndIds.entries()) {
        const res = await fetch("/api/relationships", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            projectId,
            startNodeId: newStartId, relTypeId: newTypeId, endNodeId: endId,
            sourceDocName: newSource.trim(),
            evidence: newEvidence.trim() || undefined,
            order: base + i * ORDER_STEP,
          }),
        })
        if (res.ok) {
          const r: Relationship = await res.json()
          created.push(r)
          onCreated(r, keepOpen || newEndIds.length > 1)
        } else {
          const err = await res.json().catch(() => ({}))
          failed.push({ id: endId, name: nodeById.get(endId)?.name ?? endId, error: err.error ?? "作成に失敗しました" })
        }
      }
      if (created.length > 0) {
        setAddedLabels((prev) => [...prev, ...created.map((r) => `${r.startNodeName} → ${r.relTypeName} → ${r.endNodeName}`)])
      }
      // 作れなかった終点だけを残す（理由を見て、外すか選び直してもらう）
      setNewEndIds(failed.map((f) => f.id))
      if (failed.length > 0) {
        setAddError(`${failed.length}件は作れませんでした：` + failed.map((f) => `${f.name}（${f.error}）`).join("、"))
        return
      }
      if (!keepOpen) onOpenChange(false)
    } finally {
      setAdding(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader><DialogTitle>リレーションシップを追加</DialogTitle></DialogHeader>
        <div className="max-h-[65vh] space-y-3 overflow-y-auto pr-1">
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input type="checkbox" checked={restrictToSchema}
              onChange={(e) => { setRestrictToSchema(e.target.checked); setNewStartId(""); setNewEndIds([]) }} />
            スキーマ設計で定義されたラベルペアのみを表示する
          </label>
          <div className="space-y-1.5">
            <FieldLabel className="text-sm font-medium">
              リレーションシップタイプ <span className="text-destructive">*</span>
            </FieldLabel>
            <Select value={newTypeId}
              onValueChange={(v) => { if (v) { setNewTypeId(v); setNewStartId(""); setNewEndIds([]) } }}>
              <SelectTrigger className="h-8">
                <SelectValue>{newType?.name ?? "選択してください"}</SelectValue>
              </SelectTrigger>
              <SelectContent className="max-h-72">
                {orderedTypes.map((t) => (
                  <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            {newType && (newType.labelPairs ?? []).length > 0 && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                ラベルペア：
                {(newType.labelPairs ?? []).map((p, i) => (
                  <span key={i} className="inline-flex items-center gap-1">
                    <LabelChip name={labelName(p.sourceLabelId)} />→<LabelChip name={labelName(p.targetLabelId)} />
                  </span>
                ))}
              </div>
            )}
          </div>
          <div className="space-y-1.5">
            <FieldLabel className="text-sm font-medium">
              始点ノード(A) <span className="text-destructive">*</span>
            </FieldLabel>
            {!newTypeId ? (
              <p className="text-xs text-muted-foreground">先にリレーションシップタイプを選んでください</p>
            ) : (
              <>
                <NodePicker nodes={startChoices} labelName={labelName} value={newStartId} filterLabelIds={startLabelIds}
                  onChange={(id) => { setNewStartId(id); setAddError(null) }}
                  placeholder="始点にするノードを探す" doneIds={linkedStartIds} />
                {restrictToSchema && startChoices.length === 0 && (
                  <p className="text-xs text-amber-600 dark:text-amber-500">
                    このタイプのラベルペアの始点ラベルを持つノードがありません。
                  </p>
                )}
              </>
            )}
          </div>
          <div className="space-y-1.5">
            <FieldLabel className="text-sm font-medium">
              終点ノード(B) <span className="text-destructive">*</span>
              <span className="ml-1.5 text-xs font-normal text-muted-foreground">複数選べます</span>
            </FieldLabel>
            {!newStartId ? (
              <p className="text-xs text-muted-foreground">先に始点ノード(A)を選んでください</p>
            ) : (
              <>
                <NodeMultiPicker nodes={endChoices} labelName={labelName} values={newEndIds} filterLabelIds={endLabelIds}
                  onChange={(ids) => { setNewEndIds(ids); setAddError(null) }} placeholder="終点にするノードを探す"
                  doneIds={linkedEndIds} />
                {restrictToSchema && endChoices.length === 0 && (
                  <p className="text-xs text-amber-600 dark:text-amber-500">
                    このタイプのラベルペアの終点ラベルを持つノードがありません。
                  </p>
                )}
              </>
            )}
          </div>
          <div className="space-y-1.5">
            <FieldLabel className="text-sm font-medium">
              出典 <span className="text-destructive">*</span>
            </FieldLabel>
            <Input value={newSource} onChange={(e) => setNewSource(e.target.value)} className="h-8"
              placeholder="文書名・ページなど" />
          </div>
          <div className="space-y-1.5">
            <FieldLabel className="text-sm font-medium">根拠</FieldLabel>
            <Textarea rows={2} value={newEvidence} onChange={(e) => setNewEvidence(e.target.value)}
              placeholder="文書中の根拠となる記述など" />
          </div>
          {duplicates.length > 0 && (
            <p className="text-xs text-amber-600 dark:text-amber-500">
              {duplicates.map((id) => nodeById.get(id)?.name ?? id).join("、")} との組み合わせは登録済みです。終点から外すか、始点ノード(A)を選び直してください。
            </p>
          )}
          {addError && <p className="text-xs text-destructive">{addError}</p>}
          {addedLabels.length > 0 && (
            <p className="text-xs text-muted-foreground">
              追加済み（{addedLabels.length}件）：{addedLabels.join("、")}
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            終点ノード(B)を複数選ぶと、選んだ数だけリレーションシップをまとめて作ります。
            ［追加して続ける］は、タイプ・始点ノード(A)・出典・根拠を残して終点ノード(B)だけを空にします。続けて同じ始点から登録できます。
            プロパティ値と成立条件は、追加したあとリレーションシップ管理の詳細パネルで入力します。
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>閉じる</Button>
          <Button variant="outline" onClick={() => handleAdd(true)}
            disabled={adding || !newStartId || !newTypeId || newEndIds.length === 0 || !newSource.trim() || duplicates.length > 0}>
            {adding && <Loader2 className="h-3.5 w-3.5 animate-spin" />}追加して続ける{newEndIds.length > 1 ? `（${newEndIds.length}件）` : ""}
          </Button>
          <Button onClick={() => handleAdd(false)}
            disabled={adding || !newStartId || !newTypeId || newEndIds.length === 0 || !newSource.trim() || duplicates.length > 0}>
            {adding && <Loader2 className="h-3.5 w-3.5 animate-spin" />}追加{newEndIds.length > 1 ? `（${newEndIds.length}件）` : ""}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
