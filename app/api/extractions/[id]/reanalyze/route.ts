// 解析した文書を、LLMでもう一度解析する（文書一覧の［LLMで再解析］）。
// 抽出対象（スキーマ・グラフデータ）を選び直せる。スキーマ候補を登録したあとにグラフデータを抽出し直すと、
// 新しいラベル・タイプを使った候補が出る。
//   body: { schema: boolean, graph: boolean, instruction?: string, runId?: string }
//     instruction … 個別の指示。解析結果に残っている指示を、この指示に置き換える（空なら指示なし）
//     runId       … 中断（POST /api/extractions/cancel）に使う、画面が決めた id
// 選んだ抽出の未処理の候補だけを新しい結果で置き換える。実行済み（登録・見送りなど処理済み）の候補は残す。

import { NextRequest, NextResponse } from "next/server"
import { checkProjectAccess } from "@/lib/project-access"
import { extractGraph, extractSchema } from "@/lib/llm-analysis"
import { AnalysisAbortedError } from "@/lib/llm-client"
import {
  ABORTED_STATUS, analysisRun, extractionContainer, isValidRunId, loadGraphContext, withoutText,
} from "@/lib/llm-analysis-server"
import { LLM_ANALYSIS_MODEL, MAX_INSTRUCTION_CHARS, type Extraction } from "@/lib/llm-analysis-types"

export const maxDuration = 300

const kept = <T extends { status: string }>(list: T[] | undefined) => (list ?? []).filter((c) => c.status === "done")

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let run: ReturnType<typeof analysisRun> | null = null
  try {
    const { id } = await params
    const body = await request.json().catch(() => ({})) as { schema?: unknown; graph?: unknown; instruction?: unknown; runId?: unknown }
    const schema = body.schema === true
    const graph = body.graph === true
    const instruction = typeof body.instruction === "string" ? body.instruction.trim() : ""
    if (!schema && !graph) return NextResponse.json({ error: "抽出対象を1つ以上選んでください" }, { status: 400 })
    if (instruction.length > MAX_INSTRUCTION_CHARS) {
      return NextResponse.json({ error: `個別の指示は${MAX_INSTRUCTION_CHARS.toLocaleString()}文字以下にしてください` }, { status: 400 })
    }
    const container = await extractionContainer()
    const { resource } = await container.item(id, id).read<Extraction>()
    if (!resource) return NextResponse.json({ error: "見つかりません" }, { status: 404 })
    const access = await checkProjectAccess(request, resource.projectId)
    if ("error" in access) return access.error
    if (!resource.text) return NextResponse.json({ error: "この解析結果には文書の本文が残っていないため、再解析できません" }, { status: 400 })

    run = analysisRun(request, isValidRunId(body.runId) ? body.runId : null)
    const ctx = { ...(await loadGraphContext(resource.projectId)), instruction: instruction || undefined, signal: run.signal }
    const [schemaResult, graphResult] = await Promise.all([
      schema ? extractSchema(resource.text, ctx) : null,
      graph ? extractGraph(resource.text, ctx) : null,
    ])
    // 中断されたものは保存しない（元の候補はそのまま残る）
    if (await run.cancelled()) throw new AnalysisAbortedError()

    const now = new Date().toISOString()
    const { instruction: _previous, ...rest } = resource
    const next: Extraction = {
      ...rest,
      ...(instruction ? { instruction } : {}),
      model: LLM_ANALYSIS_MODEL,
      targets: { schema: resource.targets.schema || schema, graph: resource.targets.graph || graph },
      ...(schemaResult ? {
        labels: [...kept(resource.labels), ...schemaResult.labels],
        relTypes: [...kept(resource.relTypes), ...schemaResult.relTypes],
        properties: [...kept(resource.properties), ...schemaResult.properties],
        conditionSlots: [...kept(resource.conditionSlots), ...schemaResult.conditionSlots],
      } : {}),
      ...(graphResult ? {
        nodes: [...kept(resource.nodes), ...graphResult.nodes],
        relationships: [...kept(resource.relationships), ...graphResult.relationships],
        graphExtractedAt: now,
      } : {}),
      notes: [
        ...resource.notes.filter((n) => !(schema && n.startsWith("［スキーマ］")) && !(graph && n.startsWith("［グラフ］"))),
        ...(schemaResult?.notes ?? []).map((n) => `［スキーマ］${n}`),
        ...(graphResult?.notes ?? []).map((n) => `［グラフ］${n}`),
      ],
      rejected: [
        ...(resource.rejected ?? []).filter((r) => !(schema && r.stage === "schema") && !(graph && r.stage === "graph")),
        ...(schemaResult?.rejected ?? []),
        ...(graphResult?.rejected ?? []),
      ],
      reanalyzedAt: now,
      updatedAt: now,
    }
    const { resource: saved } = await container.item(id, id).replace(next)
    return NextResponse.json(withoutText(saved ?? next))
  } catch (error) {
    if (error instanceof AnalysisAbortedError) {
      return NextResponse.json({ error: error.message, aborted: true }, { status: ABORTED_STATUS })
    }
    const message = error instanceof Error ? error.message : String(error)
    console.error("POST /api/extractions/[id]/reanalyze:", message)
    return NextResponse.json({ error: `再解析に失敗しました：${message}` }, { status: 500 })
  } finally {
    await run?.dispose()
  }
}
