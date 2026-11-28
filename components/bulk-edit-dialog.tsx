"use client"

// 選んだ複数のノード／リレーションシップに、出典とプロパティをまとめて設定するダイアログ。
// ノード管理・リレーションシップ管理の「N件を：」から開く。
//
// 【書き方】
//   ・プロパティは欄ごとに「変えない／値を入れる／空にする」を選ぶ。既定は「変えない」
//   ・出すプロパティは、選んだもの【すべて】が持てるものだけ（持てないものに値を書き込まないため）。
//     一部しか持てないものは、出せない理由と一緒に名前だけ出す
//   ・ノードの出典は複数持てるので「追加」と「外す」。全部を置き換える操作は、手で入れた出典が消えるので設けない
//   ・リレーションシップの出典は1つで必須なので「置き換え」
//   ・根拠は1件ごとに中身が違うので、一括設定の対象にしない
// 【保存】1件ずつ今の更新 API（PUT）を通す。確認履歴もこれまでどおり1件ずつ残る。
//   変わらないものは送らない。失敗したものは名前と理由を出す。

import { useMemo, useState } from "react"
import { AlertTriangle, Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label as FieldLabel } from "@/components/ui/label"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { PropertyInput, dataTypeLabel } from "@/components/property-section"
import { SynonymInput } from "@/components/synonym-input"
import { addSourceDocName, sameDocName } from "@/lib/node-sources"
import type { GraphNode, PropertyDef, Relationship } from "@/lib/graph-types"

type Mode = "keep" | "set" | "clear"

type Props =
  | { kind: "nodes"; targets: GraphNode[] }
  | { kind: "relationships"; targets: Relationship[] }

// 同時に送る件数（多すぎるとサーバに負担がかかるので、少しずつ送る）
const CONCURRENCY = 5

export function BulkEditDialog({
  propertyDefs,
  labelName,
  relTypeName,
  onClose,
  onUpdated,
  ...props
}: Props & {
  propertyDefs: PropertyDef[]
  labelName: (id: string) => string
  // リレーションシップのときだけ使う（タイプが揃っていない説明）
  relTypeName?: (id: string) => string
  onClose: () => void
  // 更新できたもの（画面の一覧を差し替えるため）
  onUpdated: (items: (GraphNode | Relationship)[]) => void
}) {
  const { kind, targets } = props
  const count = targets.length

  // ─── 1件ごとに持てるプロパティ（名前→定義） ───
  const applicableOf = (t: GraphNode | Relationship): Map<string, PropertyDef> => {
    const m = new Map<string, PropertyDef>()
    for (const p of propertyDefs) {
      const belongs =
        p.targetType === "project" ||
        (kind === "nodes" && p.targetType === "label" && ((t as GraphNode).labelIds ?? []).includes(p.targetId)) ||
        (kind === "relationships" && p.targetType === "relationshipType" && p.targetId === (t as Relationship).relTypeId)
      if (belongs && !m.has(p.name)) m.set(p.name, p)
    }
    return m
  }
  // すべてが持てるプロパティと、一部だけが持てるプロパティ
  const { common, partial } = useMemo(() => {
    const maps = (targets as (GraphNode | Relationship)[]).map(applicableOf)
    const all = new Map<string, PropertyDef>()
    for (const m of maps) for (const [name, p] of m) if (!all.has(name)) all.set(name, p)
    const common: PropertyDef[] = []
    const partial: { name: string; count: number }[] = []
    for (const [name, p] of all) {
      const n = maps.filter((m) => m.has(name)).length
      if (n === maps.length) common.push(p)
      else partial.push({ name, count: n })
    }
    common.sort((a, b) => a.name.localeCompare(b.name, "ja"))
    partial.sort((a, b) => a.name.localeCompare(b.name, "ja"))
    return { common, partial }
  }, [targets, propertyDefs, kind])

  // 一部しか持てない理由の説明（ノードはラベル、リレーションシップはタイプで決まる）
  const scopeText = useMemo(() => {
    if (kind === "nodes") {
      const sets = new Set((targets as GraphNode[]).map((n) => (n.labelIds ?? []).map(labelName).sort().join("・") || "ラベルなし"))
      return sets.size > 1 ? `選んだノードのラベルが揃っていません（${[...sets].slice(0, 4).join("／")}${sets.size > 4 ? " ほか" : ""}）` : ""
    }
    const types = new Set((targets as Relationship[]).map((r) => r.relTypeId))
    return types.size > 1 ? `選んだリレーションシップのタイプが揃っていません（${[...types].slice(0, 4).map((id) => relTypeName?.(id) ?? id).join("／")}${types.size > 4 ? " ほか" : ""}）` : ""
  }, [kind, targets, labelName, relTypeName])

  // ─── 入力 ───
  const [modes, setModes] = useState<Record<string, Mode>>({})
  const [values, setValues] = useState<Record<string, string>>({})
  const [addSources, setAddSources] = useState<string[]>([])
  const [removeSources, setRemoveSources] = useState<string[]>([])
  const [replaceSource, setReplaceSource] = useState(false)
  const [newSource, setNewSource] = useState("")
  const [saving, setSaving] = useState(false)
  const [progress, setProgress] = useState(0)
  const [error, setError] = useState<string | null>(null)

  const modeOf = (name: string): Mode => modes[name] ?? "keep"

  // 選んだノードに今付いている出典（外す候補）と、付いている件数
  const existingSources = useMemo(() => {
    if (kind !== "nodes") return []
    const list: { name: string; count: number }[] = []
    for (const n of targets as GraphNode[]) {
      for (const d of n.sourceDocNames ?? []) {
        const hit = list.find((x) => sameDocName(x.name, d))
        if (hit) hit.count++
        else list.push({ name: d, count: 1 })
      }
    }
    return list.sort((a, b) => a.name.localeCompare(b.name, "ja"))
  }, [kind, targets])

  // ─── 1件ごとの変更を組み立てる（変わらなければ null） ───
  const planFor = (t: GraphNode | Relationship): Record<string, unknown> | null => {
    const before = (t.properties ?? {}) as Record<string, string>
    const after: Record<string, string> = { ...before }
    for (const p of common) {
      const m = modeOf(p.name)
      if (m === "set" && (values[p.name] ?? "").trim()) after[p.name] = values[p.name].trim()
      if (m === "clear") delete after[p.name]
    }
    const body: Record<string, unknown> = {}
    if (JSON.stringify(after) !== JSON.stringify(before)) body.properties = after
    if (kind === "nodes") {
      const n = t as GraphNode
      let sources = (n.sourceDocNames ?? []).filter((d) => !removeSources.some((r) => sameDocName(r, d)))
      for (const d of addSources) sources = addSourceDocName(sources, d)
      if (JSON.stringify(sources) !== JSON.stringify(n.sourceDocNames ?? [])) body.sourceDocNames = sources
    } else if (replaceSource && newSource.trim() && newSource.trim() !== ((t as Relationship).sourceDocName ?? "")) {
      body.sourceDocName = newSource.trim()
    }
    return Object.keys(body).length > 0 ? body : null
  }
  const plans = (targets as (GraphNode | Relationship)[]).map((t) => ({ t, body: planFor(t) }))
  const changing = plans.filter((p) => p.body)
  // 違う値が入っていて上書きになる件数（値を入れる欄ごと）
  const overwriteCount = (targets as (GraphNode | Relationship)[]).filter((t) =>
    common.some((p) => {
      const cur = ((t.properties ?? {}) as Record<string, string>)[p.name]
      const v = (values[p.name] ?? "").trim()
      return modeOf(p.name) === "set" && !!v && !!cur && cur !== v
    }),
  ).length
  const clearCount = (targets as (GraphNode | Relationship)[]).filter((t) =>
    common.some((p) => modeOf(p.name) === "clear" && !!((t.properties ?? {}) as Record<string, string>)[p.name]),
  ).length
  const incomplete =
    common.some((p) => modeOf(p.name) === "set" && !(values[p.name] ?? "").trim()) ||
    (kind === "relationships" && replaceSource && !newSource.trim())

  const handleSave = async () => {
    setSaving(true); setError(null); setProgress(0)
    const updated: (GraphNode | Relationship)[] = []
    const failed: string[] = []
    const nameOf = (t: GraphNode | Relationship) =>
      kind === "nodes" ? (t as GraphNode).name
        : `${(t as Relationship).startNodeName} → ${(t as Relationship).relTypeName} → ${(t as Relationship).endNodeName}`
    try {
      const queue = [...changing]
      const worker = async () => {
        for (let job = queue.shift(); job; job = queue.shift()) {
          const res = await fetch(`/api/${kind}/${job.t.id}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(job.body),
          })
          if (res.ok) updated.push(await res.json())
          else {
            const err = await res.json().catch(() => ({}))
            failed.push(`${nameOf(job.t)}（${err.error ?? "更新に失敗しました"}）`)
          }
          setProgress((n) => n + 1)
        }
      }
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker))
      if (updated.length > 0) onUpdated(updated)
      if (failed.length > 0) setError(`${failed.length}件は更新できませんでした：${failed.join("、")}`)
      else onClose()
    } finally {
      setSaving(false)
    }
  }

  const noun = kind === "nodes" ? "ノード" : "リレーションシップ"
  const selectCls = "h-8 rounded-md border border-border bg-background px-2 text-sm"

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !saving) onClose() }}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader><DialogTitle>{count}件の{noun}にまとめて設定</DialogTitle></DialogHeader>
        <div className="max-h-[65vh] space-y-5 overflow-y-auto pr-1">
          {/* 出典 */}
          <section className="space-y-2">
            <h3 className="text-sm font-semibold text-foreground">出典</h3>
            {kind === "nodes" ? (
              <>
                <div className="space-y-1.5">
                  <FieldLabel className="text-xs text-muted-foreground">追加する出典</FieldLabel>
                  <SynonymInput value={addSources} onChange={setAddSources} itemName="出典" splitOnComma={false}
                    placeholder="文書名（Enterで追加）" />
                </div>
                {existingSources.length > 0 && (
                  <div className="space-y-1.5">
                    <FieldLabel className="text-xs text-muted-foreground">外す出典（印を付けたものを、付いているノードから外します）</FieldLabel>
                    <div className="flex flex-wrap gap-x-4 gap-y-1">
                      {existingSources.map((s) => (
                        <label key={s.name} className="flex items-center gap-1.5 text-sm">
                          <input type="checkbox" checked={removeSources.includes(s.name)}
                            onChange={(e) => setRemoveSources((prev) => e.target.checked ? [...prev, s.name] : prev.filter((x) => x !== s.name))} />
                          {s.name}<span className="text-xs text-muted-foreground">（{s.count}件）</span>
                        </label>
                      ))}
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div className="space-y-1.5">
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={replaceSource} onChange={(e) => setReplaceSource(e.target.checked)} />
                  出典を置き換える
                </label>
                {replaceSource && (
                  <Input value={newSource} onChange={(e) => setNewSource(e.target.value)} className="h-8"
                    placeholder="文書名・ページなど" autoFocus />
                )}
              </div>
            )}
          </section>

          {/* プロパティ */}
          <section className="space-y-2">
            <h3 className="text-sm font-semibold text-foreground">プロパティ</h3>
            {common.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border py-3 text-center text-xs text-muted-foreground">
                選んだ{noun}すべてが持てるプロパティがありません
              </p>
            ) : (
              <div className="space-y-2.5">
                {common.map((p) => (
                  <div key={p.id} className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 text-sm font-medium text-foreground">
                        {p.name}<span className="ml-1 text-xs font-normal text-muted-foreground">（{dataTypeLabel(p.dataType)}）</span>
                      </span>
                      <select className={selectCls} value={modeOf(p.name)} aria-label={`${p.name}の設定方法`}
                        onChange={(e) => setModes((prev) => ({ ...prev, [p.name]: e.target.value as Mode }))}>
                        <option value="keep">変えない</option>
                        <option value="set">値を入れる</option>
                        <option value="clear">空にする</option>
                      </select>
                    </div>
                    {modeOf(p.name) === "set" && (
                      <PropertyInput property={p} value={values[p.name] ?? ""}
                        onChange={(v) => setValues((prev) => ({ ...prev, [p.name]: v }))} />
                    )}
                  </div>
                ))}
              </div>
            )}
            {partial.length > 0 && (
              <p className="text-xs text-muted-foreground">
                {scopeText ? `${scopeText}。` : ""}一部の{noun}しか持てないため、ここでは設定できないプロパティ：
                {partial.map((x) => `${x.name}（${x.count}/${count}件）`).join("、")}。
                {kind === "nodes" ? "ラベルで絞り込んでから選び直すと設定できます。" : "タイプで絞り込んでから選び直すと設定できます。"}
              </p>
            )}
          </section>

          {(overwriteCount > 0 || clearCount > 0) && (
            <p className="flex items-start gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-xs text-amber-700 dark:text-amber-300">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              {[
                overwriteCount > 0 ? `${overwriteCount}件は今入っている別の値を上書きします` : "",
                clearCount > 0 ? `${clearCount}件は今入っている値を消します` : "",
              ].filter(Boolean).join("。")}。
            </p>
          )}
          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
        <DialogFooter className="items-center">
          <span className="mr-auto text-xs text-muted-foreground">
            {saving ? `更新中… ${progress}/${changing.length}件` : `${changing.length}件が変わります`}
          </span>
          <Button variant="outline" onClick={onClose} disabled={saving}>キャンセル</Button>
          <Button onClick={handleSave} disabled={saving || changing.length === 0 || incomplete}>
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{changing.length}件に設定
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
