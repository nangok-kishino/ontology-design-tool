// 解析の中断。
//   POST { projectId, runId }  解析中（POST /api/extractions、POST /api/extractions/[id]/graph）の runId に「中断の印」を付ける。
//                              解析中のサーバは印を見つけると LLM の呼び出しを打ち切り、結果を保存しない。
// 画面は要求そのものも打ち切るが、それがサーバに伝わらない環境でも止まるよう、この印も使う（lib/llm-analysis-server.ts）。

import { NextRequest, NextResponse } from "next/server"
import { checkProjectAccess } from "@/lib/project-access"
import { isValidRunId, requestCancel } from "@/lib/llm-analysis-server"

export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({})) as { projectId?: unknown; runId?: unknown }
    const projectId = typeof body.projectId === "string" ? body.projectId : ""
    if (!projectId) return NextResponse.json({ error: "projectId が必要です" }, { status: 400 })
    if (!isValidRunId(body.runId)) return NextResponse.json({ error: "runId が正しくありません" }, { status: 400 })
    const access = await checkProjectAccess(request, projectId)
    if ("error" in access) return access.error
    await requestCancel(body.runId)
    return new NextResponse(null, { status: 204 })
  } catch (error) {
    console.error("POST /api/extractions/cancel:", error)
    return NextResponse.json({ error: "中断できませんでした" }, { status: 500 })
  }
}
