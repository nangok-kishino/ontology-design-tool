// LLMによる解析（AI活用）。
//   GET  ?projectId=  解析した文書の一覧（残っている候補の数つき）
//   POST (formData: file, projectId, schema, graph, instruction?, runId?)  文書を解析して候補を保存する
//        instruction … この解析だけに使う個別の指示。runId … 中断（POST /api/extractions/cancel）に使う、画面が決めた id

import { NextRequest, NextResponse } from "next/server"
import { getPrincipalName } from "@/lib/auth"
import { checkProjectAccess } from "@/lib/project-access"
import { extractTextFromFile } from "@/lib/ingest"
import { extractGraph, extractSchema } from "@/lib/llm-analysis"
import { AnalysisAbortedError } from "@/lib/llm-client"
import {
  ABORTED_STATUS, analysisRun, extractionContainer, isValidRunId, loadGraphContext, MAX_TEXT_CHARS, withoutText,
} from "@/lib/llm-analysis-server"
import {
  LLM_ANALYSIS_MODEL, MAX_INSTRUCTION_CHARS, pendingCount,
  type Extraction, type ExtractionSummary,
} from "@/lib/llm-analysis-types"

// 長い文書は LLM を何回か呼ぶので、時間がかかる。Vercel の Hobby プランの上限（300秒）に合わせる
export const maxDuration = 300

export async function GET(request: NextRequest) {
  try {
    const projectId = new URL(request.url).searchParams.get("projectId")
    if (!projectId) return NextResponse.json({ error: "projectId が必要です" }, { status: 400 })
    const access = await checkProjectAccess(request, projectId)
    if ("error" in access) return access.error

    const container = await extractionContainer()
    const { resources } = await container.items
      .query<Extraction & { hasText?: boolean }>({
        query: "SELECT c.id, c.sourceDocName, c.targets, c.createdAt, c.createdBy, c.instruction, c.reanalyzedAt, IS_DEFINED(c.text) AS hasText, c.labels, c.relTypes, c.properties, c.conditionSlots, c.nodes, c.relationships FROM c WHERE c.projectId = @p",
        parameters: [{ name: "@p", value: projectId }],
      })
      .fetchAll()
    const list: ExtractionSummary[] = resources
      .map((e) => ({
        id: e.id, sourceDocName: e.sourceDocName, targets: e.targets, createdAt: e.createdAt, createdBy: e.createdBy,
        ...(e.instruction ? { instruction: e.instruction } : {}),
        ...(e.reanalyzedAt ? { reanalyzedAt: e.reanalyzedAt } : {}),
        hasText: !!e.hasText,
        pending: pendingCount(e),
      }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    return NextResponse.json(list)
  } catch (error) {
    console.error("GET /api/extractions:", error)
    return NextResponse.json({ error: "解析した文書の一覧を取得できませんでした" }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  let run: ReturnType<typeof analysisRun> | null = null
  try {
    const form = await request.formData()
    const file = form.get("file") as File | null
    const projectId = form.get("projectId") as string | null
    const schema = form.get("schema") === "true"
    const graph = form.get("graph") === "true"
    const instruction = String(form.get("instruction") ?? "").trim()
    const runIdRaw = form.get("runId")
    const runId = isValidRunId(runIdRaw) ? runIdRaw : null
    if (!file) return NextResponse.json({ error: "ファイルを選んでください" }, { status: 400 })
    if (!projectId) return NextResponse.json({ error: "projectId が必要です" }, { status: 400 })
    if (!schema && !graph) return NextResponse.json({ error: "抽出対象を1つ以上選んでください" }, { status: 400 })
    if (instruction.length > MAX_INSTRUCTION_CHARS) {
      return NextResponse.json({ error: `個別の指示は${MAX_INSTRUCTION_CHARS.toLocaleString()}文字以下にしてください` }, { status: 400 })
    }
    const access = await checkProjectAccess(request, projectId)
    if ("error" in access) return access.error

    const text = (await extractTextFromFile(file)).trim()
    if (!text) return NextResponse.json({ error: "文書から文字を読み取れませんでした" }, { status: 400 })
    if (text.length > MAX_TEXT_CHARS) {
      return NextResponse.json(
        { error: `文書が長すぎます（${text.length.toLocaleString()}文字）。${MAX_TEXT_CHARS.toLocaleString()}文字以下に分けてください` },
        { status: 400 },
      )
    }

    run = analysisRun(request, runId)
    const ctx = { ...(await loadGraphContext(projectId)), instruction: instruction || undefined, signal: run.signal }
    const [schemaResult, graphResult] = await Promise.all([
      schema ? extractSchema(text, ctx) : null,
      graph ? extractGraph(text, ctx) : null,
    ])
    // 中断されたものは保存しない
    if (await run.cancelled()) throw new AnalysisAbortedError()

    const now = new Date().toISOString()
    const item: Extraction = {
      id: crypto.randomUUID(),
      projectId,
      sourceDocName: file.name,
      targets: { schema, graph },
      model: LLM_ANALYSIS_MODEL,
      text,
      ...(instruction ? { instruction } : {}),
      labels: schemaResult?.labels ?? [],
      relTypes: schemaResult?.relTypes ?? [],
      properties: schemaResult?.properties ?? [],
      conditionSlots: schemaResult?.conditionSlots ?? [],
      nodes: graphResult?.nodes ?? [],
      relationships: graphResult?.relationships ?? [],
      notes: [
        ...(schemaResult?.notes ?? []).map((n) => `［スキーマ］${n}`),
        ...(graphResult?.notes ?? []).map((n) => `［グラフ］${n}`),
      ],
      rejected: [...(schemaResult?.rejected ?? []), ...(graphResult?.rejected ?? [])],
      graphExtractedAt: graph ? now : undefined,
      createdBy: getPrincipalName(request),
      createdAt: now,
      updatedAt: now,
    }
    const container = await extractionContainer()
    const { resource } = await container.items.create(item)
    return NextResponse.json(withoutText(resource ?? item), { status: 201 })
  } catch (error) {
    if (error instanceof AnalysisAbortedError) {
      return NextResponse.json({ error: error.message, aborted: true }, { status: ABORTED_STATUS })
    }
    const message = error instanceof Error ? error.message : String(error)
    console.error("POST /api/extractions:", message)
    return NextResponse.json({ error: `解析に失敗しました：${message}` }, { status: 500 })
  } finally {
    await run?.dispose()
  }
}
