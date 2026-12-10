// LLMによる解析で使う、LLM の呼び出しと文書の区切り方。抽出（lib/llm-extract.ts）と
// チェック（lib/llm-check.ts）の両方から使う。

import Anthropic from "@anthropic-ai/sdk"
import { LLM_ANALYSIS_MODEL } from "@/lib/llm-analysis-types"

// 1回に渡す文書の長さ（文字数）。出力が長くなりすぎないよう、文書側を区切る。
const CHUNK_CHARS = 30000
// 同時に投げる回数
const CONCURRENCY = 3

// 解析を中断したときに投げる。API ルートはこれを受けたら、結果を保存せずに中断を返す。
export class AnalysisAbortedError extends Error {
  constructor() {
    super("解析を中断しました")
    this.name = "AnalysisAbortedError"
  }
}

export function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new AnalysisAbortedError()
}

// JSON スキーマで形を決めて答えさせる（構造化出力）。長い出力になりうるのでストリームで受ける。
// signal が中断されたら、LLM の呼び出しをその場で打ち切る（AnalysisAbortedError を投げる）。
// effort は既定で high。短い文を大量に読むもの（SO仕様の読み取りなど）は、呼ぶ側で下げる。
export async function callStructured<T>(
  system: string, user: string, schema: Record<string, unknown>, signal?: AbortSignal,
  effort: "low" | "medium" | "high" = "high",
): Promise<T> {
  throwIfAborted(signal)
  const client = new Anthropic()
  let message: Anthropic.Message
  try {
    const stream = client.messages.stream({
      model: LLM_ANALYSIS_MODEL,
      max_tokens: 64000,
      output_config: { effort, format: { type: "json_schema", schema } },
      system,
      messages: [{ role: "user", content: user }],
    }, { signal })
    message = await stream.finalMessage()
  } catch (error) {
    if (signal?.aborted) throw new AnalysisAbortedError()
    throw error
  }
  if (message.stop_reason === "refusal") {
    throw new Error("LLM がこの文書の解析を断りました")
  }
  if (message.stop_reason === "max_tokens") {
    throw new Error("LLM の出力が長すぎて途中で切れました")
  }
  const text = message.content
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("")
  return JSON.parse(text) as T
}

// 【文書は切らずに全部読む】長い文書は区切って何回かに分けて LLM に渡し、結果を1つにまとめる。
// 先頭だけを読んで後半を黙って捨てることはしない。
export function splitText(text: string): string[] {
  const chunks: string[] = []
  let rest = text.trim()
  while (rest.length > CHUNK_CHARS) {
    // なるべく段落・文の切れ目で区切る
    let cut = rest.lastIndexOf("\n\n", CHUNK_CHARS)
    if (cut < CHUNK_CHARS * 0.6) cut = rest.lastIndexOf("\n", CHUNK_CHARS)
    if (cut < CHUNK_CHARS * 0.6) cut = rest.lastIndexOf("。", CHUNK_CHARS) + 1
    if (cut < CHUNK_CHARS * 0.6) cut = CHUNK_CHARS
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut).trim()
  }
  if (rest) chunks.push(rest)
  return chunks
}

// signal が中断されたら、まだ始めていない部分は LLM に渡さない
export async function mapChunks<T>(
  chunks: string[], fn: (chunk: string, index: number) => Promise<T>, signal?: AbortSignal,
): Promise<T[]> {
  const results: T[] = new Array(chunks.length)
  let next = 0
  const workers = Array.from({ length: Math.min(CONCURRENCY, chunks.length) }, async () => {
    while (true) {
      throwIfAborted(signal)
      const i = next++
      if (i >= chunks.length) return
      results[i] = await fn(chunks[i], i)
    }
  })
  await Promise.all(workers)
  return results
}

export const partLabel = (i: number, n: number) => (n > 1 ? `（文書を${n}つに分けたうちの${i + 1}つ目）` : "")
