"use client"

// 抽出の精度検証（一時的な機能。検証が済んだら外す）。
// 出典がその文書のリレーションシップ（と、それにしか使われていないノード）を「登録済み」として、
// 同じ文書をLLMで抽出した結果と並べて比べる。正しいかどうかの判定はしない（人が見て判断する）。
// 何も登録・保存しない。本番のデータに触れずに比べたいときのために、プロジェクトの複製もここから行う。
// 比べ方は lib/llm-eval.ts を参照。

import { useEffect, useMemo, useRef, useState } from "react"
import { Copy, FileText, FlaskConical, Loader2, UploadCloud } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { TopBar } from "@/components/top-bar"
import { LabelChips } from "@/components/label-chip"
import { cn } from "@/lib/utils"
import { useProject } from "@/app/project-context"
import type { Label } from "@/lib/graph-types"
import type { EvalNodeRow, EvalRelRow, EvalResult } from "@/lib/llm-eval"
import type { Project } from "@/lib/types"

type View = "nodes" | "relationships" | "rejected"
type NodeKind = "both" | "registeredOnly" | "extractedOnly"
type NodeFilter = "all" | NodeKind | "labelDiff"
type RelFilter = "all" | EvalRelRow["kind"]

const pct = (a: number, b: number) => (b === 0 ? "—" : `${Math.round((a / b) * 1000) / 10}%`)

async function readError(res: Response, fallback: string): Promise<string> {
  try {
    return (await res.json())?.error ?? fallback
  } catch {
    return fallback
  }
}

const nodeKind = (r: EvalNodeRow): NodeKind =>
  r.registered && r.extracted ? "both" : r.registered ? "registeredOnly" : "extractedOnly"

const KIND: Record<EvalRelRow["kind"] | "labelDiff", { name: string; cls: string }> = {
  both: { name: "両方にある", cls: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-100" },
  labelDiff: { name: "ラベル違い", cls: "bg-amber-100 text-amber-900 dark:bg-amber-950/60 dark:text-amber-100" },
  typeDiff: { name: "タイプ違い", cls: "bg-amber-100 text-amber-900 dark:bg-amber-950/60 dark:text-amber-100" },
  registeredOnly: { name: "登録済みにだけ", cls: "bg-red-100 text-red-900 dark:bg-red-950/60 dark:text-red-100" },
  extractedOnly: { name: "抽出にだけ", cls: "bg-sky-100 text-sky-900 dark:bg-sky-950/60 dark:text-sky-100" },
}

function Badge({ name, cls }: { name: string; cls: string }) {
  return <span className={cn("whitespace-nowrap rounded px-1.5 py-0.5 text-xs font-medium", cls)}>{name}</span>
}

function Stat({ title, value, sub }: { title: string; value: string; sub: string }) {
  return (
    <div className="rounded-lg border border-border px-4 py-3">
      <div className="text-xs text-muted-foreground">{title}</div>
      <div className="mt-1 text-2xl font-semibold text-foreground">{value}</div>
      <div className="mt-0.5 text-xs text-muted-foreground">{sub}</div>
    </div>
  )
}

export function ExtractionEvalScreen({ active }: { active?: boolean }) {
  const { currentProject, refreshProjects, setCurrentProject } = useProject()
  const projectId = currentProject?.id

  const [labels, setLabels] = useState<Label[]>([])
  const [file, setFile] = useState<File | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<EvalResult | null>(null)
  const [view, setView] = useState<View>("nodes")
  const [nodeFilter, setNodeFilter] = useState<NodeFilter>("all")
  const [relFilter, setRelFilter] = useState<RelFilter>("all")

  const [showCopy, setShowCopy] = useState(false)
  const [copying, setCopying] = useState(false)
  const [copyError, setCopyError] = useState<string | null>(null)

  useEffect(() => {
    if (!active || !projectId) return
    fetch(`/api/labels?projectId=${projectId}`).then((r) => r.json()).then((d) => setLabels(Array.isArray(d) ? d : []))
  }, [active, projectId])
  useEffect(() => { setResult(null); setFile(null); setError(null) }, [projectId])

  const labelName = useMemo(() => {
    const m = new Map(labels.map((l) => [l.id, l.name]))
    return (id: string) => m.get(id) ?? "?"
  }, [labels])

  const isCopy = !!currentProject?.name.includes("検証用コピー")

  const handleCopy = async () => {
    if (!projectId) return
    setCopying(true); setCopyError(null)
    try {
      const res = await fetch(`/api/projects/${projectId}/duplicate`, { method: "POST" })
      if (!res.ok) { setCopyError(await readError(res, "複製できませんでした")); return }
      const data: { project: Project } = await res.json()
      await refreshProjects()
      setCurrentProject(data.project)
      setShowCopy(false)
    } finally {
      setCopying(false)
    }
  }

  const handleRun = async () => {
    if (!projectId || !file) return
    setRunning(true); setError(null); setResult(null)
    try {
      const form = new FormData()
      form.append("file", file)
      form.append("projectId", projectId)
      const res = await fetch("/api/evaluations", { method: "POST", body: form })
      if (!res.ok) { setError(await readError(res, "比較に失敗しました")); return }
      setResult(await res.json())
      setView("nodes"); setNodeFilter("all"); setRelFilter("all")
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setRunning(false)
    }
  }

  const nodeRows = (result?.nodes ?? []).filter((r) =>
    nodeFilter === "all" ? true
      : nodeFilter === "labelDiff" ? nodeKind(r) === "both" && !r.sameLabels
        : nodeKind(r) === nodeFilter)
  const relRows = (result?.relationships ?? []).filter((r) => relFilter === "all" || r.kind === relFilter)

  const thClass = "sticky top-0 z-10 bg-card px-3 py-2 text-left text-xs font-medium text-muted-foreground"
  const tdClass = "px-3 py-2 align-top text-sm"
  const filterBtn = (on: boolean) => cn(
    "rounded-md border px-2 py-1 text-xs",
    on ? "border-foreground bg-muted font-medium text-foreground" : "border-border text-muted-foreground hover:bg-muted",
  )
  const NodeName = ({ name, existing }: { name: string; existing: boolean }) => (
    <>{name}{existing && <span className="ml-1 text-xs text-muted-foreground">（既存）</span>}</>
  )

  return (
    <div className="flex h-full flex-col">
      <TopBar group="データ取り込み" title="抽出の精度検証（一時）" />
      {!currentProject ? (
        <p className="p-6 text-center text-sm text-muted-foreground">プロジェクトを選択してください</p>
      ) : (
        <div className="flex-1 space-y-6 overflow-auto p-6">
          <div className="space-y-1 text-sm text-muted-foreground">
            <p>
              出典が文書と同じ名前のリレーションシップと、それにしか使われていないノードを「登録済み」として、同じ文書をLLMで抽出した結果と並べて比べます。
            </p>
            <p>
              抽出のとき、登録済みにしたものはLLMから隠し、それ以外のノード・リレーションシップは既存データとして見せます（本番の抽出と同じ条件）。
              ほかの出典のリレーションシップにも使われているノードは、既存として見せます。何も登録しません。
            </p>
          </div>

          <Card>
            <CardHeader><CardTitle className="text-sm">比べるプロジェクト</CardTitle></CardHeader>
            <CardContent className="space-y-3 text-sm">
              <p>
                今のプロジェクト：<span className="font-medium text-foreground">{currentProject.name}</span>
                {!isCopy && <span className="ml-2 text-xs text-amber-600 dark:text-amber-400">検証用コピーではありません</span>}
              </p>
              <p className="text-xs text-muted-foreground">
                比べること自体は読むだけなので、本番のデータは変わりません。出典を直すなど、データに手を入れてから比べたいときは、検証用に複製してから複製のほうで行ってください。
              </p>
              <Button size="sm" variant="outline" className="gap-1.5 bg-transparent" onClick={() => setShowCopy(true)}>
                <Copy className="h-3.5 w-3.5" />このプロジェクトを検証用に複製する
              </Button>
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle className="text-sm">文書</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              <input ref={fileInputRef} type="file" accept=".txt,.pdf" className="hidden"
                onChange={(e) => { setFile(e.target.files?.[0] ?? null); e.target.value = "" }} />
              <div className="flex items-stretch gap-4">
                <div className="flex min-w-0 flex-1 flex-col items-center justify-center rounded-lg border-2 border-dashed border-border bg-muted/40 px-6 py-5 text-center"
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => { e.preventDefault(); setFile(e.dataTransfer.files?.[0] ?? null) }}>
                  <UploadCloud className="h-6 w-6 text-muted-foreground" />
                  <p className="mt-2 text-sm text-foreground">
                    {file ? <span className="inline-flex items-center gap-1.5 font-medium"><FileText className="h-4 w-4" />{file.name}</span>
                      : "手動抽出に使った文書をドラッグ＆ドロップ"}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">対応形式：PDF, TXT。ファイル名がリレーションシップの出典と同じもの（拡張子の有無は問いません）</p>
                  <Button size="sm" variant="outline" className="mt-3 bg-transparent" disabled={running}
                    onClick={() => fileInputRef.current?.click()}>ファイルを選択</Button>
                </div>
                <Button disabled={!file || running} onClick={handleRun}
                  className="h-auto w-48 shrink-0 gap-2 self-stretch whitespace-nowrap text-base font-semibold">
                  {running ? <><Loader2 className="h-5 w-5 animate-spin" />抽出中...</> : <><FlaskConical className="h-5 w-5" />抽出して比べる</>}
                </Button>
              </div>
              {running && <p className="text-xs text-muted-foreground">抽出しています。長い文書は数分かかります。</p>}
              {error && <p className="text-sm text-destructive">{error}</p>}
            </CardContent>
          </Card>

          {result && (
            <Card className="gap-0 py-0">
              <div className="border-b border-border px-5 py-3">
                <span className="text-base font-semibold text-foreground">比較結果</span>
                <span className="ml-3 text-sm text-muted-foreground">{result.sourceDocName}</span>
                <p className="mt-1 text-xs text-muted-foreground">
                  隠したもの：ノード {result.summary.hidden.nodes} 件・リレーションシップ {result.summary.hidden.relationships} 件
                  既存として見せたもの：ノード {result.summary.shown.nodes} 件・リレーションシップ {result.summary.shown.relationships} 件
                </p>
              </div>
              <div className="grid grid-cols-2 gap-3 px-5 py-4 md:grid-cols-5">
                <Stat title="ノード：登録済みのうち抽出にもある" value={pct(result.summary.nodes.both, result.summary.nodes.registered)}
                  sub={`${result.summary.nodes.registered} 件のうち ${result.summary.nodes.both} 件`} />
                <Stat title="ノード：抽出のうち登録済みにもある" value={pct(result.summary.nodes.both, result.summary.nodes.extracted)}
                  sub={`${result.summary.nodes.extracted} 件のうち ${result.summary.nodes.both} 件`} />
                <Stat title="ノード：両方にあるもののラベルが同じ" value={pct(result.summary.nodes.sameLabels, result.summary.nodes.both)}
                  sub={`${result.summary.nodes.both} 件のうち ${result.summary.nodes.sameLabels} 件`} />
                <Stat title="リレーションシップ：登録済みのうち抽出にもある" value={pct(result.summary.relationships.both, result.summary.relationships.registered)}
                  sub={`${result.summary.relationships.registered} 件のうち ${result.summary.relationships.both} 件（タイプ違い ${result.summary.relationships.typeDiff} 件は別）`} />
                <Stat title="リレーションシップ：抽出のうち登録済みにもある" value={pct(result.summary.relationships.both, result.summary.relationships.extracted)}
                  sub={`${result.summary.relationships.extracted} 件のうち ${result.summary.relationships.both} 件`} />
              </div>
              {result.notes.length > 0 && (
                <div className="border-t border-border px-5 py-2 text-xs text-muted-foreground">
                  {result.notes.map((n, i) => <p key={i}>{n}</p>)}
                </div>
              )}

              <div className="flex gap-1 border-y border-border px-3">
                {([["nodes", "ノード"], ["relationships", "リレーションシップ"], ["rejected", `チェックで外した候補（${result.rejected.length}）`]] as [View, string][]).map(([id, name]) => (
                  <button key={id} type="button" onClick={() => setView(id)}
                    className={cn("border-b-2 px-3 py-2 text-sm",
                      view === id ? "border-foreground font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground")}>
                    {name}
                  </button>
                ))}
              </div>

              <div className="px-5 py-3">
                {view === "nodes" && (
                  <>
                    <div className="mb-2 flex flex-wrap gap-1.5">
                      {([["all", "すべて"], ["both", "両方にある"], ["labelDiff", "両方にある（ラベル違い）"], ["registeredOnly", "登録済みにだけ"], ["extractedOnly", "抽出にだけ"]] as [NodeFilter, string][]).map(([id, name]) => (
                        <button key={id} type="button" className={filterBtn(nodeFilter === id)} onClick={() => setNodeFilter(id)}>{name}</button>
                      ))}
                    </div>
                    <table className="w-full border-collapse">
                      <thead>
                        <tr>
                          <th className={cn(thClass, "w-32")}>比較</th>
                          <th className={thClass}>登録済み</th>
                          <th className={thClass}>抽出（LLM）</th>
                        </tr>
                      </thead>
                      <tbody>
                        {nodeRows.map((r, i) => {
                          const k = nodeKind(r)
                          return (
                            <tr key={i} className="border-t border-border">
                              <td className={tdClass}>
                                <Badge {...(k === "both" && !r.sameLabels ? KIND.labelDiff : KIND[k])} />
                              </td>
                              <td className={tdClass}>
                                {r.registered ? (
                                  <>
                                    <LabelChips names={r.registered.labelIds.map(labelName)} />
                                    <span className="mt-1 block font-medium text-foreground">{r.registered.name}</span>
                                  </>
                                ) : <span className="text-xs text-muted-foreground">—</span>}
                              </td>
                              <td className={tdClass}>
                                {r.extracted ? (
                                  <>
                                    <LabelChips names={r.extracted.labelIds.map(labelName)} />
                                    {r.extracted.suggestedLabelIds.length > 0 && (
                                      <span className="mt-0.5 block text-xs text-amber-700 dark:text-amber-400">
                                        実績から足りないラベル：{r.extracted.suggestedLabelIds.map(labelName).join("・")}
                                      </span>
                                    )}
                                    <span className="mt-1 block font-medium text-foreground">{r.extracted.name}</span>
                                    {r.extracted.sourceText && r.extracted.sourceText !== r.extracted.name && (
                                      <span className="block text-xs text-muted-foreground">文書の表記：{r.extracted.sourceText}</span>
                                    )}
                                    {r.extracted.evidence && <span className="block text-xs text-muted-foreground">「{r.extracted.evidence}」</span>}
                                  </>
                                ) : <span className="text-xs text-muted-foreground">—</span>}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                    <p className="mt-2 text-xs text-muted-foreground">
                      ノードは名前（表記の正規化と別名）で突き合わせています。表記が違うと、同じものでも「登録済みにだけ」と「抽出にだけ」に分かれます。
                    </p>
                  </>
                )}

                {view === "relationships" && (
                  <>
                    <div className="mb-2 flex flex-wrap gap-1.5">
                      {([["all", "すべて"], ["both", "両方にある"], ["typeDiff", "タイプ違い"], ["registeredOnly", "登録済みにだけ"], ["extractedOnly", "抽出にだけ"]] as [RelFilter, string][]).map(([id, name]) => (
                        <button key={id} type="button" className={filterBtn(relFilter === id)} onClick={() => setRelFilter(id)}>{name}</button>
                      ))}
                    </div>
                    <table className="w-full border-collapse">
                      <thead>
                        <tr>
                          <th className={cn(thClass, "w-32")}>比較</th>
                          <th className={thClass}>始点ノード(A)</th>
                          <th className={thClass}>リレーションシップタイプ</th>
                          <th className={thClass}>終点ノード(B)</th>
                          <th className={thClass}>根拠</th>
                        </tr>
                      </thead>
                      <tbody>
                        {relRows.map((r, i) => (
                          <tr key={i} className="border-t border-border">
                            <td className={tdClass}><Badge {...KIND[r.kind]} /></td>
                            <td className={tdClass}><NodeName name={r.startName} existing={r.startIsExisting} /></td>
                            <td className={tdClass}>
                              {r.relTypeName}
                              {r.registeredTypeName && <span className="block text-xs text-muted-foreground">登録済みのタイプ：{r.registeredTypeName}</span>}
                            </td>
                            <td className={tdClass}><NodeName name={r.endName} existing={r.endIsExisting} /></td>
                            <td className={cn(tdClass, "text-xs text-muted-foreground")}>{r.evidence && `「${r.evidence}」`}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <p className="mt-2 text-xs text-muted-foreground">
                      「登録済みにだけ」の根拠は登録済みのもの、それ以外は抽出のものです。（既存）は、隠さずにLLMに見せたノードです。
                      始点・終点のノードが突き合わなかったリレーションシップは「抽出にだけ」になります。
                    </p>
                  </>
                )}

                {view === "rejected" && (
                  result.rejected.length === 0
                    ? <p className="py-6 text-center text-sm text-muted-foreground">チェックで外した候補はありません</p>
                    : (
                      <ul className="space-y-1 text-sm">
                        {result.rejected.map((r, i) => (
                          <li key={i}>
                            <span className="text-xs text-muted-foreground">［{r.kind}］</span>
                            <span className="text-foreground">{r.summary}</span>
                            <span className="text-xs text-muted-foreground">：{r.reason}</span>
                          </li>
                        ))}
                      </ul>
                    )
                )}
              </div>
            </Card>
          )}
        </div>
      )}

      <Dialog open={showCopy} onOpenChange={(o) => { if (!copying) setShowCopy(o) }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader><DialogTitle>検証用に複製</DialogTitle></DialogHeader>
          <p className="text-sm text-muted-foreground">
            「{currentProject?.name}」のラベル・リレーションシップタイプ・プロパティ定義・ノード・リレーションシップ・名寄せ辞書を、
            新しいプロジェクト「{currentProject?.name}（検証用コピー）」に写し、そちらに切り替えます。元のプロジェクトは変わりません。
          </p>
          {copyError && <p className="text-sm text-destructive">{copyError}</p>}
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowCopy(false)} disabled={copying}>キャンセル</Button>
            <Button onClick={handleCopy} disabled={copying} className="gap-1.5">
              {copying && <Loader2 className="h-4 w-4 animate-spin" />}複製する
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
