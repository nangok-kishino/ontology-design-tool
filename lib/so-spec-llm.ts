// SO仕様の読み取りのうち、LLM で読む部分（サーバだけで使う）。
//   何を SO仕様とするかは、仕様検討で決めた SPEC_DEFINITION。登録済みの SO仕様ノードの名前・別名を、切り出し方の見本として渡す。
//   LLM に送るのは品目名の文字列だけ（エクセルのファイルは送らない）。
//   LLM が返した言葉のうち、品目名に書かれていないもの（言い換え）は使わず、rejected として返す。

import { callStructured } from "./llm-client"
import { widthFoldName } from "./normalize"
import { SPEC_LABEL_NAME } from "./so-spec-import"

export type SpecLlmItem = { text: string; known: string[] }

// 何を SO仕様として切り出すか（仕様検討で決めた内容）
const SPEC_DEFINITION =
  "そのSOで、カタログ仕様・標準仕様から変えたところ。棚の種類の変更（例：キャスター棚）、構成の変更（例：下段ビーム無し）、寸法の変更（例：高さ・間口・奥行）、色・材料の変更（例：別色、メラミン天板）、部品の追加（例：裏板）を含む。機種名、「SO」の文字、寸法の値、台数、元にした品番・商品（例：〜用）は含まない。"

const SCHEMA = {
  type: "object",
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        properties: {
          no: { type: "integer" },
          specs: { type: "array", items: { type: "string" } },
        },
        required: ["no", "specs"],
        additionalProperties: false,
      },
    },
  },
  required: ["results"],
  additionalProperties: false,
}

export async function readSpecsByLlm(
  items: SpecLlmItem[],
  examples: string[],
): Promise<{ words: string[]; rejected: string[] }[]> {
  if (items.length === 0) return []
  const system = [
    `SO部品摘要表の品目名から、「${SPEC_LABEL_NAME}」に当たる言葉を切り出します。`,
    "",
    `「${SPEC_LABEL_NAME}」とは：${SPEC_DEFINITION}`,
    "",
    "決まり：",
    "- 品目名に書かれている言葉を、書かれた文字のまま切り出してください。別の言葉に置き換えたり、意味の近いもの同士をまとめたりしないでください。",
    "- 1つの品目名に当たる言葉が複数あれば、すべて切り出してください。",
    "- 「読み取り済み」に挙がっている言葉は切り出さないでください。",
    "- 当たる言葉がなければ、specs は空の配列にしてください。",
    ...(examples.length > 0
      ? ["", `登録済みの「${SPEC_LABEL_NAME}」（切り出し方の見本）：${examples.join("、")}`]
      : []),
  ].join("\n")
  const user = JSON.stringify(
    items.map((x, i) => ({ no: i + 1, 品目名: x.text, 読み取り済み: x.known })),
    null,
    1,
  )
  const out = await callStructured<{ results: { no: number; specs: string[] }[] }>(system, user, SCHEMA, undefined, "medium")
  return items.map((x, i) => {
    const r = out.results.find((y) => y.no === i + 1)
    const folded = widthFoldName(x.text)
    const words: string[] = []
    const rejected: string[] = []
    for (const raw of r?.specs ?? []) {
      const w = (raw ?? "").trim()
      if (!w) continue
      // 品目名に書かれている言葉だけを使う（言い換えはさせない）
      if (folded.includes(widthFoldName(w))) {
        if (!words.includes(w)) words.push(w)
      } else if (!rejected.includes(w)) rejected.push(w)
    }
    return { words, rejected }
  })
}
