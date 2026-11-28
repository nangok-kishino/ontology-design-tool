// LLMによる解析（AI活用）のサーバ側の入口。文書から、スキーマ（ラベル・リレーションシップタイプ・
// プロパティ定義・成立条件の項目）とグラフデータ（ノード・リレーションシップ）の候補を作る。
//
// 【抽出とチェックは分ける】
//   抽出（lib/llm-extract.ts）  … 文書を LLM に読ませて、決められた形で挙げさせるだけ。取捨選択しない。
//   チェック（lib/llm-check.ts） … 挙がったものを既存データと決まりに照らし、候補に残す・直す・外す・印を付ける。
//                                  外したものは理由つきで残す（Extraction.rejected）。
// ここでは、その2つを順に呼ぶだけにする。
//
// 【順番は固定】グラフデータ抽出には登録済みのスキーマだけを使う。スキーマ候補を登録したあと、
// 文書一覧の［LLMで再解析］でグラフデータを抽出し直すと、新しいラベル・タイプを使った候補が出る。
//
// 【既存データは変えない】ここで行うのは候補を作るところまで。登録・名寄せは人がアクションを
// 選んで実行したときに、各画面と同じ API を通して行う。

import { extractGraphRaw, extractSchemaRaw, type GraphContext, type SchemaContext } from "@/lib/llm-extract"
import { checkGraph, checkSchema, impliedLabels, type GraphCheckResult, type SchemaCheckResult } from "@/lib/llm-check"

export type { GraphContext, SchemaContext }
export { splitText } from "@/lib/llm-client"

export async function extractSchema(text: string, ctx: SchemaContext): Promise<SchemaCheckResult> {
  const raws = await extractSchemaRaw(text, ctx)
  return checkSchema(raws, ctx)
}

export async function extractGraph(text: string, ctx: GraphContext): Promise<GraphCheckResult> {
  const { labels, relTypes, nodes } = ctx
  if (relTypes.length === 0 || labels.filter((l) => !l.system).length === 0) {
    return {
      nodes: [], relationships: [], rejected: [],
      notes: ["ラベルとリレーションシップタイプが登録されていないため、グラフデータは抽出できません。"],
    }
  }
  // ラベルの付け方の実績は、抽出の指示（守らせる）とチェック（足りないラベルを見つける）の両方で使う
  const implied = impliedLabels(nodes, labels)
  const raws = await extractGraphRaw(text, ctx, implied)
  return checkGraph(raws, ctx, implied)
}
