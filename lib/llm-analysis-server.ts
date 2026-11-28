// LLMによる解析の API ルートで共通に使う、保存とプロジェクトデータの読み込み。

import { getContainer } from "@/lib/cosmos"
import {
  CONTAINERS,
  type GraphNode, type Label, type PropertyDef, type Relationship, type RelationshipType,
} from "@/lib/graph-types"
import type { Extraction } from "@/lib/llm-analysis-types"
import type { GraphContext } from "@/lib/llm-analysis"

async function byProject<T>(containerId: string, projectId: string): Promise<T[]> {
  const container = await getContainer(containerId)
  const { resources } = await container.items
    .query<T>({ query: "SELECT * FROM c WHERE c.projectId = @p", parameters: [{ name: "@p", value: projectId }] })
    .fetchAll()
  return resources
}

export async function loadGraphContext(projectId: string): Promise<GraphContext> {
  const [labels, relTypes, nodes, relationships, propertyDefs] = await Promise.all([
    byProject<Label>(CONTAINERS.labels, projectId),
    byProject<RelationshipType>(CONTAINERS.relationshipTypes, projectId),
    byProject<GraphNode>(CONTAINERS.nodes, projectId),
    byProject<Relationship>(CONTAINERS.relationships, projectId),
    byProject<PropertyDef>(CONTAINERS.propertyDefs, projectId),
  ])
  return { labels, relTypes, nodes, relationships, propertyDefs }
}

// 応答には本文（text）を含めない。大きいうえに画面では使わないため。
export function withoutText(e: Extraction): Extraction {
  const { text: _text, ...rest } = e
  return rest
}

export async function extractionContainer() {
  return getContainer(CONTAINERS.extractions)
}

// Cosmos の1件の上限（2MB）に収まるよう、保存できる本文の長さを決めておく
export const MAX_TEXT_CHARS = 500000

// ───────────────────────── 解析の中断 ─────────────────────────
//
// 画面の［中断］で、2つの経路から解析を止める。
//   1. 画面が要求を打ち切る（fetch の abort）。サーバに伝わる環境では request.signal が中断になる。
//   2. 画面が POST /api/extractions/cancel で「中断の印」を保存する。解析中のサーバはこれを定期的に確かめる。
//      ホスティングの都合で 1 がサーバに伝わらない場合や、別のインスタンスで動いている場合でも止まるようにするため。
// どちらでも、LLM の呼び出しを打ち切り、結果は保存しない。

// 中断の印は解析結果と同じコンテナに置く（projectId を持たせないので、一覧には出ない）
const cancelMarkerId = (runId: string) => `cancel-${runId}`
const CANCEL_POLL_MS = 3000

export function isValidRunId(runId: unknown): runId is string {
  return typeof runId === "string" && /^[0-9a-f-]{36}$/i.test(runId)
}

export async function requestCancel(runId: string): Promise<void> {
  const container = await extractionContainer()
  await container.items.upsert({ id: cancelMarkerId(runId), kind: "analysisCancel", createdAt: new Date().toISOString() })
}

async function isCancelRequested(runId: string): Promise<boolean> {
  const container = await extractionContainer()
  try {
    const { resource } = await container.item(cancelMarkerId(runId), cancelMarkerId(runId)).read()
    return !!resource
  } catch (error: any) {
    if (error?.code === 404) return false
    throw error
  }
}

// 解析1回分の中断の合図を作る。終わったら必ず dispose を呼ぶ（確認の繰り返しを止め、中断の印を消す）
export function analysisRun(request: Request, runId: string | null) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (request.signal.aborted) abort()
  request.signal.addEventListener("abort", abort)
  let timer: ReturnType<typeof setInterval> | null = null
  if (runId) {
    timer = setInterval(() => {
      isCancelRequested(runId).then((yes) => { if (yes) abort() }).catch(() => { /* 確かめられないときは続ける */ })
    }, CANCEL_POLL_MS)
  }
  return {
    signal: controller.signal,
    // 保存する直前にもう一度確かめる（確認の間隔の間に中断されたもの）
    async cancelled(): Promise<boolean> {
      if (controller.signal.aborted) return true
      if (runId && await isCancelRequested(runId).catch(() => false)) { abort(); return true }
      return false
    },
    async dispose() {
      if (timer) clearInterval(timer)
      request.signal.removeEventListener("abort", abort)
      if (!runId) return
      try {
        const container = await extractionContainer()
        await container.item(cancelMarkerId(runId), cancelMarkerId(runId)).delete()
      } catch { /* 印が無ければ何もしない */ }
    },
  }
}

// 中断したときの応答（499 は「利用者が要求を取りやめた」の慣例のコード）
export const ABORTED_STATUS = 499
