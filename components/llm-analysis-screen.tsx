"use client"

// LLMによる解析（AI活用）。文書を LLM に読ませ、スキーマ（ラベル・リレーションシップタイプ・
// プロパティ定義・成立条件の項目）とグラフデータ（ノード・リレーションシップ）の候補を出す。
// 抽出結果はチェック（lib/llm-check.ts）を通してから候補になる。チェックで外したものも理由つきで見せる。
//
// 候補は行ごとにアクションを1つ選び（最初は「見送り」）、タブ下の「○○のアクションを実行」でまとめて反映する。
// 押した瞬間に登録はしない。見送りのままの行は実行しても一覧に残る（あとで考え直せるように）。登録は各画面と同じ API を通すので、重複チェックや確認履歴も同じに働く。
// 登録する前に、候補は［修正］で直せる（components/llm-candidate-edit-dialog.tsx）。直した内容は解析結果に保存し、
// AI の元の案も残すので、見比べたり元に戻したりできる。
// 登録まわりの考え方は lib/llm-analysis.ts の先頭を参照。
//
// 解析には、その解析だけに使う「個別の指示」を付けられる（例：表のマトリクスの関係をどのタイプで表すか）。
// 解析した文書は、文書一覧の［LLMで再解析］で、抽出対象と個別の指示を選び直してもう一度解析できる
// （スキーマ候補を登録したあとにグラフデータを抽出し直す、など）。未処理の候補だけが置き換わる。
// 解析中・再解析中は［中断］で止められる。中断したものは保存しない。
// 既存ノード・既存リレーションシップに当たったものは、文書にあるプロパティの値を設定する提案として出す。

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { AlertTriangle, ArrowLeft, FileText, Loader2, MessageSquareText, Pencil, Sparkles, Square, Trash2, UploadCloud } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Textarea } from "@/components/ui/textarea"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { TopBar } from "@/components/top-bar"
import { LabelChip, LabelChips } from "@/components/label-chip"
import { cn } from "@/lib/utils"
import { normalizeName } from "@/lib/normalize"
import { appendJoined } from "@/lib/node-name-rule"
import { useProject } from "@/app/project-context"
import { useListOrder } from "@/components/use-list-order"
import type { GraphNode, Label, LabelPair, PropertyDef, RelationshipType } from "@/lib/graph-types"
import { CandidateEditDialog, type EditableCandidate } from "@/components/llm-candidate-edit-dialog"
import { formatCondition } from "@/lib/relation-conditions"
import {
  LLM_ANALYSIS_MODEL_LABEL, MAX_INSTRUCTION_CHARS, isPropertyProposal, relTypeNameIssue,
  type ConditionSlotCandidate, type Extraction, type ExtractionSummary, type LabelCandidate, type LabelRef,
  type NodeCandidate, type NodeRef, type PropertyCandidate, type RelTypeCandidate, type RelTypeRef,
  type RelationshipCandidate,
} from "@/lib/llm-analysis-types"

type Tab = "labels" | "relTypes" | "properties" | "conditionSlots" | "nodes" | "relationships"
const TABS: { id: Tab; name: string; target: "schema" | "graph" }[] = [
  { id: "labels", name: "ラベル", target: "schema" },
  { id: "relTypes", name: "リレーションシップタイプ", target: "schema" },
  { id: "properties", name: "プロパティ定義", target: "schema" },
  { id: "conditionSlots", name: "成立条件の項目", target: "schema" },
  { id: "nodes", name: "ノード", target: "graph" },
  { id: "relationships", name: "リレーションシップ", target: "graph" },
]
type AnyCandidate =
  | LabelCandidate | RelTypeCandidate | PropertyCandidate | ConditionSlotCandidate | NodeCandidate | RelationshipCandidate
// その文書で行った抽出のタブだけを出す（0件のタブが「抽出して0件」か「抽出していない」か分からなくならないように）
// プロパティ定義・成立条件の項目は、それを抽出するようになる前の解析結果には無いので出さない
const tabsOf = (e: Extraction) => TABS.filter((t) => e.targets[t.target] && e[t.id] !== undefined)

// 行ごとに選べるアクション。先頭の「見送り」が既定。
type ActionOption = { id: string; name: string }
const SKIP: ActionOption = { id: "skip", name: "見送り" }

type Update = { id: string; outcome: string; resultLabelId?: string; resultRelTypeId?: string; resultNodeId?: string }

// 解析の中断（サーバは中断したとき 499 を返す）
const ABORTED_STATUS = 499
const ABORTED_MESSAGE = "解析を中断しました。結果は保存していません。"
const isAbortError = (err: unknown) => err instanceof DOMException && err.name === "AbortError"
const INSTRUCTION_PLACEHOLDER =
  "例：品質表のマトリクス（要求品質×品質特性）で○・△が付いている組は、リレーションシップタイプ「AはBで担保される」で表してください。"

async function readError(res: Response, fallback: string): Promise<string> {
  try {
    const data = await res.json()
    return data?.error ?? fallback
  } catch {
    return fallback
  }
}

export function LlmAnalysisScreen({ active }: { active?: boolean }) {
  const { currentProject, loading: projectLoading } = useProject()
  const projectId = currentProject?.id

  // ─── 一覧と解析フォーム ───
  const [list, setList] = useState<ExtractionSummary[]>([])
  const [listLoading, setListLoading] = useState(true)
  const [useSchema, setUseSchema] = useState(true)
  const [useGraph, setUseGraph] = useState(false)
  const [file, setFile] = useState<File | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [analyzing, setAnalyzing] = useState(false)
  const [analyzeError, setAnalyzeError] = useState<string | null>(null)
  const [analyzeInfo, setAnalyzeInfo] = useState<string | null>(null)
  // この解析だけに使う個別の指示
  const [instruction, setInstruction] = useState("")
  // 実行中の解析（グラフデータ抽出のやり直しを含む）の中断用。同時に動くのは1つだけ
  const runRef = useRef<{ controller: AbortController; runId: string } | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<ExtractionSummary | null>(null)
  const [deleting, setDeleting] = useState(false)

  // ─── 開いている解析結果 ───
  const [current, setCurrent] = useState<Extraction | null>(null)
  const [opening, setOpening] = useState(false)
  const [tab, setTab] = useState<Tab>("labels")
  const [actions, setActions] = useState<Record<string, string>>({})
  // 表の中で名前を打ち直している途中のもの（候補 id → 名前）。欄を離れたら解析結果に保存する
  const [nameEdits, setNameEdits] = useState<Record<string, string>>({})
  // ［修正］で開いている候補
  const [editing, setEditing] = useState<{ kind: Tab; id: string } | null>(null)
  // ノード候補で、実績から足りないとわかったラベルを付けないことにしたもの（既定は付ける）
  const [skipSuggested, setSkipSuggested] = useState<Record<string, boolean>>({})
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  const [showDone, setShowDone] = useState(false)
  const [executing, setExecuting] = useState(false)
  // 文書一覧の［LLMで再解析］。ダイアログで抽出対象と個別の指示を選び直す
  const [reanalyzeDialog, setReanalyzeDialog] = useState<
    { target: ExtractionSummary; schema: boolean; graph: boolean; instruction: string } | null
  >(null)
  const [reanalyzing, setReanalyzing] = useState<ExtractionSummary | null>(null)
  // 再解析が終わったときに、どの解析結果を開いているか（終わるまでに画面を移っていることがある）
  const currentIdRef = useRef<string | null>(null)
  const [reanalyzeError, setReanalyzeError] = useState<string | null>(null)
  const [reanalyzeInfo, setReanalyzeInfo] = useState<string | null>(null)
  const [detailError, setDetailError] = useState<string | null>(null)

  // ─── 照合に使う既存データ ───
  const [labels, setLabels] = useState<Label[]>([])
  const [relTypes, setRelTypes] = useState<RelationshipType[]>([])
  const [nodes, setNodes] = useState<GraphNode[]>([])
  const [propertyDefs, setPropertyDefs] = useState<PropertyDef[]>([])

  const fetchList = useCallback(async () => {
    if (!projectId) return
    setListLoading(true)
    try {
      const res = await fetch(`/api/extractions?projectId=${projectId}`)
      const data = await res.json()
      setList(Array.isArray(data) ? data : [])
    } finally {
      setListLoading(false)
    }
  }, [projectId])

  const fetchExisting = useCallback(async () => {
    if (!projectId) return
    const [l, t, n, p] = await Promise.all([
      fetch(`/api/labels?projectId=${projectId}`).then((r) => r.json()),
      fetch(`/api/relationship-types?projectId=${projectId}`).then((r) => r.json()),
      fetch(`/api/nodes?projectId=${projectId}`).then((r) => r.json()),
      fetch(`/api/properties?projectId=${projectId}`).then((r) => r.json()),
    ])
    setLabels(Array.isArray(l) ? l : [])
    setRelTypes(Array.isArray(t) ? t : [])
    setNodes(Array.isArray(n) ? n : [])
    setPropertyDefs(Array.isArray(p) ? p : [])
  }, [projectId])

  useEffect(() => {
    if (projectLoading) return
    setList([]); setCurrent(null); setFile(null); setAnalyzeError(null); setAnalyzeInfo(null); setInstruction("")
  }, [projectId, projectLoading])

  useEffect(() => {
    if (active && projectId) { fetchList(); fetchExisting() }
  }, [active, projectId, fetchList, fetchExisting])

  useEffect(() => { currentIdRef.current = current?.id ?? null }, [current])

  const resetDetailState = () => {
    setActions({}); setNameEdits({}); setEditing(null); setSkipSuggested({}); setRowErrors({}); setDetailError(null); setShowDone(false)
  }

  const openExtraction = async (id: string) => {
    setOpening(true)
    try {
      const res = await fetch(`/api/extractions/${id}`)
      if (!res.ok) { setAnalyzeError(await readError(res, "解析結果を開けませんでした")); return }
      const data: Extraction = await res.json()
      resetDetailState()
      setCurrent(data)
      setTab(firstTab(data))
      setUseSchema(data.targets.schema); setUseGraph(data.targets.graph); setFile(null)
    } finally {
      setOpening(false)
    }
  }

  const instructionTooLong = instruction.trim().length > MAX_INSTRUCTION_CHARS
  const canAnalyze = (useSchema || useGraph) && !!file && !analyzing && !reanalyzing && !instructionTooLong

  // 解析1回分の中断の用意。runId はサーバに中断の印を付けてもらうときに使う
  const startRun = () => {
    const run = { controller: new AbortController(), runId: crypto.randomUUID() }
    runRef.current = run
    return run
  }
  const endRun = (run: { runId: string }) => {
    if (runRef.current?.runId === run.runId) runRef.current = null
    setCancelling(false)
  }
  // ［中断］。要求を打ち切り、サーバにも中断の印を付けてもらう（要求の打ち切りがサーバに伝わらない環境でも止まるように）
  const handleCancel = () => {
    const run = runRef.current
    if (!run || !projectId) return
    setCancelling(true)
    run.controller.abort()
    fetch("/api/extractions/cancel", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId, runId: run.runId }),
    }).catch(() => { /* 印を付けられなくても、画面側は止めてある */ })
  }

  const handleAnalyze = async () => {
    if (!projectId || !file || !(useSchema || useGraph)) return
    setAnalyzing(true)
    setAnalyzeError(null)
    setAnalyzeInfo(null)
    const run = startRun()
    try {
      const form = new FormData()
      form.append("file", file)
      form.append("projectId", projectId)
      form.append("schema", String(useSchema))
      form.append("graph", String(useGraph))
      form.append("instruction", instruction.trim())
      form.append("runId", run.runId)
      const res = await fetch("/api/extractions", { method: "POST", body: form, signal: run.controller.signal })
      if (res.status === ABORTED_STATUS) { setAnalyzeInfo(ABORTED_MESSAGE); return }
      if (!res.ok) { setAnalyzeError(await readError(res, "解析に失敗しました")); return }
      const data: Extraction = await res.json()
      resetDetailState()
      setCurrent(data)
      setTab(firstTab(data))
      fetchList()
    } catch (err) {
      if (isAbortError(err)) setAnalyzeInfo(ABORTED_MESSAGE)
      else setAnalyzeError(err instanceof Error ? err.message : String(err))
    } finally {
      endRun(run)
      setAnalyzing(false)
    }
  }

  const handleDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      await fetch(`/api/extractions/${deleteTarget.id}`, { method: "DELETE" })
      setDeleteTarget(null)
      fetchList()
    } finally {
      setDeleting(false)
    }
  }

  // ─── 名前の引き当て ───
  const labelById = useMemo(() => new Map(labels.map((l) => [l.id, l])), [labels])
  const typeById = useMemo(() => new Map(relTypes.map((t) => [t.id, t])), [relTypes])
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes])
  const labelCandById = useMemo(() => new Map((current?.labels ?? []).map((c) => [c.id, c])), [current])
  const nodeCandById = useMemo(() => new Map((current?.nodes ?? []).map((c) => [c.id, c])), [current])
  const relTypeCandById = useMemo(() => new Map((current?.relTypes ?? []).map((c) => [c.id, c])), [current])
  const labelName = (id: string) => labelById.get(id)?.name ?? "（削除済み）"

  // タイプ候補を参照する付け先。実行済みなら、その結果のタイプを指す
  const resolveRelTypeRef = (ref: RelTypeRef | null): { id: string | null; name: string; pendingCand?: RelTypeCandidate } => {
    if (!ref) return { id: null, name: "" }
    if (ref.kind === "relType") return { id: ref.id, name: typeById.get(ref.id)?.name ?? "（削除済み）" }
    const cand = relTypeCandById.get(ref.id)
    if (!cand) return { id: null, name: "（候補が見つかりません）" }
    if (cand.resultRelTypeId) return { id: cand.resultRelTypeId, name: typeById.get(cand.resultRelTypeId)?.name ?? cand.name }
    return { id: null, name: cand.name, pendingCand: cand }
  }

  // ラベル候補を参照する始点・終点。実行済みなら、その結果のラベルを指す
  const resolveLabelRef = (ref: LabelRef | null): { id: string | null; name: string; pendingCand?: LabelCandidate } => {
    if (!ref) return { id: null, name: "" }
    if (ref.kind === "label") return { id: ref.id, name: labelName(ref.id) }
    const cand = labelCandById.get(ref.id)
    if (!cand) return { id: null, name: "（候補が見つかりません）" }
    if (cand.resultLabelId) return { id: cand.resultLabelId, name: labelName(cand.resultLabelId) }
    return { id: null, name: cand.name, pendingCand: cand }
  }
  const resolveNodeRef = (ref: NodeRef): { id: string | null; name: string; labelIds: string[]; pendingCand?: NodeCandidate } => {
    if (ref.kind === "node") {
      const n = nodeById.get(ref.id)
      return { id: ref.id, name: n?.name ?? "（削除済み）", labelIds: n?.labelIds ?? [] }
    }
    const cand = nodeCandById.get(ref.id)
    if (!cand) return { id: null, name: "（候補が見つかりません）", labelIds: [] }
    if (cand.resultNodeId) {
      const n = nodeById.get(cand.resultNodeId)
      return { id: cand.resultNodeId, name: n?.name ?? cand.name, labelIds: n?.labelIds ?? cand.labelIds }
    }
    return { id: null, name: cand.name, labelIds: candLabelIds(cand), pendingCand: cand }
  }
  // ノード候補を登録するときのラベル。実績から足りないとわかったラベルは、外すと決めていなければ足す
  const candLabelIds = (c: NodeCandidate) =>
    skipSuggested[c.id] ? c.labelIds : [...new Set([...c.labelIds, ...(c.suggestedLabelIds ?? [])])]

  const sourceOf = (c: RelTypeCandidate) => c.source
  const targetOf = (c: RelTypeCandidate) => c.target

  // ─── 候補の修正（解析結果に保存する。失敗したらエラーの文言を返す） ───
  const saveEdit = async (kind: Tab, id: string, fields: Record<string, unknown>): Promise<string | null> => {
    if (!current) return "解析結果が開かれていません"
    const res = await fetch(`/api/extractions/${current.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ edit: { kind, id, fields } }),
    })
    if (!res.ok) return await readError(res, "修正を保存できませんでした")
    setCurrent(await res.json())
    return null
  }
  const revertEdit = async (kind: Tab, id: string): Promise<string | null> => {
    if (!current) return "解析結果が開かれていません"
    const res = await fetch(`/api/extractions/${current.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ revert: { kind, id } }),
    })
    if (!res.ok) return await readError(res, "元に戻せませんでした")
    setCurrent(await res.json())
    return null
  }
  // 表の中で打ち直した名前を保存する（欄を離れたとき）
  const commitName = async (c: { id: string; name: string }) => {
    const draft = nameEdits[c.id]
    if (draft === undefined) return
    if (draft.trim() && draft.trim() !== c.name) {
      const err = await saveEdit(tab, c.id, { name: draft.trim() })
      if (err) { setRowErrors((prev) => ({ ...prev, [c.id]: err })); return }
    }
    setNameEdits((prev) => { const next = { ...prev }; delete next[c.id]; return next })
  }

  // 同じ名前（正規化して一致）の既存タイプ。あれば、その候補は既存タイプへのペア追加の候補
  const sameNameType = (c: RelTypeCandidate): RelationshipType | null =>
    relTypes.find((t) => normalizeName(t.name) === normalizeName(nameOf(c))) ?? null

  const actionOptions = (kind: Tab, c: AnyCandidate): ActionOption[] => {
    if (kind === "properties") return [SKIP, { id: "new", name: "プロパティ登録" }]
    if (kind === "conditionSlots") return [SKIP, { id: "add", name: "項目を追加" }]
    if (kind === "labels") {
      const l = c as LabelCandidate
      return [SKIP, ...(l.similarLabelId && labelById.has(l.similarLabelId) ? [{ id: "synonym", name: "同義語登録" }] : []), { id: "new", name: "新規ラベル登録" }]
    }
    if (kind === "relTypes") {
      const t = c as RelTypeCandidate
      // 同じ名前のタイプが既にある候補は、そのタイプに無い始点・終点のペアを見つけたもの。
      // 新規タイプとしては作れない（同じ名前のタイプは2つ作らない）ので、ペア追加だけを出す
      if (sameNameType(t)) return [SKIP, { id: "addPair", name: "既存タイプにペア追加" }]
      return [SKIP, { id: "new", name: "新規タイプ登録" }, ...(t.similarTypeId && typeById.has(t.similarTypeId) ? [{ id: "addPair", name: "既存タイプにペア追加" }] : [])]
    }
    if (kind === "nodes") {
      if ((c as NodeCandidate).existingNodeId) return [SKIP, { id: "setProps", name: "既存ノードにプロパティ設定" }]
      return [SKIP, { id: "new", name: "新規ノード登録" }]
    }
    if ((c as RelationshipCandidate).existingRelationshipId) return [SKIP, { id: "setProps", name: "既存にプロパティ設定" }]
    return [SKIP, { id: "register", name: "登録" }]
  }
  const actionOf = (id: string) => actions[id] ?? "skip"
  const nameOf = (c: { id: string; name: string }) => (nameEdits[c.id] ?? c.name).trim()

  const rowsOf = (kind: Tab) => {
    const all = (current?.[kind] ?? []) as AnyCandidate[]
    return showDone ? all : all.filter((c) => c.status === "pending")
  }
  const pendingOf = (kind: Tab) => ((current?.[kind] ?? []) as { status: string }[]).filter((c) => c.status === "pending").length

  // ─── アクション実行（今のタブの未処理の行すべて） ───
  const execute = async () => {
    if (!current || !projectId) return
    // 見送りのままの行は実行しない（一覧に残す）
    const rows = ((current[tab] ?? []) as { id: string; status: string }[])
      .filter((c) => c.status === "pending" && actionOf(c.id) !== "skip")
    if (rows.length === 0) return
    setExecuting(true)
    setDetailError(null)
    const updates: Update[] = []
    const errors: Record<string, string> = {}
    try {
      if (tab === "labels") await runLabels(rows as LabelCandidate[], updates, errors)
      if (tab === "relTypes") await runRelTypes(rows as RelTypeCandidate[], updates, errors)
      if (tab === "properties") await runProperties(rows as PropertyCandidate[], updates, errors)
      if (tab === "conditionSlots") await runConditionSlots(rows as ConditionSlotCandidate[], updates, errors)
      if (tab === "nodes") await runNodes(rows as NodeCandidate[], updates, errors)
      if (tab === "relationships") await runRelationships(rows as RelationshipCandidate[], updates, errors)

      if (updates.length > 0) {
        const res = await fetch(`/api/extractions/${current.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ [tab]: updates }),
        })
        if (res.ok) setCurrent(await res.json())
        else setDetailError(await readError(res, "結果を記録できませんでした"))
      }
      setRowErrors((prev) => {
        const next = { ...prev }
        for (const r of rows) delete next[r.id]
        return { ...next, ...errors }
      })
      if (Object.keys(errors).length > 0) {
        setDetailError(`${Object.keys(errors).length}件は登録できませんでした。行の赤い文字を確認してください。`)
      }
      await fetchExisting()
      fetchList()
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : String(err))
    } finally {
      setExecuting(false)
    }
  }

  // 同じラベルへの同義語追加が続いても上書きし合わないよう、1件ずつ順に実行する
  const runLabels = async (rows: LabelCandidate[], updates: Update[], errors: Record<string, string>) => {
    const latest = new Map(labels.map((l) => [l.id, l]))
    for (const c of rows) {
      const action = actionOf(c.id)
      if (action === "synonym" && c.similarLabelId) {
        const target = latest.get(c.similarLabelId)
        if (!target) { errors[c.id] = "同義語の行き先のラベルが見つかりません"; continue }
        const res = await fetch(`/api/labels/${target.id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ synonyms: [...(target.synonyms ?? []), nameOf(c)] }),
        })
        if (!res.ok) { errors[c.id] = await readError(res, "同義語を登録できませんでした"); continue }
        latest.set(target.id, await res.json())
        updates.push({ id: c.id, outcome: `「${target.name}」の同義語に登録`, resultLabelId: target.id })
        continue
      }
      const res = await fetch("/api/labels", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId, name: nameOf(c), nameEn: c.nameEn ?? "", description: c.description }),
      })
      if (!res.ok) { errors[c.id] = await readError(res, "ラベルを登録できませんでした"); continue }
      const created: Label = await res.json()
      latest.set(created.id, created)
      updates.push({ id: c.id, outcome: `新規ラベル「${created.name}」として登録`, resultLabelId: created.id })
    }
  }

  const runRelTypes = async (rows: RelTypeCandidate[], updates: Update[], errors: Record<string, string>) => {
    const latest = new Map(relTypes.map((t) => [t.id, t]))
    const addPairTo = async (type: RelationshipType, pair: LabelPair): Promise<string | null> => {
      const pairs = type.labelPairs ?? []
      if (pairs.some((p) => p.sourceLabelId === pair.sourceLabelId && p.targetLabelId === pair.targetLabelId)) return null
      const res = await fetch(`/api/relationship-types/${type.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ labelPairs: [...pairs, pair] }),
      })
      if (!res.ok) return await readError(res, "ペアを追加できませんでした")
      latest.set(type.id, await res.json())
      return null
    }
    for (const c of rows) {
      const action = actionOf(c.id)
      const src = resolveLabelRef(sourceOf(c))
      const tgt = resolveLabelRef(targetOf(c))
      if (src.pendingCand || tgt.pendingCand) {
        errors[c.id] = `ラベル候補「${nameOf((src.pendingCand ?? tgt.pendingCand)!)}」を先にラベルのタブで登録してください`
        continue
      }
      if (!src.id || !tgt.id) { errors[c.id] = "始点(A)と終点(B)のラベルを選んでください"; continue }
      const pair = { sourceLabelId: src.id, targetLabelId: tgt.id }
      // ペアを足す先：同じ名前の既存タイプがあればそれ、無ければ類似タイプ
      const addPairTargetId = sameNameType(c)?.id ?? c.similarTypeId
      if (action === "addPair" && addPairTargetId) {
        const type = latest.get(addPairTargetId)
        if (!type) { errors[c.id] = "ペアを足す先のタイプが見つかりません"; continue }
        const err = await addPairTo(type, pair)
        if (err) { errors[c.id] = err; continue }
        updates.push({ id: c.id, outcome: `「${type.name}」にペアを追加`, resultRelTypeId: type.id })
        continue
      }
      // 同じ名前のタイプをこの実行の中で先に作っていたら、そちらにペアを足す（同名タイプを2つ作らない）
      const sameName = [...latest.values()].find((t) => normalizeName(t.name) === normalizeName(nameOf(c)))
      if (sameName) {
        const err = await addPairTo(sameName, pair)
        if (err) { errors[c.id] = err; continue }
        updates.push({ id: c.id, outcome: `同じ名前の「${sameName.name}」にペアを追加`, resultRelTypeId: sameName.id })
        continue
      }
      const res = await fetch("/api/relationship-types", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId, name: nameOf(c), nameEn: c.nameEn ?? "", description: c.description, labelPairs: [pair] }),
      })
      if (!res.ok) { errors[c.id] = await readError(res, "タイプを登録できませんでした"); continue }
      const created: RelationshipType = await res.json()
      latest.set(created.id, created)
      updates.push({ id: c.id, outcome: `新規タイプ「${created.name}」として登録`, resultRelTypeId: created.id })
    }
  }

  // プロパティ定義の付け先（ラベルかタイプ。候補なら登録済みの結果）
  const resolvePropTarget = (c: PropertyCandidate): { id: string | null; name: string; pendingName?: string } => {
    if (!c.target) return { id: null, name: c.targetName }
    if (c.target.kind === "label") {
      const r = resolveLabelRef(c.target.ref)
      return { id: r.id, name: r.name || c.targetName, pendingName: r.pendingCand ? nameOf(r.pendingCand) : undefined }
    }
    const r = resolveRelTypeRef(c.target.ref)
    return { id: r.id, name: r.name || c.targetName, pendingName: r.pendingCand ? nameOf(r.pendingCand) : undefined }
  }

  const runProperties = async (rows: PropertyCandidate[], updates: Update[], errors: Record<string, string>) => {
    for (const c of rows) {
      const t = resolvePropTarget(c)
      if (t.pendingName) {
        errors[c.id] = `付け先の候補「${t.pendingName}」を先に${c.target?.kind === "label" ? "ラベル" : "リレーションシップタイプ"}のタブで登録してください`
        continue
      }
      if (!c.target || !t.id) { errors[c.id] = "付け先が見つかりません"; continue }
      const res = await fetch("/api/properties", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId, name: nameOf(c), description: c.description, dataType: c.dataType, required: c.required,
          targetType: c.target.kind, targetId: t.id,
        }),
      })
      if (!res.ok) { errors[c.id] = await readError(res, "プロパティを登録できませんでした"); continue }
      updates.push({ id: c.id, outcome: `「${t.name}」のプロパティとして登録` })
    }
  }

  // 同じタイプへの項目追加が続いても上書きし合わないよう、1件ずつ順に実行する
  const runConditionSlots = async (rows: ConditionSlotCandidate[], updates: Update[], errors: Record<string, string>) => {
    const latest = new Map(relTypes.map((t) => [t.id, t]))
    for (const c of rows) {
      const r = resolveRelTypeRef(c.relType)
      if (r.pendingCand) { errors[c.id] = `タイプ候補「${nameOf(r.pendingCand)}」を先にリレーションシップタイプのタブで登録してください`; continue }
      const type = r.id ? latest.get(r.id) : undefined
      if (!type) { errors[c.id] = "項目を足す先のタイプが見つかりません"; continue }
      const slots = type.conditions ?? []
      if (slots.some((s) => normalizeName(s.variable) === normalizeName(c.variable))) {
        updates.push({ id: c.id, outcome: `「${type.name}」に同じ項目がもうあったため追加せず` })
        continue
      }
      const slot = { id: crypto.randomUUID(), variable: c.variable, ...(c.unit ? { unit: c.unit } : {}), ...(c.description ? { description: c.description } : {}) }
      const res = await fetch(`/api/relationship-types/${type.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conditions: [...slots, slot] }),
      })
      if (!res.ok) { errors[c.id] = await readError(res, "成立条件の項目を追加できませんでした"); continue }
      latest.set(type.id, await res.json())
      updates.push({ id: c.id, outcome: `「${type.name}」の成立条件の項目に追加` })
    }
  }

  // 既存ノード・既存リレーションシップへのプロパティ設定。今の値に、提案の値を重ねて保存する（ほかのプロパティは変えない）。
  // appendKeys のプロパティ（ノード名の制約が入ったラベルのノード）は、上書きせず、実行する時点の値に「／」でつないで足す
  const setPropsOn = async (kind: "nodes" | "relationships", id: string, props: Record<string, string>, appendKeys: string[] = []) => {
    const cur = await fetch(`/api/${kind}/${id}`)
    if (!cur.ok) return { error: kind === "nodes" ? "既存ノードが見つかりません（削除された可能性があります）" : "既存のリレーションシップが見つかりません（削除された可能性があります）" }
    const target = await cur.json() as { name?: string; properties?: Record<string, string> }
    const res = await fetch(`/api/${kind}/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        properties: {
          ...(target.properties ?? {}),
          ...Object.fromEntries(Object.entries(props).map(([k, v]) =>
            [k, appendKeys.includes(k) ? appendJoined(target.properties?.[k], v) : v])),
        },
      }),
    })
    if (!res.ok) return { error: await readError(res, "プロパティを設定できませんでした") }
    return { saved: await res.json() as { name?: string } }
  }

  const runNodes = async (rows: NodeCandidate[], updates: Update[], errors: Record<string, string>) => {
    for (const c of rows) {
      if (c.existingNodeId) {
        const r = await setPropsOn("nodes", c.existingNodeId, c.properties, c.appendKeys)
        if (r.error) { errors[c.id] = r.error; continue }
        updates.push({ id: c.id, outcome: `既存ノード「${r.saved?.name ?? c.name}」にプロパティを設定`, resultNodeId: c.existingNodeId })
        continue
      }
      const res = await fetch("/api/nodes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId, name: nameOf(c), labelIds: candLabelIds(c),
          properties: Object.keys(c.properties).length ? c.properties : undefined,
          // 「出典を記録する」ラベルが付くノードだけ、サーバ側でこの文書を出典に足す
          sourceDocName: current?.sourceDocName,
        }),
      })
      if (!res.ok) { errors[c.id] = await readError(res, "ノードを登録できませんでした"); continue }
      const created: GraphNode = await res.json()
      updates.push({ id: c.id, outcome: `新規ノード「${created.name}」として登録`, resultNodeId: created.id })
    }
  }

  const runRelationships = async (rows: RelationshipCandidate[], updates: Update[], errors: Record<string, string>) => {
    for (const c of rows) {
      if (c.existingRelationshipId) {
        const r = await setPropsOn("relationships", c.existingRelationshipId, c.properties ?? {})
        if (r.error) { errors[c.id] = r.error; continue }
        updates.push({ id: c.id, outcome: "既存のリレーションシップにプロパティを設定" })
        continue
      }
      const s = resolveNodeRef(c.start)
      const e = resolveNodeRef(c.end)
      if (s.pendingCand || e.pendingCand) {
        errors[c.id] = `ノード候補「${nameOf((s.pendingCand ?? e.pendingCand)!)}」を先にノードのタブで登録してください`
        continue
      }
      if (!s.id || !e.id) { errors[c.id] = "始点・終点のノードが見つかりません"; continue }
      // ラベルペアに合わないものは登録しない。ノードのラベルを直せば、もう一度実行できる
      if (pairMismatch(c)) {
        errors[c.id] = "始点・終点のノードのラベルが、タイプのラベルペアに合いません。ノード管理でラベルを直してから実行してください"
        continue
      }
      const res = await fetch("/api/relationships", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId, startNodeId: s.id, relTypeId: c.relTypeId, endNodeId: e.id,
          evidence: c.evidence, sourceDocName: current?.sourceDocName,
          properties: c.properties && Object.keys(c.properties).length ? c.properties : undefined,
          conditionSets: c.conditionSets ?? [],
        }),
      })
      if (!res.ok) { errors[c.id] = await readError(res, "リレーションシップを登録できませんでした"); continue }
      updates.push({ id: c.id, outcome: "登録" })
    }
  }

  // ［LLMで再解析］。抽出対象は、スキーマを抽出済みならグラフデータ、まだならスキーマを初めに選んでおく
  // （設計→抽出の順。スキーマ候補を登録したあとにグラフデータを抽出し直すのがいちばん多い使い方のため）。
  // 個別の指示は前回のものを初期値にする
  const openReanalyze = (target: ExtractionSummary) => {
    setReanalyzeError(null); setReanalyzeInfo(null)
    setReanalyzeDialog({
      target, schema: !target.targets.schema, graph: target.targets.schema, instruction: target.instruction ?? "",
    })
  }

  const handleReanalyze = async () => {
    const d = reanalyzeDialog
    if (!d || !projectId) return
    setReanalyzeDialog(null)
    setReanalyzing(d.target)
    setReanalyzeError(null); setReanalyzeInfo(null)
    const run = startRun()
    try {
      const res = await fetch(`/api/extractions/${d.target.id}/reanalyze`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ schema: d.schema, graph: d.graph, instruction: d.instruction.trim(), runId: run.runId }),
        signal: run.controller.signal,
      })
      if (res.status === ABORTED_STATUS) { setReanalyzeInfo(`${ABORTED_MESSAGE}これまでの候補はそのまま残っています。`); return }
      if (!res.ok) { setReanalyzeError(await readError(res, "再解析に失敗しました")); return }
      const data: Extraction = await res.json()
      // 終わったら、その解析結果を開く（ほかの解析結果を見ているときは、そのままにする）
      const openId = currentIdRef.current
      if (!openId || openId === data.id) {
        resetDetailState()
        setCurrent(data)
        setTab(firstTab(data))
      }
      fetchList()
    } catch (err) {
      if (isAbortError(err)) setReanalyzeInfo(`${ABORTED_MESSAGE}これまでの候補はそのまま残っています。`)
      else setReanalyzeError(err instanceof Error ? err.message : String(err))
    } finally {
      endRun(run)
      setReanalyzing(null)
    }
  }

  // ［中断］ボタン（解析中・再解析中に出す）
  const CancelButton = ({ className }: { className?: string }) => (
    <Button size="sm" variant="outline" className={cn("h-7 gap-1.5 bg-transparent", className)} onClick={handleCancel} disabled={cancelling}>
      {cancelling ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Square className="h-3 w-3 fill-current" />}
      中断
    </Button>
  )

  // ─── 表示部品 ───
  const ActionSelect = ({ kind, c }: { kind: Tab; c: { id: string; status: string; outcome?: string; original?: Record<string, unknown> } }) => {
    const edited = !!c.original && Object.keys(c.original).length > 0
    if (c.status === "done") {
      return (
        <span className="text-xs text-muted-foreground">
          {c.outcome}{edited && <span className="ml-1 text-sky-700 dark:text-sky-400">（修正して登録）</span>}
        </span>
      )
    }
    const options = actionOptions(kind, c as never)
    const selected = actionOf(c.id)
    return (
      <div className="space-y-1.5">
      <div className="inline-flex overflow-hidden rounded-md border border-border" role="radiogroup">
        {options.map((o) => (
          <button key={o.id} type="button" role="radio" aria-checked={selected === o.id}
            className={cn(
              "whitespace-nowrap border-l border-border px-2 py-1 text-xs transition-colors first:border-l-0",
              selected !== o.id ? "text-muted-foreground hover:bg-muted"
                : o.id === "skip" ? "bg-muted font-medium text-foreground"
                  : "bg-emerald-100 font-medium text-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-100",
            )}
            disabled={executing}
            onClick={() => setActions((prev) => ({ ...prev, [c.id]: o.id }))}>
            {o.name}
          </button>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="outline" className="h-6 gap-1 bg-transparent px-2 text-xs"
          disabled={executing} onClick={() => setEditing({ kind, id: c.id })}>
          <Pencil className="h-3 w-3" />修正
        </Button>
        {edited && (
          <span className="rounded-full border border-sky-300 bg-sky-50 px-1.5 py-0.5 text-[10px] text-sky-800 dark:border-sky-800 dark:bg-sky-950/40 dark:text-sky-200">
            修正済み
          </span>
        )}
      </div>
      </div>
    )
  }

  // 候補名。新規登録を選んでいるときは、名前を変えてから登録できる
  const NameCell = ({ c }: { c: { id: string; name: string; status: string } }) => {
    if (c.status === "pending" && actionOf(c.id) === "new") {
      return (
        <input
          className="h-8 w-full rounded-md border border-emerald-400 bg-background px-2 text-sm font-medium text-foreground"
          value={nameEdits[c.id] ?? c.name}
          disabled={executing}
          aria-label="登録する名前"
          onChange={(e) => setNameEdits((prev) => ({ ...prev, [c.id]: e.target.value }))}
          onBlur={() => commitName(c)}
        />
      )
    }
    return <span className="font-medium text-foreground">{c.name}</span>
  }
  // アクションに見送り以外を選んだ行は色を変える（実行ボタンと同じ色の薄いもの）
  const rowClass = (c: { id: string; status: string }) => cn(
    "border-t border-border transition-colors",
    c.status === "done" && "opacity-60",
    c.status === "pending" && actionOf(c.id) !== "skip" && "bg-emerald-50 dark:bg-emerald-950/30",
  )

  const NameEn = ({ value }: { value?: string }) =>
    value ? <span className="mt-0.5 block text-xs text-muted-foreground">英名：{value}</span> : null

  const Evidence = ({ text }: { text: string }) =>
    text ? <span className="mt-0.5 block text-xs text-muted-foreground">「{text}」</span> : null

  const RowError = ({ id }: { id: string }) =>
    rowErrors[id] ? <span className="mt-1 block text-xs text-red-600 dark:text-red-400">{rowErrors[id]}</span> : null

  const labelRefValue = (ref: LabelRef | null) => (ref ? `${ref.kind}:${ref.id}` : "")
  const parseLabelRef = (v: string): LabelRef | null => {
    if (!v) return null
    const [kind, id] = v.split(":")
    return kind === "label" ? { kind: "label", id } : { kind: "candidate", id }
  }
  // ラベルの選択肢はラベル管理と同じ並び
  const { ordered: orderedLabels } = useListOrder(labels, projectId, "class", active)
  // リレーションシップタイプの選択肢も、リレーションシップタイプ管理と同じ並び
  const { ordered: orderedTypes } = useListOrder(relTypes, projectId, "relation", active)
  // ［修正］で開いている候補（保存のたびに解析結果を読み直すので、毎回ここから引く）
  const editingCandidate = editing
    ? (((current?.[editing.kind] ?? []) as EditableCandidate[]).find((c) => c.id === editing.id && c.status === "pending") ?? null)
    : null
  const sortedLabels = useMemo(() => orderedLabels.filter((l) => !l.system), [orderedLabels])
  const pendingLabelCands = (current?.labels ?? []).filter((c) => c.status === "pending")

  const LabelRefSelect = ({ c, side }: { c: RelTypeCandidate; side: "source" | "target" }) => {
    const ref = side === "source" ? sourceOf(c) : targetOf(c)
    const resolved = resolveLabelRef(ref)
    // 実行済みのラベル候補は、結果のラベルとして選ばれた状態にする
    const value = ref?.kind === "candidate" && resolved.id ? `label:${resolved.id}` : labelRefValue(ref)
    if (c.status === "done") return <LabelChip name={resolved.name || "—"} />
    return (
      <div>
        <select
          className={cn(
            "h-8 w-full rounded-md border bg-background px-2 text-xs",
            !value ? "border-amber-400" : "border-border",
          )}
          value={value}
          disabled={executing}
          onChange={async (e) => {
            const err = await saveEdit("relTypes", c.id, { [side]: parseLabelRef(e.target.value) })
            if (err) setRowErrors((prev) => ({ ...prev, [c.id]: err }))
          }}>
          <option value="">（選んでください）</option>
          <optgroup label="既存ラベル">
            {sortedLabels.map((l) => <option key={l.id} value={`label:${l.id}`}>{l.name}</option>)}
          </optgroup>
          {pendingLabelCands.length > 0 && (
            <optgroup label="ラベル候補（未登録）">
              {pendingLabelCands.map((l) => <option key={l.id} value={`candidate:${l.id}`}>{nameOf(l)}（候補）</option>)}
            </optgroup>
          )}
        </select>
        {!value && <span className="mt-0.5 block text-xs text-muted-foreground">AIの案：{side === "source" ? c.sourceName : c.targetName}</span>}
        {resolved.pendingCand && <span className="mt-0.5 block text-xs text-amber-600 dark:text-amber-400">未登録のラベル候補</span>}
      </div>
    )
  }

  // 既存ノード・既存リレーションシップへのプロパティ設定の提案の印
  const ProposalBadge = () => (
    <span className="mb-1 inline-block rounded bg-sky-100 px-1.5 py-0.5 text-[11px] font-medium text-sky-800 dark:bg-sky-950 dark:text-sky-200">
      既存にプロパティ設定
    </span>
  )
  // プロパティの値。設定の提案では、今の値も並べる（上書きになるものは目立たせる）
  const PropValues = ({ props, current: cur, proposal, appendKeys = [] }: { props: Record<string, string>; current?: Record<string, string>; proposal: boolean; appendKeys?: string[] }) => (
    <>
      {Object.entries(props).map(([k, v]) => {
        const before = proposal ? (cur?.[k] ?? "") : ""
        // 「／」でつないで足すプロパティは、足したあとの値を出す
        const append = proposal && !!before && appendKeys.includes(k)
        return (
          <span key={k} className="mt-1 block text-xs text-muted-foreground">
            {k}：
            {proposal && (before
              ? <span className="text-amber-700 dark:text-amber-400">{before} → </span>
              : <span>（未設定）→ </span>)}
            <span className={cn(proposal && "font-medium text-foreground")}>{append ? appendJoined(before, v) : v}</span>
            {proposal && before && <span className="ml-1 text-amber-700 dark:text-amber-400">{append ? "（「／」でつないで追記）" : "（上書き）"}</span>}
          </span>
        )
      })}
    </>
  )

  const NodeRefCell = ({ r }: { r: NodeRef }) => {
    const n = resolveNodeRef(r)
    return (
      <div className="min-w-0">
        <LabelChips names={n.labelIds.map(labelName)} />
        <span className="mt-1 block font-medium text-foreground">{n.name}</span>
        {n.pendingCand && <span className="block text-xs text-amber-600 dark:text-amber-400">未登録のノード候補</span>}
      </div>
    )
  }

  const pairMismatch = (c: RelationshipCandidate) => {
    const type = typeById.get(c.relTypeId)
    if (!type) return false
    const s = resolveNodeRef(c.start).labelIds
    const e = resolveNodeRef(c.end).labelIds
    return !(type.labelPairs ?? []).some((p) => s.includes(p.sourceLabelId) && e.includes(p.targetLabelId))
  }

  const thClass = "sticky top-0 z-10 bg-card px-3 py-2 text-left text-xs font-medium text-muted-foreground"
  const tdClass = "px-3 py-2.5 align-top text-sm"

  const tabRows = current ? rowsOf(tab) : []
  const tabPending = current ? pendingOf(tab) : 0
  const tabRegisterCount = current
    ? ((current[tab] ?? []) as { id: string; status: string }[]).filter((c) => c.status === "pending" && actionOf(c.id) !== "skip").length
    : 0
  const tabName = TABS.find((t) => t.id === tab)?.name ?? ""
  // チェックで外した候補のうち、今のタブの種類のもの（RejectedCandidate.kind はタブ名と同じ呼び方）
  const tabRejectedKind = tabName
  const tabRejected = (current?.rejected ?? []).filter((r) => r.kind === tabRejectedKind)

  return (
    <div className="flex h-full flex-col">
      <TopBar group="データ取り込み" title="LLMによる解析" />

      {!currentProject ? (
        <p className="p-6 text-center text-sm text-muted-foreground">プロジェクトを選択してください</p>
      ) : (
        // ─── 解析フォーム（常に出す）と、その下に解析結果か、これまでに解析した文書 ───
        // ファイル指定と解析ボタンの作りは、オントロジー抽出（review-screen）に揃えている。
        <div className="flex-1 overflow-auto p-6">
          <div className="mb-6 flex items-start justify-between gap-4">
            <p className="text-sm text-muted-foreground">
              既存文書をLLMで解析して、スキーマ（ラベル／リレーションシップタイプ／プロパティ定義／成立条件の項目）とグラフデータ（ノード／リレーションシップ）の候補を抽出します。抽出したものは決まりと既存データでチェックし、外したものは理由つきで確認できます。
            </p>
            <div className="flex shrink-0 items-center gap-2">
              <span className="whitespace-nowrap text-sm font-medium text-foreground">解析AIモデル（LLM）</span>
              <span className="whitespace-nowrap rounded-md border border-border px-3 py-1.5 text-sm text-foreground">{LLM_ANALYSIS_MODEL_LABEL}</span>
            </div>
          </div>

          <div className="space-y-6">
            <Card>
              <CardHeader>
                <CardTitle className="text-sm">ファイル指定</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
                  <span className="font-medium text-foreground">抽出対象</span>
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={useSchema} onChange={(e) => setUseSchema(e.target.checked)} disabled={analyzing} />
                    スキーマ抽出
                  </label>
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={useGraph} onChange={(e) => setUseGraph(e.target.checked)} disabled={analyzing} />
                    グラフデータ抽出
                  </label>
                  {!(useSchema || useGraph) && (
                    <span className="text-xs text-amber-600 dark:text-amber-400">抽出対象を1つ以上選んでください</span>
                  )}
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="llm-instruction" className="text-sm font-medium text-foreground">
                    個別の指示<span className="ml-1.5 text-xs font-normal text-muted-foreground">（任意。この解析だけに使います）</span>
                  </label>
                  <Textarea id="llm-instruction" rows={3} value={instruction} disabled={analyzing}
                    placeholder={INSTRUCTION_PLACEHOLDER}
                    onChange={(e) => setInstruction(e.target.value)} />
                  <p className="text-xs text-muted-foreground">
                    文書のどの部分を、どのラベル・リレーションシップタイプ・プロパティで表すかを指定できます。グラフデータ抽出では、指定したタイプにプロパティ・成立条件の項目が定義されていれば、その値も提案します。登録済みでないラベル・タイプ・プロパティは、グラフデータ抽出では使えません（先にスキーマ抽出で候補にして登録してください）。
                  </p>
                  {instructionTooLong && (
                    <p className="text-xs text-destructive">個別の指示は{MAX_INSTRUCTION_CHARS.toLocaleString()}文字以下にしてください</p>
                  )}
                </div>

                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".txt,.pdf"
                  className="hidden"
                  onChange={(e) => { setFile(e.target.files?.[0] ?? null); e.target.value = "" }}
                />
                <div className="flex items-stretch gap-4">
                  {/* D&D エリア（可変・広め） */}
                  <div className="min-w-0 flex-1">
                    <div
                      className="flex h-full flex-col items-center justify-center rounded-lg border-2 border-dashed border-border bg-muted/40 px-6 py-6 text-center"
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={(e) => { e.preventDefault(); setFile(e.dataTransfer.files?.[0] ?? null) }}
                    >
                      <UploadCloud className="h-7 w-7 text-muted-foreground" />
                      <p className="mt-2 text-sm text-foreground">
                        {file
                          ? <span className="inline-flex items-center gap-1.5 font-medium"><FileText className="h-4 w-4" />{file.name}</span>
                          : "ここにファイルをドラッグ＆ドロップ"}
                      </p>
                      <p className="mt-1 text-xs text-muted-foreground">対応形式：PDF, TXT</p>
                      <Button size="sm" variant="outline" className="mt-3 bg-transparent"
                        disabled={analyzing}
                        onClick={() => fileInputRef.current?.click()}>
                        ファイルを選択
                      </Button>
                    </div>
                  </div>

                  {/* 解析ボタン（テキストが折り返さない幅で固定） */}
                  <Button
                    disabled={!canAnalyze}
                    className="h-auto w-48 shrink-0 gap-2 self-stretch whitespace-nowrap border-0 text-base font-semibold text-white shadow-lg transition-opacity hover:opacity-90 disabled:opacity-50"
                    style={{ background: "linear-gradient(135deg, #be185d 0%, #7e22ce 50%, #4c1d95 100%)" }}
                    onClick={handleAnalyze}
                  >
                    {analyzing
                      ? <><Loader2 className="h-5 w-5 animate-spin" />解析中...</>
                      : <><Sparkles className="h-5 w-5" />LLMで解析する</>}
                  </Button>
                </div>

                {analyzing && (
                  <div className="flex items-center gap-3">
                    <p className="text-xs text-muted-foreground">
                      {cancelling ? "中断しています…" : "解析中です。長い文書は数分かかります。"}
                    </p>
                    <CancelButton />
                  </div>
                )}
                {analyzeInfo && <p className="text-sm text-muted-foreground">{analyzeInfo}</p>}
                {analyzeError && <p className="text-sm text-destructive">{analyzeError}</p>}
              </CardContent>
            </Card>

            {(reanalyzing || reanalyzeInfo || reanalyzeError) && (
              <div className="flex flex-wrap items-center gap-3 rounded-lg border border-purple-200 bg-purple-50 px-4 py-2.5 text-sm dark:border-purple-900 dark:bg-purple-950/30">
                {reanalyzing ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin text-purple-700 dark:text-purple-300" />
                    <span className="text-foreground">
                      {cancelling ? "中断しています…" : `「${reanalyzing.sourceDocName}」を再解析しています。長い文書は数分かかります。`}
                    </span>
                    <CancelButton />
                  </>
                ) : reanalyzeError ? (
                  <span className="text-destructive">{reanalyzeError}</span>
                ) : (
                  <span className="text-muted-foreground">{reanalyzeInfo}</span>
                )}
              </div>
            )}

            {!current ? (
            <section className="space-y-2">
              <h2 className="text-sm font-semibold text-foreground">これまでに解析した文書</h2>
              {listLoading && list.length === 0 ? (
                <div className="flex h-20 items-center justify-center text-muted-foreground"><Loader2 className="h-5 w-5 animate-spin" /></div>
              ) : list.length === 0 ? (
                <p className="text-sm text-muted-foreground">まだありません</p>
              ) : (
                <table className="w-full border-collapse overflow-hidden rounded-lg border border-border text-sm">
                  <thead className="bg-muted/40 text-xs text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 text-left font-medium">文書名</th>
                      <th className="px-3 py-2 text-left font-medium">抽出対象</th>
                      <th className="px-3 py-2 text-left font-medium">解析日</th>
                      <th className="px-3 py-2 text-left font-medium">残っている候補</th>
                      <th className="w-44 px-3 py-2" />
                    </tr>
                  </thead>
                  <tbody>
                    {list.map((e) => (
                      <tr key={e.id} className="cursor-pointer border-t border-border hover:bg-muted/40"
                        onClick={() => { if (reanalyzing?.id !== e.id) openExtraction(e.id) }}>
                        <td className="px-3 py-2 font-medium text-foreground">{e.sourceDocName}</td>
                        <td className="px-3 py-2 text-xs text-muted-foreground">
                          {[e.targets.schema && "スキーマ", e.targets.graph && "グラフデータ"].filter(Boolean).join("・")}
                        </td>
                        <td className="px-3 py-2 text-xs text-muted-foreground">
                          {new Date(e.reanalyzedAt ?? e.createdAt).toLocaleString("ja-JP")}
                          {e.reanalyzedAt && <span className="ml-1">（再解析）</span>}
                        </td>
                        <td className="px-3 py-2">{e.pending}件</td>
                        <td className="px-3 py-2" onClick={(ev) => ev.stopPropagation()}>
                          <div className="flex items-center justify-end gap-1.5">
                            <Button size="sm"
                              className="h-7 gap-1.5 whitespace-nowrap border-0 px-2.5 text-xs font-semibold text-white shadow-sm transition-opacity hover:opacity-90 disabled:opacity-50"
                              style={{ background: "linear-gradient(135deg, #be185d 0%, #7e22ce 50%, #4c1d95 100%)" }}
                              disabled={!e.hasText || analyzing || !!reanalyzing}
                              title={e.hasText ? "抽出対象と個別の指示を選び直して、LLMでもう一度解析します" : "この解析結果には文書の本文が残っていないため、再解析できません（ファイルを指定して解析し直してください）"}
                              onClick={() => openReanalyze(e)}>
                              {reanalyzing?.id === e.id
                                ? <><Loader2 className="h-3.5 w-3.5 animate-spin" />再解析中...</>
                                : <><Sparkles className="h-3.5 w-3.5" />LLMで再解析</>}
                            </Button>
                            <Button size="sm" variant="ghost" className="h-7 w-7 p-0 text-muted-foreground"
                              aria-label={`${e.sourceDocName}の解析結果を削除`} disabled={reanalyzing?.id === e.id} onClick={() => setDeleteTarget(e)}>
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {opening && <p className="text-xs text-muted-foreground">開いています…</p>}
            </section>
            ) : (
            // ─── 解析結果 ───
            <Card className="gap-0 py-0">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3">
                <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
                  <span className="text-base font-semibold text-foreground">解析結果</span>
                  <span className="flex min-w-0 items-center gap-1.5 text-sm text-foreground">
                    <FileText className="h-4 w-4 shrink-0" /><span className="truncate">{current.sourceDocName}</span>
                  </span>
                  <span className="text-xs text-muted-foreground">
                    抽出対象：{[current.targets.schema && "スキーマ抽出", current.targets.graph && "グラフデータ抽出"].filter(Boolean).join("・")}
                  </span>
                  <span className="text-xs text-muted-foreground">利用モデル：{LLM_ANALYSIS_MODEL_LABEL}</span>
                </div>
                <div className="flex shrink-0 items-center gap-3">
                  <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} />
                    処理済みも表示
                  </label>
                  <Button size="sm" variant="ghost" className="h-8 gap-1 px-2" onClick={() => { setCurrent(null); fetchList() }}>
                    <ArrowLeft className="h-4 w-4" />文書一覧へ
                  </Button>
                </div>
              </div>

              {current.instruction && (
                <div className="flex items-start gap-2 border-b border-border px-5 py-2 text-xs">
                  <MessageSquareText className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="shrink-0 text-muted-foreground">個別の指示：</span>
                  <span className="whitespace-pre-wrap text-foreground">{current.instruction}</span>
                </div>
              )}

              <div className="flex gap-1 border-b border-border px-3">
                {tabsOf(current).map((t) => (
                  <button key={t.id} type="button"
                    className={cn(
                      "border-b-2 px-3 py-2 text-sm transition-colors",
                      tab === t.id ? "border-foreground font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
                    )}
                    onClick={() => { setTab(t.id); setDetailError(null) }}>
                    {t.name}<span className="ml-1.5 text-xs text-muted-foreground">{pendingOf(t.id)}</span>
                  </button>
                ))}
              </div>

              {(current.notes.length > 0 || tabRejected.length > 0) && (
                <div className="border-b border-border px-5 py-2 text-xs text-muted-foreground">
                  {current.notes.map((n, i) => <p key={i}>{n}</p>)}
                  {/* チェックで外した候補。抽出とチェックを分けているので、何をなぜ外したかを確かめられるようにする */}
                  {tabRejected.length > 0 && (
                    <details className="mt-1">
                      <summary className="cursor-pointer text-foreground">
                        チェックで外した{tabRejectedKind}の候補（{tabRejected.length}件）を見る
                      </summary>
                      <ul className="mt-1 space-y-0.5">
                        {tabRejected.map((r, i) => (
                          <li key={i}><span className="text-foreground">{r.summary}</span>：{r.reason}</li>
                        ))}
                      </ul>
                    </details>
                  )}
                </div>
              )}

              {(tab === "nodes" || tab === "relationships") && (
                <div className="mx-5 mt-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
                  グラフデータは登録済みのスキーマだけで抽出しています。スキーマ候補を登録したあと、文書一覧の［LLMで再解析］でグラフデータを抽出し直すと、新しいラベル・タイプを使った候補も出ます（未処理のノード・リレーションシップ候補は置き換わります）。
                  {current.targets.graph && " 既存ノード・既存のリレーションシップに当たったものは、文書にあるプロパティの値を設定する提案として出ます。"}
                </div>
              )}

              <div className="px-5 py-3">
                {tabRows.length === 0 ? (
                  <p className="py-10 text-center text-sm text-muted-foreground">
                    {pendingOf(tab) === 0 && ((current[tab] ?? []) as unknown[]).length > 0
                      ? "未処理の候補はありません"
                      : "この文書からは候補が見つかりませんでした"}
                  </p>
                ) : (
              <table className="w-full border-collapse">
                <thead>
                  {tab === "labels" && (
                    <tr>
                      <th className={thClass}>ラベル候補</th>
                      <th className={thClass}>既存類似ラベル</th>
                      <th className={cn(thClass, "w-80")}>アクション選択</th>
                    </tr>
                  )}
                  {tab === "relTypes" && (
                    <tr>
                      <th className={thClass}>リレーションシップタイプ候補</th>
                      <th className={cn(thClass, "w-44")}>始点(A)</th>
                      <th className={cn(thClass, "w-44")}>終点(B)</th>
                      <th className={thClass}>既存類似タイプ</th>
                      <th className={cn(thClass, "w-80")}>アクション選択</th>
                    </tr>
                  )}
                  {tab === "properties" && (
                    <tr>
                      <th className={thClass}>プロパティ定義候補</th>
                      <th className={cn(thClass, "w-32")}>データ型・必須</th>
                      <th className={thClass}>付け先</th>
                      <th className={cn(thClass, "w-56")}>アクション選択</th>
                    </tr>
                  )}
                  {tab === "conditionSlots" && (
                    <tr>
                      <th className={thClass}>成立条件の項目候補（対象データ）</th>
                      <th className={thClass}>リレーションシップタイプ</th>
                      <th className={cn(thClass, "w-56")}>アクション選択</th>
                    </tr>
                  )}
                  {tab === "nodes" && (
                    <tr>
                      <th className={thClass}>ノード候補</th>
                      <th className={thClass}>ラベル・プロパティ</th>
                      <th className={thClass}>既存類似ノード</th>
                      <th className={cn(thClass, "w-56")}>アクション選択</th>
                    </tr>
                  )}
                  {tab === "relationships" && (
                    <tr>
                      <th className={thClass}>始点ノード(A)</th>
                      <th className={thClass}>リレーションシップタイプ</th>
                      <th className={thClass}>終点ノード(B)</th>
                      <th className={thClass}>根拠</th>
                      <th className={cn(thClass, "w-40")}>アクション選択</th>
                    </tr>
                  )}
                </thead>
                <tbody>
                  {tab === "labels" && (tabRows as LabelCandidate[]).map((c) => (
                    <tr key={c.id} className={rowClass(c)}>
                      <td className={tdClass}>
                        {NameCell({ c })}
                        {NameEn({ value: c.nameEn })}
                        {c.description && <span className="mt-0.5 block text-xs text-muted-foreground">{c.description}</span>}
                        {Evidence({ text: c.evidence })}
                        {RowError({ id: c.id })}
                      </td>
                      <td className={tdClass}>
                        {c.similarLabelId && labelById.has(c.similarLabelId) ? (
                          <>
                            <LabelChip name={labelName(c.similarLabelId)} />
                            <span className="mt-1 block text-xs text-muted-foreground">{c.similarReason}</span>
                          </>
                        ) : <span className="text-xs text-muted-foreground">なし</span>}
                      </td>
                      <td className={tdClass}>{ActionSelect({ kind: "labels", c })}</td>
                    </tr>
                  ))}

                  {tab === "relTypes" && (tabRows as RelTypeCandidate[]).map((c) => (
                    <tr key={c.id} className={rowClass(c)}>
                      <td className={tdClass}>
                        {NameCell({ c })}
                        {c.status === "pending" && relTypeNameIssue(nameOf(c)) && (
                          <span className="mt-1 block text-xs text-amber-700 dark:text-amber-400">
                            名前の書き方が決まり（AはB＋を／に／で＋動詞）に合っていません：{relTypeNameIssue(nameOf(c))}
                          </span>
                        )}
                        {NameEn({ value: c.nameEn })}
                        {c.description && <span className="mt-0.5 block text-xs text-muted-foreground">{c.description}</span>}
                        {Evidence({ text: c.evidence })}
                        {RowError({ id: c.id })}
                      </td>
                      <td className={tdClass}>{LabelRefSelect({ c, side: "source" })}</td>
                      <td className={tdClass}>{LabelRefSelect({ c, side: "target" })}</td>
                      <td className={tdClass}>
                        {sameNameType(c) ? (
                          <>
                            <span className="text-sm text-foreground">{sameNameType(c)!.name}</span>
                            <span className="mt-0.5 block text-xs text-muted-foreground">
                              同じ名前の既存タイプです。この始点・終点のペアがまだ無いので、ペアを追加する候補です。
                            </span>
                            {(sameNameType(c)!.labelPairs ?? []).length > 0 && (
                              <span className="mt-1 block text-xs text-muted-foreground">
                                今あるペア：{(sameNameType(c)!.labelPairs ?? []).map((p) => `${labelName(p.sourceLabelId)}→${labelName(p.targetLabelId)}`).join("、")}
                              </span>
                            )}
                          </>
                        ) : c.similarTypeId && typeById.has(c.similarTypeId) ? (
                          <>
                            <span className="text-sm text-foreground">{typeById.get(c.similarTypeId)!.name}</span>
                            <span className="mt-0.5 block text-xs text-muted-foreground">{c.similarReason}</span>
                          </>
                        ) : <span className="text-xs text-muted-foreground">なし</span>}
                      </td>
                      <td className={tdClass}>{ActionSelect({ kind: "relTypes", c })}</td>
                    </tr>
                  ))}

                  {tab === "properties" && (tabRows as PropertyCandidate[]).map((c) => {
                    const t = resolvePropTarget(c)
                    return (
                      <tr key={c.id} className={rowClass(c)}>
                        <td className={tdClass}>
                          {NameCell({ c })}
                          {c.description && <span className="mt-0.5 block text-xs text-muted-foreground">{c.description}</span>}
                          {Evidence({ text: c.evidence })}
                          {RowError({ id: c.id })}
                        </td>
                        <td className={cn(tdClass, "text-xs text-muted-foreground")}>{c.dataType}・{c.required}</td>
                        <td className={tdClass}>
                          {c.target?.kind === "label"
                            ? <LabelChip name={t.name || "—"} />
                            : <span className="text-sm text-foreground">{t.name || "—"}</span>}
                          <span className="mt-0.5 block text-xs text-muted-foreground">
                            {c.target?.kind === "label" ? "ラベル" : "リレーションシップタイプ"}
                          </span>
                          {t.pendingName && <span className="block text-xs text-amber-600 dark:text-amber-400">未登録の候補</span>}
                        </td>
                        <td className={tdClass}>{ActionSelect({ kind: "properties", c })}</td>
                      </tr>
                    )
                  })}

                  {tab === "conditionSlots" && (tabRows as ConditionSlotCandidate[]).map((c) => {
                    const r = resolveRelTypeRef(c.relType)
                    return (
                      <tr key={c.id} className={rowClass(c)}>
                        <td className={tdClass}>
                          <span className="font-medium text-foreground">{c.variable}</span>
                          {c.unit && <span className="ml-1 text-xs text-muted-foreground">（単位：{c.unit}）</span>}
                          {c.description && <span className="mt-0.5 block text-xs text-muted-foreground">{c.description}</span>}
                          {Evidence({ text: c.evidence })}
                          {RowError({ id: c.id })}
                        </td>
                        <td className={tdClass}>
                          <span className="text-sm text-foreground">{r.name || c.relTypeName}</span>
                          {r.pendingCand && <span className="block text-xs text-amber-600 dark:text-amber-400">未登録のタイプ候補</span>}
                        </td>
                        <td className={tdClass}>{ActionSelect({ kind: "conditionSlots", c })}</td>
                      </tr>
                    )
                  })}

                  {tab === "nodes" && (tabRows as NodeCandidate[]).map((c) => (
                    <tr key={c.id} className={rowClass(c)}>
                      <td className={tdClass}>
                        {c.existingNodeId && <ProposalBadge />}
                        {NameCell({ c })}
                        {c.sourceText && normalizeName(c.sourceText) !== normalizeName(c.name) && (
                          <span className="mt-0.5 block text-xs text-muted-foreground">文書の表記：{c.sourceText}</span>
                        )}
                        {Evidence({ text: c.evidence })}
                        {RowError({ id: c.id })}
                      </td>
                      <td className={tdClass}>
                        <LabelChips names={(c.status === "pending" ? candLabelIds(c) : c.labelIds).map(labelName)} />
                        {c.status === "pending" && (c.suggestedLabelIds ?? []).length > 0 && (
                          <label className="mt-1 flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-400">
                            <input
                              type="checkbox"
                              className="mt-0.5"
                              checked={!skipSuggested[c.id]}
                              disabled={executing}
                              onChange={(e) => setSkipSuggested((prev) => ({ ...prev, [c.id]: !e.target.checked }))}
                            />
                            <span>
                              既存ノードの実績では {(c.suggestedLabelIds ?? []).map((id) => `「${labelName(id)}」`).join("")} も付いています。付けて登録する
                            </span>
                          </label>
                        )}
                        {PropValues({ props: c.properties, current: c.currentProperties, proposal: !!c.existingNodeId, appendKeys: c.appendKeys })}
                      </td>
                      <td className={tdClass}>
                        {c.existingNodeId ? (
                          <span className="text-xs text-muted-foreground">
                            既存ノードと同じ名前・同じラベルです。文書に書かれたプロパティの値を、このノードに設定する提案です
                          </span>
                        ) : c.similarNodeId && nodeById.has(c.similarNodeId) ? (
                          <>
                            <LabelChips names={(nodeById.get(c.similarNodeId)!.labelIds ?? []).map(labelName)} />
                            <span className="mt-1 block text-sm text-foreground">{nodeById.get(c.similarNodeId)!.name}</span>
                            <span className="block text-xs text-muted-foreground">{c.similarReason}</span>
                          </>
                        ) : <span className="text-xs text-muted-foreground">なし</span>}
                      </td>
                      <td className={tdClass}>{ActionSelect({ kind: "nodes", c })}</td>
                    </tr>
                  ))}

                  {tab === "relationships" && (tabRows as RelationshipCandidate[]).map((c) => (
                    <tr key={c.id} className={rowClass(c)}>
                      <td className={tdClass}>{NodeRefCell({ r: c.start })}</td>
                      <td className={tdClass}>
                        {c.existingRelationshipId && <ProposalBadge />}
                        <span className="text-foreground">{typeById.get(c.relTypeId)?.name ?? "（削除済み）"}</span>
                        {!c.existingRelationshipId && pairMismatch(c) && (
                          <span className="mt-1 flex items-center gap-1 text-xs text-amber-600 dark:text-amber-400">
                            <AlertTriangle className="h-3 w-3" />ラベルペアに合いません
                          </span>
                        )}
                        {PropValues({ props: c.properties ?? {}, current: c.currentProperties, proposal: !!c.existingRelationshipId })}
                        {(c.conditionSets ?? []).map((set, i) => {
                          const slots = typeById.get(c.relTypeId)?.conditions ?? []
                          const text = Object.entries(set)
                            .map(([slotId, v]) => formatCondition(slots.find((s) => s.id === slotId), v)).join(" かつ ")
                          return (
                            <span key={i} className="mt-1 block text-xs text-muted-foreground">
                              {i === 0 ? "成立条件：" : "または："}{text}
                            </span>
                          )
                        })}
                        {RowError({ id: c.id })}
                      </td>
                      <td className={tdClass}>{NodeRefCell({ r: c.end })}</td>
                      <td className={cn(tdClass, "text-xs text-muted-foreground")}>{c.evidence && `「${c.evidence}」`}</td>
                      <td className={tdClass}>{ActionSelect({ kind: "relationships", c })}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
              </div>

              <div className="sticky bottom-0 flex items-center justify-between gap-3 border-t border-border bg-card px-5 py-3">
                <span className="text-xs text-muted-foreground">
                  {detailError
                    ? <span className="text-red-600 dark:text-red-400">{detailError}</span>
                    : tabPending > 0 ? `${tabName}：登録するもの ${tabRegisterCount}件（見送りの ${tabPending - tabRegisterCount}件は残ります）` : ""}
                </span>
                <Button onClick={execute} disabled={executing || tabRegisterCount === 0}
                  className="gap-1.5 bg-emerald-600 text-white hover:bg-emerald-700 dark:bg-emerald-600 dark:hover:bg-emerald-700">
                  {executing && <Loader2 className="h-4 w-4 animate-spin" />}{tabName}のアクションを実行
                </Button>
              </div>
            </Card>
            )}
          </div>
        </div>
      )}

      <Dialog open={!!reanalyzeDialog} onOpenChange={(v) => { if (!v) setReanalyzeDialog(null) }}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>LLMで再解析</DialogTitle>
          </DialogHeader>
          {reanalyzeDialog && (
            <div className="space-y-4">
              <p className="flex items-center gap-1.5 text-sm text-foreground">
                <FileText className="h-4 w-4 shrink-0" /><span className="truncate">{reanalyzeDialog.target.sourceDocName}</span>
              </p>
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
                  <span className="font-medium text-foreground">抽出対象</span>
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={reanalyzeDialog.schema}
                      onChange={(e) => setReanalyzeDialog({ ...reanalyzeDialog, schema: e.target.checked })} />
                    スキーマ抽出
                  </label>
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={reanalyzeDialog.graph}
                      onChange={(e) => setReanalyzeDialog({ ...reanalyzeDialog, graph: e.target.checked })} />
                    グラフデータ抽出
                  </label>
                </div>
                {!(reanalyzeDialog.schema || reanalyzeDialog.graph) && (
                  <p className="text-xs text-amber-600 dark:text-amber-400">抽出対象を1つ以上選んでください</p>
                )}
                <p className="text-xs text-muted-foreground">
                  前回の抽出対象：{[reanalyzeDialog.target.targets.schema && "スキーマ", reanalyzeDialog.target.targets.graph && "グラフデータ"].filter(Boolean).join("・")}。
                  選んだ抽出の未処理の候補は、新しい結果で置き換わります。登録・処理済みの候補は残ります。
                  グラフデータは登録済みのスキーマだけで抽出します。
                </p>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="llm-reanalyze-instruction" className="text-sm font-medium text-foreground">
                  個別の指示<span className="ml-1.5 text-xs font-normal text-muted-foreground">（任意）</span>
                </label>
                <Textarea id="llm-reanalyze-instruction" rows={4} value={reanalyzeDialog.instruction}
                  placeholder={INSTRUCTION_PLACEHOLDER}
                  onChange={(e) => setReanalyzeDialog({ ...reanalyzeDialog, instruction: e.target.value })} />
                <p className="text-xs text-muted-foreground">
                  前回の指示を初期値にしています。空にすると指示なしで解析します。
                </p>
                {reanalyzeDialog.instruction.trim().length > MAX_INSTRUCTION_CHARS && (
                  <p className="text-xs text-destructive">個別の指示は{MAX_INSTRUCTION_CHARS.toLocaleString()}文字以下にしてください</p>
                )}
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" className="bg-transparent" onClick={() => setReanalyzeDialog(null)}>キャンセル</Button>
            <Button
              className="gap-1.5 border-0 font-semibold text-white shadow-md transition-opacity hover:opacity-90 disabled:opacity-50"
              style={{ background: "linear-gradient(135deg, #be185d 0%, #7e22ce 50%, #4c1d95 100%)" }}
              disabled={!reanalyzeDialog || !(reanalyzeDialog.schema || reanalyzeDialog.graph)
                || reanalyzeDialog.instruction.trim().length > MAX_INSTRUCTION_CHARS}
              onClick={handleReanalyze}>
              <Sparkles className="h-4 w-4" />LLMで再解析する
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!deleteTarget} onOpenChange={(v) => { if (!v && !deleting) setDeleteTarget(null) }}>
        <DialogContent>
          <DialogHeader><DialogTitle>解析結果を削除</DialogTitle></DialogHeader>
          <p className="text-sm text-muted-foreground">
            「{deleteTarget?.sourceDocName}」の解析結果を削除します。登録済みのラベル・ノードなどは消えません。
          </p>
          <DialogFooter>
            <Button variant="outline" className="bg-transparent" onClick={() => setDeleteTarget(null)} disabled={deleting}>キャンセル</Button>
            <Button variant="destructive" onClick={handleDelete} disabled={deleting} className="gap-1.5">
              {deleting && <Loader2 className="h-4 w-4 animate-spin" />}削除する
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {editingCandidate && editing && (
        <CandidateEditDialog
          key={editingCandidate.id}
          kind={editing.kind}
          candidate={editingCandidate}
          initialLabelIds={editing.kind === "nodes" ? candLabelIds(editingCandidate as NodeCandidate) : undefined}
          ctx={{
            labels: sortedLabels, labelName, relTypes: orderedTypes, propertyDefs, nodes,
            labelCands: current?.labels ?? [], nodeCands: (current?.nodes ?? []).filter((n) => !isPropertyProposal(n)),
          }}
          onClose={() => setEditing(null)}
          onSave={async (fields) => {
            const err = await saveEdit(editing.kind, editing.id, fields)
            if (!err) {
              // 表の中で打ちかけの名前は、ダイアログで決めた名前に置き換わる
              setNameEdits((prev) => { const next = { ...prev }; delete next[editing.id]; return next })
              setRowErrors((prev) => { const next = { ...prev }; delete next[editing.id]; return next })
            }
            return err
          }}
          onRevert={() => revertEdit(editing.kind, editing.id)}
        />
      )}
    </div>
  )
}

// 開いたときに最初に見せるタブ（未処理の候補があるところ）
function firstTab(e: Extraction): Tab {
  const tabs = tabsOf(e)
  for (const t of tabs) {
    if (((e[t.id] ?? []) as { status: string }[]).some((c) => c.status === "pending")) return t.id
  }
  return tabs[0]?.id ?? "labels"
}
