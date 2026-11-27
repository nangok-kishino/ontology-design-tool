// 抽出の精度検証（一時的な機能）。
//   POST (formData: file, projectId)  出典がその文書のリレーションシップ（と、それにしか使われていないノード）を、
//                                     文書のグラフデータ抽出の結果と比べる。何も登録・保存しない。
// 突き合わせ方は lib/llm-eval.ts を参照。

import { NextRequest, NextResponse } from "next/server"
import { checkProjectAccess } from "@/lib/project-access"
import { extractTextFromFile } from "@/lib/ingest"
import { loadGraphContext, MAX_TEXT_CHARS } from "@/lib/llm-analysis-server"
import { docRelationships, evaluateGraphExtraction } from "@/lib/llm-eval"

export const maxDuration = 300

export async function POST(request: NextRequest) {
  try {
    const form = await request.formData()
    const file = form.get("file") as File | null
    const projectId = form.get("projectId") as string | null
    if (!file) return NextResponse.json({ error: "ファイルを選んでください" }, { status: 400 })
    if (!projectId) return NextResponse.json({ error: "projectId が必要です" }, { status: 400 })
    const access = await checkProjectAccess(request, projectId)
    if ("error" in access) return access.error

    const text = (await extractTextFromFile(file)).trim()
    if (!text) return NextResponse.json({ error: "文書から文字を読み取れませんでした" }, { status: 400 })
    if (text.length > MAX_TEXT_CHARS) {
      return NextResponse.json({ error: `文書が長すぎます（${text.length.toLocaleString()}文字）` }, { status: 400 })
    }
    const ctx = await loadGraphContext(projectId)
    // 出典がこの文書のリレーションシップが、比べる相手。無ければ比べられない
    const { target, sources } = docRelationships(ctx, file.name)
    if (target.length === 0) {
      return NextResponse.json({
        error: `出典が「${file.name}」のリレーションシップがありません。` +
          (sources.length ? `登録されている出典：${sources.slice(0, 20).join("、")}${sources.length > 20 ? " ほか" : ""}` : "出典が入ったリレーションシップがありません。"),
      }, { status: 400 })
    }
    return NextResponse.json(await evaluateGraphExtraction(text, file.name, ctx))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error("POST /api/evaluations:", message)
    return NextResponse.json({ error: `精度検証に失敗しました：${message}` }, { status: 500 })
  }
}
