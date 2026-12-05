// 名前の照合に使う文字列の整形
//
// normalizeName … 表記揺れ（全角半角・大文字小文字・空白・長音・ハイフン・括弧など）を吸収した照合キー。
//   ラベルの同義語の照合と検索に使う。ノードの登録・名寄せには使わない（旧モデルのインスタンスでは使っていた）。
// widthFoldName … 全角・半角の違いだけを同じとみなす照合キー。ノードの normalizedName と、名寄せの候補を束ねるのに使う。
// toHalfWidthCode / isHalfWidthCode … 品目番号・管理表番号のような番号の名前そのものを作る・確かめる。
//
// どれも、一致したからといって自動でまとめることはしない。まとめるかどうかは必ず人が決める（名寄せ設計の原則A）。
// ノードの登録を止める重複の判定は、名前を一字一句で比べる（lib/node-duplicate-server.ts）。

// NFKC で吸収されるもの: 全角英数字→半角、半角カナ→全角カナ、丸数字→数字、
// 互換合成文字の分解・再合成 など。
export function normalizeName(input: string | null | undefined): string {
  if (!input) return ""
  let s = input.normalize("NFKC")

  // 英字の大文字・小文字差を吸収
  s = s.toLowerCase()

  // 空白の除去（NFKC で全角スペースは半角化済み。前後・中間すべて除去）
  s = s.replace(/\s+/g, "")

  // 区切り記号・装飾記号の揺れを除去
  s = s.replace(/[・･]/g, "") // 中黒
  s = s.replace(/[-−–—―ｰー~〜]/g, "") // 各種ハイフン・長音・波ダッシュ
  s = s.replace(/[／/＼\\]/g, "") // スラッシュ・バックスラッシュ
  s = s.replace(/[（）()「」『』［］\[\]【】｛｝{}〈〉《》]/g, "") // 各種括弧
  s = s.replace(/[､、，,]/g, "") // 読点・カンマ
  s = s.replace(/[｡。]/g, "") // 句点（小数点 "." は意味を持ちうるため残す）
  s = s.replace(/[　]/g, "") // 念のため全角スペース

  return s
}

// ノードの名寄せで、候補として束ねるときの照合キー。全角・半角の違いだけを同じとみなす
// （全角の英数字・記号・空白 → 半角、半角カナ → 全角カナ）。それ以外（長音・記号の有無、大文字・小文字）は区別する。
// 登録を止める重複の判定には使わない（登録は同じ名前かどうかだけで判定する）。
export function widthFoldName(input: string | null | undefined): string {
  if (!input) return ""
  return input
    .replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/　/g, " ")
    .replace(/[｡-ﾟ]+/g, (m) => m.normalize("NFKC"))
}

// 品目番号・管理表番号のような「番号」は、半角の英数字・記号だけで構成されるものとする。
// 全角の英数字・記号は入力の誤りとみなして半角に直し、空白（全角・半角とも）は除き、英字の小文字は大文字に寄せる。
// 照合用の値ではなく、登録する名前そのものを作る。
export function toHalfWidthCode(input: string | null | undefined): string {
  if (!input) return ""
  return input
    .replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[\s　]+/g, "")
    .toUpperCase()
}

// 半角の英数字・記号だけで構成されているか。toHalfWidthCode のあとでも満たさない番号は、ルールに合わないので登録しない
export const isHalfWidthCode = (s: string) => /^[\x21-\x7e]+$/.test(s)

// 表示や辞書登録の前段として、余分な空白のみを整える軽い整形。
// normalizeName と違い、人が読む値（name そのもの）を壊さない。
export function trimName(input: string | null | undefined): string {
  if (!input) return ""
  return input.trim().replace(/\s+/g, " ")
}
