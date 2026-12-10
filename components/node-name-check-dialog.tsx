"use client"

// ノード名寄せ（グラフデータ作成）。今のグループ（代表と、統合済みの別名）をそのまま並べ、自由に組み替えて確定する。
// 確定すると、開いたときから変えた分だけを、代表の入れ替え・統合の解除・統合として行う（lib/name-resolution-plan.ts）。
// 品番・SO のような「ノード名は半角の英数字・記号だけ」のラベル（Label.codeName）のノードは、
// 名寄せ（統合・別名）を使わない決まりなので出さない。
//
// 【原則】システムは自動で統合しない。全角・半角の違いだけのものは最初から入れ子で
// 提示するが、それは下ごしらえであって確定ではない。確定は必ずこの画面の操作から
// /api/nodes/resolve を通る（docs/graph-model.md §5、名寄せ設計の原則A・B）。
//
// 下ごしらえのスコープは「ラベル集合が完全一致 × 全角・半角の違いだけの名前」。ラベルが違えば
// 別物として扱う（カテゴリノードの「支柱」と個体の「支柱」が束ねられないように）。
// ただし人が手で重ねる分には、ラベルが違っても統合できる。
//
// 統合する束で、代表と配下のプロパティの値が違うときは、確定の前に代表に残す値を人が選ぶ（自動では移さない）。

import { useCallback, useEffect, useMemo, useState } from "react"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { widthFoldName } from "@/lib/normalize"
import { LabelChips } from "@/components/label-chip"
import type { GraphNode, Label } from "@/lib/graph-types"
import { planResolution, type ResolutionStep } from "@/lib/name-resolution-plan"
import { Check, CheckCheck, Loader2 } from "lucide-react"
import {
  DndContext, DragOverlay, PointerSensor, pointerWithin, useDraggable, useDroppable,
  useSensor, useSensors, type DragEndEvent, type DragStartEvent,
} from "@dnd-kit/core"

// 1つの束＝代表ノード1つ＋統合される配下（別名）ノード群
type Bundle = { canonical: GraphNode; children: GraphNode[] }

// 下ごしらえの照合キー：ラベル集合＋全角・半角の違いだけを吸収した名前
const bundleKey = (n: GraphNode) => `${[...(n.labelIds ?? [])].sort().join("|")}::${widthFoldName(n.name)}`

// 束の中で、代表と配下の値が食い違うプロパティ（どちらかが空のものも含む）
type PropChoice = { canonicalId: string; key: string; values: string[] }
function propertyConflicts(b: Bundle): PropChoice[] {
  const members = [b.canonical, ...b.children]
  const keys = new Set(members.flatMap((m) => Object.keys(m.properties ?? {})))
  const out: PropChoice[] = []
  for (const key of keys) {
    const values = [...new Set(members.map((m) => (m.properties ?? {})[key] ?? ""))]
    if (values.length > 1) out.push({ canonicalId: b.canonical.id, key, values })
  }
  return out
}

function NodeChip({
  node,
  labelNames,
  muted,
  disabled,
  showCheck,
  onMakeCanonical,
}: {
  node: GraphNode
  labelNames: string[]
  muted?: boolean
  disabled?: boolean
  // 代表（＝チェック済みになる側）であることを示す
  showCheck?: boolean
  // 束の中のカード：押すとそのカードを代表にする
  onMakeCanonical?: () => void
}) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: node.id, disabled,
  })
  return (
    <div
      ref={setNodeRef}
      {...(disabled ? {} : listeners)}
      {...attributes}
      style={{ transform: transform ? `translate(${transform.x}px, ${transform.y}px)` : undefined }}
      onClick={onMakeCanonical}
      title={onMakeCanonical ? "押すと代表にします" : undefined}
      className={cn(
        "flex select-none items-start gap-2 rounded-lg border px-3 py-2 text-sm transition-colors",
        disabled ? "cursor-default" : "cursor-grab hover:border-ring active:cursor-grabbing",
        muted
          ? "border-border/40 bg-muted/40 text-muted-foreground"
          : "border-border bg-card font-medium text-foreground",
        isDragging && "opacity-40",
      )}
    >
      <span className="min-w-0 flex-1 space-y-1">
        <LabelChips names={labelNames} />
        <span className="block truncate" title={node.name}>{node.name}</span>
      </span>
      {showCheck && <Check className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-500" />}
    </div>
  )
}

function BundleCard({ bundle, labelNames, onMakeCanonical }: {
  bundle: Bundle
  labelNames: (n: GraphNode) => string[]
  onMakeCanonical: (childId: string) => void
}) {
  const { setNodeRef, isOver } = useDroppable({ id: `grp:${bundle.canonical.id}` })
  const hasChildren = bundle.children.length > 0
  return (
    <div ref={setNodeRef}
      className={cn(
        "rounded-2xl transition-colors",
        hasChildren ? "border border-border bg-muted/20 p-3" : "",
        isOver ? "ring-2 ring-ring ring-offset-2" : "",
      )}>
      <NodeChip node={bundle.canonical} labelNames={labelNames(bundle.canonical)} showCheck />
      {hasChildren && (
        <div className="mt-2 space-y-1.5">
          {bundle.children.map((c) => (
            <NodeChip key={c.id} node={c} labelNames={labelNames(c)} muted onMakeCanonical={() => onMakeCanonical(c.id)} />
          ))}
        </div>
      )}
    </div>
  )
}

export function NodeNameCheckDialog({
  open,
  onOpenChange,
  projectId,
  labels,
  labelId = null,
  onResolved,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: string | null
  labels: Label[]
  // 対象のラベル（null は全ラベル、"__none__" はラベルなし）。名寄せの画面に出すのも、確定するのも、このラベルのノードだけ
  labelId?: string | null
  onResolved: () => void
}) {
  const [bundles, setBundles] = useState<Bundle[]>([])
  // 開いたときの各ノードの代表（別名なら代表の id、代表・単独なら null）。確定のときに、組み替えた結果と比べる
  const [initialRep, setInitialRep] = useState<Map<string, string | null>>(new Map())
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [activeId, setActiveId] = useState<string | null>(null)
  // 統合する束でプロパティの値が食い違うとき、代表に残す値を選ぶ段階（キー：代表のid::プロパティ名）
  const [choices, setChoices] = useState<Record<string, string> | null>(null)

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }))
  const labelById = useMemo(() => new Map(labels.map((l) => [l.id, l])), [labels])
  const labelNames = useCallback(
    (n: GraphNode) => (n.labelIds ?? []).map((id) => labelById.get(id)?.name ?? "（削除済み）"),
    [labelById],
  )

  const load = useCallback(async () => {
    if (!projectId) return
    setLoading(true)
    setError(null)
    try {
      const all: GraphNode[] = await fetch(`/api/nodes?projectId=${projectId}&includeMerged=1`).then((r) => r.json())
      const list = Array.isArray(all) ? all : []
      const codeLabelIds = new Set(labels.filter((l) => l.codeName).map((l) => l.id))
      // 代表・単独のノード（統合済み以外）のうち、対象のラベルのもの
      const targets = list.filter(
        (n) => n.status !== "merged" && !(n.labelIds ?? []).some((id) => codeLabelIds.has(id))
          && (labelId === null ? true : labelId === "__none__" ? (n.labelIds ?? []).length === 0 : (n.labelIds ?? []).includes(labelId)),
      )
      const targetIds = new Set(targets.map((n) => n.id))
      // 今のグループ：代表ごとに、統合済みの別名を集める
      const aliasesOf = new Map<string, GraphNode[]>()
      for (const n of list) {
        if (n.status !== "merged" || !n.mergedInto || !targetIds.has(n.mergedInto)) continue
        aliasesOf.set(n.mergedInto, [...(aliasesOf.get(n.mergedInto) ?? []), n])
      }
      const rep0 = new Map<string, string | null>()
      for (const n of targets) {
        rep0.set(n.id, null)
        for (const a of aliasesOf.get(n.id) ?? []) rep0.set(a.id, n.id)
      }
      // 下ごしらえ：ラベル集合が同じで、名前が全角・半角の違いだけのグループを、最初から1つにまとめて提示する
      const buckets = new Map<string, GraphNode[]>()
      for (const n of targets) {
        const key = bundleKey(n)
        buckets.set(key, [...(buckets.get(key) ?? []), n])
      }
      const initial: Bundle[] = []
      for (const members of buckets.values()) {
        // 代表の初期値＝今の代表のうち、最も長い表記（より完全な形とみなす）
        const canonical = members.reduce((a, b) => (b.name.length > a.name.length ? b : a))
        const children = members.filter((m) => m.id !== canonical.id).flatMap((m) => [m, ...(aliasesOf.get(m.id) ?? [])])
        initial.push({ canonical, children: [...(aliasesOf.get(canonical.id) ?? []), ...children] })
      }
      initial.sort((a, b) => a.canonical.name.localeCompare(b.canonical.name, "ja"))
      setInitialRep(rep0)
      setBundles(initial)
    } catch {
      setError("ノードの取得に失敗しました")
    } finally {
      setLoading(false)
    }
  }, [projectId, labels, labelId])

  useEffect(() => {
    if (open) load()
    else { setBundles([]); setChoices(null) }
  }, [open, load])

  const findNode = (id: string): GraphNode | null => {
    for (const b of bundles) {
      if (b.canonical.id === id) return b.canonical
      const c = b.children.find((x) => x.id === id)
      if (c) return c
    }
    return null
  }

  const bundleOf = (id: string) =>
    bundles.find((b) => b.canonical.id === id || b.children.some((c) => c.id === id))

  // source を target の配下へ移す
  const moveInto = (sourceId: string, targetCanonicalId: string) => {
    if (sourceId === targetCanonicalId) return
    const source = findNode(sourceId)
    if (!source) return
    const target = bundles.find((b) => b.canonical.id === targetCanonicalId)
    if (!target || target.children.some((c) => c.id === sourceId)) return

    setBundles((prev) => {
      const next: Bundle[] = []
      let carried: GraphNode[] = []
      for (const b of prev) {
        if (b.canonical.id === sourceId) {
          // 代表ごと移すときは、その配下も一緒に連れていく
          carried = b.children
          continue
        }
        next.push({ ...b, children: b.children.filter((c) => c.id !== sourceId) })
      }
      return next.map((b) =>
        b.canonical.id === targetCanonicalId
          ? { ...b, children: [...b.children, source, ...carried] }
          : b,
      )
    })
  }

  // 束の中のカードを代表にする（それまでの代表は束の中の別名に回る）
  const makeCanonical = (canonicalId: string, childId: string) => {
    setBundles((prev) => prev.map((b) => {
      if (b.canonical.id !== canonicalId) return b
      const child = b.children.find((c) => c.id === childId)
      if (!child) return b
      return { canonical: child, children: [b.canonical, ...b.children.filter((c) => c.id !== childId)] }
    }))
  }

  // 束から外して単独に戻す
  const makeStandalone = (sourceId: string) => {
    const b = bundleOf(sourceId)
    if (!b || b.canonical.id === sourceId) return
    const source = findNode(sourceId)
    if (!source) return
    setBundles((prev) => {
      const next = prev.map((g) => ({ ...g, children: g.children.filter((c) => c.id !== sourceId) }))
      next.push({ canonical: source, children: [] })
      next.sort((a, b2) => a.canonical.name.localeCompare(b2.canonical.name, "ja"))
      return next
    })
  }

  const handleDragEnd = (e: DragEndEvent) => {
    setActiveId(null)
    const sourceId = String(e.active.id)
    if (!e.over) { makeStandalone(sourceId); return }
    const overId = String(e.over.id)
    if (overId.startsWith("grp:")) moveInto(sourceId, overId.slice(4))
  }

  const totalCount = bundles.reduce((n, b) => n + 1 + b.children.length, 0)

  // 確定したときに行う処理：組み替えた結果と、開いたときの状態の差
  const steps = useMemo<ResolutionStep[]>(() => {
    const finalRep = new Map<string, string | null>()
    for (const b of bundles) {
      finalRep.set(b.canonical.id, null)
      for (const c of b.children) finalRep.set(c.id, b.canonical.id)
    }
    return planResolution(initialRep, finalRep)
  }, [bundles, initialRep])
  const counts = {
    merge: steps.filter((x) => x.action === "merge").length,
    unmerge: steps.filter((x) => x.action === "unmerge").length,
    swap: steps.filter((x) => x.action === "swap").length,
  }

  // 統合する先ごとの、プロパティの値の食い違い。比べるのは、代表（入れ替えるなら元の代表から引き継ぐ値）と、今回統合するノード
  const mergeGroups = useMemo(() => {
    const byId = new Map<string, GraphNode>()
    for (const b of bundles) { byId.set(b.canonical.id, b.canonical); for (const c of b.children) byId.set(c.id, c) }
    const out: Bundle[] = []
    for (const b of bundles) {
      const losers = steps.filter((x) => x.action === "merge" && x.canonicalId === b.canonical.id)
        .map((x) => byId.get((x as { loserId: string }).loserId)).filter((n): n is GraphNode => !!n)
      if (losers.length === 0) continue
      const swap = steps.find((x) => x.action === "swap" && x.aliasId === b.canonical.id) as { canonicalId: string } | undefined
      const base = swap ? byId.get(swap.canonicalId) : undefined
      out.push({ canonical: { ...b.canonical, properties: (base ?? b.canonical).properties }, children: losers })
    }
    return out
  }, [bundles, steps])
  const conflicts = useMemo(() => mergeGroups.flatMap(propertyConflicts), [mergeGroups])

  // 確定：値の食い違いがあれば、先に代表に残す値を選んでもらう（初期値は代表の今の値）
  const handleConfirm = () => {
    if (conflicts.length > 0 && choices === null) {
      setChoices(Object.fromEntries(conflicts.map((c) => {
        const b = mergeGroups.find((x) => x.canonical.id === c.canonicalId)!
        return [`${c.canonicalId}::${c.key}`, (b.canonical.properties ?? {})[c.key] ?? ""]
      })))
      return
    }
    void execute()
  }

  const execute = async () => {
    if (!projectId) return
    setBusy(true)
    setError(null)
    try {
      const post = async (body: Record<string, unknown>) => {
        const res = await fetch("/api/nodes/resolve", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projectId, ...body }),
        })
        if (!res.ok) throw new Error()
      }
      const byId = new Map<string, GraphNode>()
      for (const b of bundles) { byId.set(b.canonical.id, b.canonical); for (const c of b.children) byId.set(c.id, c) }
      // 代表に残すプロパティ：食い違うものは人が選んだ値（空を選んだら外す）、それ以外は代表の今の値（入れ替えるなら元の代表の値）
      const propsFor = new Map<string, Record<string, string>>()
      for (const g of mergeGroups) {
        const props: Record<string, string> = { ...(g.canonical.properties ?? {}) }
        for (const c of propertyConflicts(g)) {
          const v = choices?.[`${g.canonical.id}::${c.key}`] ?? props[c.key] ?? ""
          if (v === "") delete props[c.key]
          else props[c.key] = v
        }
        propsFor.set(g.canonical.id, props)
      }
      // 代表の入れ替え → 統合の解除 → 統合 の順に行う（merge が代表のチェック済み化もする）。
      // 辞書に残す手法：全角・半角の違いだけで同じラベルなら「正規化」、それ以外は人が重ねたので「手で」
      for (const st of steps) {
        if (st.action === "swap") await post({ action: "swap", aliasId: st.aliasId, canonicalId: st.canonicalId })
        else if (st.action === "unmerge") await post({ action: "unmerge", nodeId: st.nodeId })
        else {
          const loser = byId.get(st.loserId)
          const canonical = byId.get(st.canonicalId)
          const method = loser && canonical && bundleKey(loser) === bundleKey(canonical) ? "normalize" : "manual"
          await post({ action: "merge", loserId: st.loserId, canonicalId: st.canonicalId, method, canonicalProperties: propsFor.get(st.canonicalId) })
        }
      }
      // 重ねていないものは「別物」として確定する（まだ確定していないものだけ）
      const standaloneIds = bundles.filter((b) => b.children.length === 0 && b.canonical.status !== "confirmed").map((b) => b.canonical.id)
      if (standaloneIds.length > 0) await post({ action: "confirm", nodeIds: standaloneIds })
      onResolved()
      onOpenChange(false)
    } catch {
      setError("名寄せの確定に失敗しました")
    } finally {
      setBusy(false)
    }
  }

  const activeNode = activeId ? findNode(activeId) : null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] flex-col sm:max-w-4xl">
        <DialogHeader><DialogTitle>ノード名寄せ{labelId === "__none__" ? "（ラベルなし）" : labelId ? `（${labels.find((l) => l.id === labelId)?.name ?? ""}）` : ""}</DialogTitle></DialogHeader>

        <p className="text-sm text-muted-foreground">
          今のグループ（代表と、統合済みの別名）をそのまま出しています。カードを重ねる・外す・別のグループへ移す・グループごと重ねる・束の中のカードを押して代表にする、で組み替えてください。
          束ねた先（チェックの付いたカード）が代表になり、残りは代表の別名になります。確定すると、変えた分だけを反映します。重ねていないものは「別物」として確定します。
          <strong className="font-medium text-foreground">自動では統合しません。</strong>
          ラベルが同じで、名前が全角・半角の違いだけのものは、あらかじめ束ねて出しています。
        </p>

        {choices !== null ? (
          <div className="flex-1 space-y-4 overflow-y-auto py-2">
            <p className="text-sm text-muted-foreground">
              統合する束で、プロパティの値が食い違っています。代表に残す値を選んでください。選ばなかった値は、統合済みのノードに残ります。
            </p>
            {mergeGroups.map((b) => {
              const list = propertyConflicts(b)
              if (list.length === 0) return null
              return (
                <div key={b.canonical.id} className="rounded-lg border border-border p-3">
                  <div className="mb-2 text-sm font-semibold text-foreground">
                    {b.canonical.name}
                    <span className="ml-2 text-xs font-normal text-muted-foreground">
                      （{b.children.map((c) => c.name).join("、")} を統合）
                    </span>
                  </div>
                  <div className="space-y-2">
                    {list.map((c) => {
                      const k = `${c.canonicalId}::${c.key}`
                      return (
                        <div key={k} className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
                          <span className="w-32 shrink-0 text-muted-foreground">{c.key}</span>
                          {c.values.map((v) => (
                            <label key={v} className="flex items-center gap-1.5">
                              <input type="radio" name={k} checked={choices[k] === v} disabled={busy}
                                onChange={() => setChoices((prev) => ({ ...(prev ?? {}), [k]: v }))} />
                              {v === "" ? <span className="text-muted-foreground">（空）</span> : v}
                            </label>
                          ))}
                        </div>
                      )
                    })}
                  </div>
                </div>
              )
            })}
            {error && <p className="text-sm text-destructive">{error}</p>}
          </div>
        ) : (
        <div className="flex-1 overflow-y-auto p-2">
          {loading ? (
            <div className="flex h-40 items-center justify-center text-muted-foreground">
              <Loader2 className="h-5 w-5 animate-spin" />
            </div>
          ) : error ? (
            <p className="py-8 text-center text-sm text-destructive">{error}</p>
          ) : bundles.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-12 text-center text-sm text-muted-foreground">
              <CheckCheck className="h-8 w-8 text-emerald-500" />
              名寄せできるノードはありません。
            </div>
          ) : (
            <DndContext
              sensors={sensors}
              collisionDetection={pointerWithin}
              onDragStart={(e: DragStartEvent) => setActiveId(String(e.active.id))}
              onDragCancel={() => setActiveId(null)}
              onDragEnd={handleDragEnd}
            >
              <div className="flex flex-wrap items-start gap-3">
                {bundles.map((b) => (
                  <div key={b.canonical.id} className="w-60">
                    <BundleCard bundle={b} labelNames={labelNames} onMakeCanonical={(childId) => makeCanonical(b.canonical.id, childId)} />
                  </div>
                ))}
              </div>
              <DragOverlay>
                {activeNode ? (
                  <div className="rounded-md border border-ring bg-card px-3 py-1.5 text-sm font-medium text-foreground shadow-lg">
                    {activeNode.name}
                  </div>
                ) : null}
              </DragOverlay>
            </DndContext>
          )}
        </div>
        )}

        {bundles.length > 0 && (
          <DialogFooter className="flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:justify-between">
            <span className="text-xs text-muted-foreground">
              ノード {totalCount}件／確定すると：統合 {counts.merge} 件・統合を解除 {counts.unmerge} 件・代表の入れ替え {counts.swap} 件
            </span>
            <div className="flex gap-2">
              {choices !== null && (
                <Button variant="outline" onClick={() => setChoices(null)} disabled={busy}>戻る</Button>
              )}
              <Button onClick={handleConfirm} disabled={busy}>
                {busy && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
                {choices !== null ? "この値で名寄せを確定する" : "この内容で名寄せを確定する"}
              </Button>
            </div>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}
