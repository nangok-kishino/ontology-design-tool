// LLMによる解析の「抽出」。文書を LLM に読ませ、決められた形（JSON）で挙げさせるところまでを行う。
//
// ここでは、LLM が挙げたものを取捨選択しない。既存データとの照合、決まりに合わないものを外す・
// 直す、警告を付けるといった判断はすべて「チェック」（lib/llm-check.ts）が行う。
// 抽出の指示（何を挙げるか）とチェック（挙がったものをどう扱うか）を分けておくことで、
// どちらの問題かを切り分けられ、チェックだけを直す・足すこともできる。

import { knowledgeScopePrompt } from "@/lib/knowledge-scope"
import { callStructured, mapChunks, partLabel, splitText } from "@/lib/llm-client"
import { CONDITION_OPERATORS } from "@/lib/relation-conditions"
import {
  CATEGORY_LABEL_NAME,
  type GraphNode, type Label, type PropertyDef, type Relationship, type RelationshipType,
} from "@/lib/graph-types"
import { PROPERTY_DATA_TYPES } from "@/lib/llm-analysis-types"
import { CHOICE_TYPE } from "@/lib/property-options"
import type { RelationConditionOperator } from "@/lib/types"

// 既存ノードは、ラベル候補に個体（ノード）が混じらないよう「これはノードの例」として見せる。
// 既存リレーションシップは、タイプごとの実例として見せる（何をどのタイプで結んでいるかの手本）。
export type SchemaContext = {
  labels: Label[]
  relTypes: RelationshipType[]
  nodes?: GraphNode[]
  relationships?: Relationship[]
  propertyDefs?: PropertyDef[]
  // この解析だけに使う、利用者からの個別の指示（例：「表のマトリクスの関係は○○のタイプで表す」）
  instruction?: string
  // 解析の中断。中断されたら LLM の呼び出しを打ち切る（lib/llm-client.ts）
  signal?: AbortSignal
}
export type GraphContext = SchemaContext & {
  nodes: GraphNode[]
  relationships: Relationship[]
  propertyDefs: PropertyDef[]
}

// ───────────────────────── LLM が返す形 ─────────────────────────

export type SchemaRaw = {
  labels: {
    name: string; nameEn: string; description: string; evidence: string; exampleNodes: string[]
    similarExistingLabel: string; similarReason: string
  }[]
  relationshipTypes: {
    name: string; nameEn: string; description: string; evidence: string; sourceLabel: string; targetLabel: string
    inverseOfExistingType: string; similarExistingType: string; similarReason: string
  }[]
  properties: {
    name: string; description: string; dataType: string; required: boolean
    targetKind: "label" | "relationshipType"; targetName: string; evidence: string
  }[]
  conditionSlots: {
    variable: string; unit: string; description: string; relationshipType: string; evidence: string
  }[]
}

export type RawCondition = {
  variable: string; operator: RelationConditionOperator; value: string; valueMin: string; valueMax: string; values: string[]
}

export type GraphRaw = {
  nodes: {
    name: string; sourceText: string; labels: string[]; isCategory: boolean; properties: { key: string; value: string }[]
    evidence: string; similarExistingNode: string; similarReason: string
  }[]
  relationships: {
    startNode: string; relationshipType: string; endNode: string; evidence: string
    properties: { key: string; value: string }[]
    conditionSets: { conditions: RawCondition[] }[]
  }[]
}

// ───────────────────────── 既存定義の見せ方 ─────────────────────────

// タイプごとに見せる既存リレーションシップの実例の数
const REL_EXAMPLES_PER_TYPE = 3

// プロパティの書き方。選択型は選択肢も添える（値は選択肢のどれかにしてもらうため）
const propLabel = (d: PropertyDef) =>
  d.dataType === CHOICE_TYPE && (d.options ?? []).length ? `${d.name}（選択肢: ${(d.options ?? []).join("／")}）` : d.name
const propNamesOf = (defs: PropertyDef[], targetType: PropertyDef["targetType"], targetId: string) =>
  defs.filter((d) => d.targetType === targetType && d.targetId === targetId).map(propLabel)

function labelsContextText(labels: Label[], propertyDefs: PropertyDef[] = []): string {
  return labels.filter((l) => !l.system).map((l) => {
    const keys = propNamesOf(propertyDefs, "label", l.id)
    return `- ${l.name}${l.nameEn ? `［英名: ${l.nameEn}］` : ""}` +
      `${l.synonyms?.length ? `（同義語: ${l.synonyms.join("、")}）` : ""}${l.description ? `：${l.description}` : ""}` +
      `${keys.length ? `\n    プロパティ: ${keys.join("、")}` : ""}`
  }).join("\n") || "（なし）"
}

// 既存タイプを、ラベルペア・説明・プロパティ・成立条件の項目・実例つきで並べる。説明と実例は、
// 何をそのタイプで結ぶかの基準を LLM に読み取らせるためのもの（名前だけだと推測で使い分けてしまう）。
export function relTypesContextText(
  labels: Label[], relTypes: RelationshipType[], relationships: Relationship[] = [], propertyDefs: PropertyDef[] = [],
): string {
  const labelName = new Map(labels.map((l) => [l.id, l.name]))
  const examples = new Map<string, Relationship[]>()
  for (const r of relationships) {
    const list = examples.get(r.relTypeId) ?? []
    if (list.length < REL_EXAMPLES_PER_TYPE) list.push(r)
    examples.set(r.relTypeId, list)
  }
  return relTypes.map((t) => {
    const pairs = (t.labelPairs ?? []).map((p) => `${labelName.get(p.sourceLabelId) ?? "?"}→${labelName.get(p.targetLabelId) ?? "?"}`)
    const keys = propNamesOf(propertyDefs, "relationshipType", t.id)
    const slots = (t.conditions ?? []).map((s) => `${s.variable}${s.unit ? `（${s.unit}）` : ""}`)
    const lines = [
      `- ${t.name}${t.nameEn ? `［英名: ${t.nameEn}］` : ""}（${pairs.join("、") || "ペアなし"}）${t.description ? `：${t.description}` : ""}`,
      ...(keys.length ? [`    プロパティ: ${keys.join("、")}`] : []),
      ...(slots.length ? [`    成立条件の項目: ${slots.join("、")}`] : []),
      ...(examples.get(t.id) ?? []).map((r) => `    例：${r.startNodeName} → ${r.endNodeName}`),
    ]
    return lines.join("\n")
  }).join("\n") || "（なし）"
}

// ───────────────────────── 共通の指示 ─────────────────────────

// グラフにする知見と、しない知見の線引き（知見の切り分け基準）。スキーマ抽出・グラフデータ抽出の両方に渡す。
// これがないと、トラブルの経緯やノウハウの文章まで何でもノードや関係にしてしまう。
// 基準そのものは lib/knowledge-scope.ts にあり、画面「知見の検索について」と同じものを使う。
const GRAPH_SCOPE_GUIDE = knowledgeScopePrompt()

// 既存の定義を、何を選ぶかの手本として使わせる指示。スキーマ抽出・グラフデータ抽出の両方に入れる。
const FOLLOW_EXISTING_GUIDE = [
  "【既存の定義は、何を選ぶかの手本です】（必ず従ってください）",
  "- 既存ラベル・既存タイプの説明と、既存ノード・既存リレーションシップの実例から、このプロジェクトが何をラベルやノードにし、どんな事実をどのタイプで結んでいるかを読み取ってください。",
  "- そのうえで、既存の定義と同じ基準で選びます。既存の定義が取り上げていない種類の事柄を、自分の判断で新しく取り上げることはしません（知見の切り分け基準でグラフにすると決まっているものを除く）。",
  "- タイプは名前だけで選ばず、説明と実例に合うときだけ使います。説明に当てはまらない事実を、名前の近いタイプに無理に当てはめません。",
].join("\n")

// リレーションシップタイプ名の書き方。lib/llm-analysis-types.ts の relTypeNameIssue と同じ決まり。
export const REL_TYPE_NAMING_GUIDE = [
  "【リレーションシップタイプの名前の書き方】（必ず守ってください）",
  "- 形は「AはB＋助詞＋述語」です。Aが始点、Bが終点です。",
  "- 助詞は「を」「に」「で」のどれかにします。例：「AはBを構成部品に持つ」「AはBを審議する」「AはBを使用する」「AはBに属する」「AはBで発生する」。",
  "- 「の」「と」「が」などで続けたり、名詞や形容詞で終えたりしません（×「AはBの構成部品」×「AはBと関係」×「AはBに等しい」）。",
  "- 述語は動詞で終え、原則として能動の形にします。",
  "- 動詞の選び方や言い回しは、既存タイプの名前に揃えます。",
].join("\n")

// 英名の書き方。Neo4j のラベル名・リレーションシップタイプ名として使う。
const NAME_EN_GUIDE = [
  "【英名の書き方】",
  "- 英名は Neo4j のラベル名・リレーションシップタイプ名として使います。既存の英名があれば、その書き方に揃えます。",
  "- 既存の英名がないときは、ラベルは UpperCamelCase（例：PartDrawing）、リレーションシップタイプは UPPER_SNAKE_CASE の動詞句（例：HAS_COMPONENT、BELONGS_TO）にします。",
  "- 英名は日本語の名前と同じ意味にし、タイプの英名も始点→終点の向きで読める形にします。",
  "- 英名を書くのは nameEn の欄だけです。始点・終点・付け先など、既存のラベルやタイプを指す欄には日本語の名前を書きます。",
].join("\n")

// ───────────────────────── 個別の指示 ─────────────────────────

// 利用者が解析ごとに書く指示。文書の読み方（どの表をどう表すか、どのタイプを使うか）を利用者が決められるようにする。
// 決まり（スキーマにないものは使わない、タイプ名の書き方、出力の形など）は、指示があっても変えない。
function instructionBlock(instruction: string | undefined, stage: "schema" | "graph"): string {
  const text = instruction?.trim()
  if (!text) return ""
  const rules = stage === "graph"
    ? [
      "- 指示でリレーションシップタイプやラベルが指定されているときは、それを使って表します。指定されたタイプの説明や実例と合わなくても、始点・終点のラベルペアに合っていれば、指示を優先します。",
      "- 指示に関係するタイプ・ラベルに、プロパティや成立条件の項目が定義されていて、文書にその値が書かれているときは、必ず値を入れます（表の記号（○・△など）や数値も、そのまま値になりえます）。",
      "- ただし、既存スキーマにないラベル・リレーションシップタイプ・プロパティは、指示があっても使えません。指示どおりに表せない部分は挙げません。",
    ]
    : [
      "- 指示で表し方（どのラベル・タイプ・プロパティで表すか）が指定されているときは、それに合わせて候補を挙げます。指示で指定された既存の定義で足りるものは、新しい候補にしません。",
      "- 指示を表すのに足りないラベル・リレーションシップタイプ・プロパティ定義・成立条件の項目があれば、候補として挙げます。",
    ]
  return [
    "【この解析での個別の指示】（利用者からの指示です。上の一般的な指示より優先して従ってください）",
    text,
    "",
    "個別の指示の扱い：",
    ...rules,
    "- 出力の形、リレーションシップタイプ名の書き方、能動／受動の言い換えを挙げない決まりは、指示があっても変わりません。",
  ].join("\n") + "\n\n"
}

// ───────────────────────── スキーマ抽出 ─────────────────────────

const SCHEMA_SYSTEM = [
  "あなたはナレッジグラフのスキーマ設計者です。文書を読み、Neo4j のラベル付きプロパティグラフのスキーマとして、既存スキーマに足りないラベル・リレーションシップタイプ・プロパティ定義・成立条件の項目の候補を挙げます。",
  "",
  GRAPH_SCOPE_GUIDE,
  "ラベルとリレーションシップタイプも、グラフにするものを表すためのものだけを挙げます。経緯・考察・ノウハウを表すためのラベルやタイプは作りません。",
  "",
  FOLLOW_EXISTING_GUIDE,
  "- 新しいラベルは、既存ラベルと同じ考え方で切り出せる種類だけにします。",
  "- 既存タイプの説明に当てはまる関係は、新しいタイプにしません。始点・終点のラベルだけが違うなら、similarExistingType にそのタイプ名を書いて挙げます（既存タイプへのペアの追加になります）。",
  "",
  "ラベルとノードの区別（いちばん大事）：",
  "- ラベルは「種類・カテゴリ」の名前です。同じラベルを持つ個体（ノード）が何件もありうるものだけがラベルです（例：部品図面、材料、不具合事象、取引先）。",
  "- ノードは個々の具体物です。型番・図番・品番・製品名・固有名詞・人名や組織名・個別の出来事や事例・具体的な数値や規格値・特定の手順や作業そのもの・文書の章や項目の名前は、ノードであってラベルではありません。挙げないでください。",
  "  例：「SS400」「ERL-01-31」「中棚」「耐荷重150kg」「棚のガタつき」「連結金具の増し締め」はノード（それぞれ材料・部品図面・品質特性・不具合事象・対策というラベルの個体）です。",
  "- 【既存ノード】に載っているものと同じ種類の具体物は、ノードです。ラベルにしないでください。",
  "- 迷ったら、そのラベルを付けることになるノードを文書から2つ以上挙げられるか考えてください。exampleNodes に、文書中でそのラベルが付く具体物の名前を書きます。挙げられないなら、それはラベルではありません。",
  "",
  "ラベル：",
  "- 既存ラベルの名前・同義語とまったく同じものは挙げないでください。",
  "- 既存ラベルと同じ意味と思われる別の呼び方（表記ゆれ・言い換え）は挙げてください。そのとき similarExistingLabel にその既存ラベル名、similarReason に理由を書きます。",
  "- 既存ラベルと意味が近いが別の概念だと思うものも、similarExistingLabel と理由を書いて挙げてください。",
  "- 既存に似たものがない新しい概念なら similarExistingLabel と similarReason は空文字にします。",
  "- nameEn に英名を書きます。",
  "",
  "リレーションシップタイプ：",
  "- 名前は下の【リレーションシップタイプの名前の書き方】に従います。nameEn に英名を書きます。",
  "- 始点(A)・終点(B)は、既存ラベル名か、この回答で挙げたラベル候補名のどちらかにします。",
  "- 始点・終点には、その関係が当てはまるいちばん一般的なラベルを使います。同じ関係を下位の種類ごとに繰り返して挙げないでください。",
  "- 既存タイプと同じ名前で同じ始点・終点のものは挙げないでください。",
  "",
  "【絶対の禁止】能動と受動、向きを入れ替えただけの言い換えのリレーションシップタイプは、決して挙げてはいけません。",
  "- 例：「AはBを愛している」があるなら「AはBに愛されている」は挙げない。「AはBを構成部品に持つ」があるなら「AはBの構成部品である」「AはBに含まれる」は挙げない。「AはBを担当する」があるなら「AはBに担当される」は挙げない。",
  "- 関係は1つの向きのタイプ1つで表し、逆から読みたいときは同じタイプを終点側からたどります（Cypher では (b)<-[:LOVES]-(a) のように書けます）。",
  "- 両方の向きを登録してはいけない理由：",
  "  1. データの整合性が崩れる：片方を消してもう片方を消し忘れると、データが矛盾する。",
  "  2. 無駄が増える：同じ事実のリレーションシップが2倍になり、性能が落ちる。",
  "  3. LLM 検索（GraphRAG）が混乱する：Cypher を作るときにどちらのタイプを使うべきか迷い、精度が落ちる。",
  "- 既存タイプについても、この回答の中のタイプどうしについても同じです。同じ関係を両方の向きで挙げず、どちらか一方（原則として能動の向き）だけにします。",
  "- 既存タイプのAとBを入れ替えれば表せる関係を、うっかり挙げそうになったときは、inverseOfExistingType にその既存タイプ名を書いてください（こちらで外します）。それ以外は空文字にします。",
  "",
  "- 既存タイプと同じ意味だと思うもの、近い意味のものは、similarExistingType にその既存タイプ名、similarReason に理由を書きます。似たものがなければ空文字にします。",
  "",
  "プロパティ定義（properties）：",
  "- ノードやリレーションシップが1件ごとに違う値を持つ属性で、文書にその値が書かれているもの（例：部品図面の「図番」「改訂日」、材料の「引張強さ」）を挙げます。",
  "- 付け先は、ラベル（targetKind=label）かリレーションシップタイプ（targetKind=relationshipType）です。targetName に、既存の名前か、この回答で挙げた候補の名前を書きます。",
  "- ほかのノードと結びつけたい対象（材料・規格・取引先など、ラベルで表せるもの）は、プロパティにせず、ノードとリレーションシップで表します。プロパティにしないでください。",
  "- 付け先の既存プロパティと同じ名前のものは挙げません。既存のプロパティの名前の付け方に揃えます。",
  `- dataType は ${PROPERTY_DATA_TYPES.map((t) => `「${t}」`).join("")}のどれかです。required は、その種類のどの個体にも必ず値があると言い切れるときだけ true にします。`,
  "",
  "成立条件の項目（conditionSlots）：",
  "- リレーションシップが「ある条件のときに限って」成り立つと文書に書かれているとき、その条件の対象データを挙げます（例：「気温が30℃以上のとき、AはBで発生する」なら、タイプ「AはBで発生する」に対象データ「気温」単位「℃」）。",
  "- 具体的な値（30℃以上など）は書きません。対象データ名（variable）と単位（unit。なければ空文字）だけにします。",
  "- relationshipType に、既存タイプ名か、この回答で挙げたタイプ候補名を書きます。そのタイプに既にある項目は挙げません。",
  "- 関係そのものを説明する属性（いつ登録したか、など）はプロパティです。成り立つかどうかを左右するものだけを成立条件の項目にします。",
  "",
  "evidence には根拠となる原文を短く抜き出してください。description は1〜2文で書きます。",
  "",
  REL_TYPE_NAMING_GUIDE,
  "",
  NAME_EN_GUIDE,
].join("\n")

const str = { type: "string" }

const SCHEMA_FORMAT = {
  type: "object",
  additionalProperties: false,
  required: ["labels", "relationshipTypes", "properties", "conditionSlots"],
  properties: {
    labels: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "nameEn", "description", "evidence", "exampleNodes", "similarExistingLabel", "similarReason"],
        properties: {
          name: str, nameEn: str, description: str, evidence: str,
          exampleNodes: { type: "array", items: str },
          similarExistingLabel: str, similarReason: str,
        },
      },
    },
    relationshipTypes: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "nameEn", "description", "evidence", "sourceLabel", "targetLabel", "inverseOfExistingType", "similarExistingType", "similarReason"],
        properties: {
          name: str, nameEn: str, description: str, evidence: str, sourceLabel: str, targetLabel: str,
          inverseOfExistingType: str, similarExistingType: str, similarReason: str,
        },
      },
    },
    properties: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "description", "dataType", "required", "targetKind", "targetName", "evidence"],
        properties: {
          name: str, description: str,
          dataType: { type: "string", enum: [...PROPERTY_DATA_TYPES] },
          required: { type: "boolean" },
          targetKind: { type: "string", enum: ["label", "relationshipType"] },
          targetName: str, evidence: str,
        },
      },
    },
    conditionSlots: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["variable", "unit", "description", "relationshipType", "evidence"],
        properties: { variable: str, unit: str, description: str, relationshipType: str, evidence: str },
      },
    },
  },
}

function schemaContextText({ labels, relTypes, nodes = [], relationships = [], propertyDefs = [] }: SchemaContext): string {
  const labelName = new Map(labels.map((l) => [l.id, l.name]))
  // ノードの例はラベルの組み合わせごとに数件ずつ。全件は要らない（何がノードかを示すため）
  const perLabel = new Map<string, number>()
  const sample: GraphNode[] = []
  for (const n of nodes) {
    if (n.status === "merged") continue
    const key = (n.labelIds ?? []).join(",")
    const count = perLabel.get(key) ?? 0
    if (count >= 5) continue
    perLabel.set(key, count + 1)
    sample.push(n)
  }
  const nodeText = sample.map((n) =>
    `- ${n.name}［${(n.labelIds ?? []).map((id) => labelName.get(id) ?? "?").join("・") || "ラベルなし"}］`,
  ).join("\n") || "（なし）"
  const projectKeys = propertyDefs.filter((d) => d.targetType === "project").map(propLabel)
  return `【既存ラベル】（名前・英名・同義語・説明・プロパティ）\n${labelsContextText(labels, propertyDefs)}` +
    `${projectKeys.length ? `\n（全ノード共通のプロパティ: ${projectKeys.join("、")}）` : ""}\n\n` +
    `【既存リレーションシップタイプ】（名前・英名・始点→終点のラベルペア・説明・プロパティ・成立条件の項目と、既存リレーションシップの例）\n` +
    `${relTypesContextText(labels, relTypes, relationships, propertyDefs)}\n\n` +
    `【既存ノード】（ノード＝個体の例。これらと同じ種類の具体物はラベルにしない）\n${nodeText}`
}

// 文書からスキーマの候補を挙げさせる。区切った部分ごとの答えをそのまま返す（取捨選択はチェックで行う）
export async function extractSchemaRaw(text: string, ctx: SchemaContext): Promise<SchemaRaw[]> {
  const chunks = splitText(text)
  const context = schemaContextText(ctx)
  const instruction = instructionBlock(ctx.instruction, "schema")
  return mapChunks(chunks, (chunk, i) =>
    callStructured<SchemaRaw>(
      SCHEMA_SYSTEM, `${context}\n\n${instruction}【文書】${partLabel(i, chunks.length)}\n${chunk}`, SCHEMA_FORMAT, ctx.signal,
    ), ctx.signal)
}

// ───────────────────────── グラフデータ抽出 ─────────────────────────

const GRAPH_SYSTEM = [
  "あなたはナレッジグラフの作成者です。文書を読み、決められたスキーマ（既存ラベル・既存リレーションシップタイプ）だけを使って、ノードとリレーションシップの候補を挙げます。スキーマにないラベルやタイプは使ってはいけません。",
  "",
  GRAPH_SCOPE_GUIDE,
  "",
  FOLLOW_EXISTING_GUIDE,
  "- 既存ノードと同じ種類・同じ細かさのものをノードにします。",
  "- 既存リレーションシップの例と同じ種類の事実を、同じタイプで結びます。",
  "",
  "ノード：",
  "- 文書に出てくる個々の具体物（型番・図番・固有名詞・個別の事例など）をノードとして挙げます。",
  "- labels には、そのノードに当てはまる既存ラベルの日本語の名前（英名ではなく）を、上位の種類のものも含めてすべて挙げます。【ラベルの付け方の実績】にある組み合わせは必ず守ります（例：「遠心ポンプ」を付けるなら「設備」も付ける）。上位のラベルが欠けると、そのノードはそのラベルを始点・終点とするリレーションシップに使えなくなります。",
  "- 【既存ラベル】の「同義語」は、文書中でそのラベルを指す別の呼び方です。文書で、ラベルの同義語が使われている場合、または同義語に「名」「名称」「型番」などが付いた項目名（例：ラベル「商品」の同義語「製品」に対して「製品名」）が使われている場合は、そのラベルを指すものとして読み替え、その値をそのラベルのノードにします（例：「製品名：アクトチェア」→ ラベル「商品」のノード「アクトチェア」）。",
  "- name は【既存ノード】の名前の付け方（表記・区切り記号・型番の書式・全角半角）に揃えた名前にします。sourceText には文書中での元の表記をそのまま書きます。",
  "- 文書の中だけで使う呼び分けの記号や番号（イ寸法・ロ寸法・ハ寸法、A部・B部、項目1、No.3 など）は、図や表の位置を指すただの目印で、それ自体は品質特性などの中身ではありません。ノード名にしないでください。",
  "  - 代わりに、その記号が指している中身を表す名前を、文書の同じ行・近くの記述（備考欄など）から取って name にします。例：表の行に「イ寸法」と、備考に「開き寸法」とあれば、name は「開き寸法」にし、sourceText に「イ寸法」と書きます。",
  "  - 中身を表す名前が文書のどこにも書かれていないときは、記号のままノードにせず、そのノードと、それを端とするリレーションシップは挙げません。",
  "- 既存ノードとまったく同じもの（同じ名前・同じラベル）は挙げないでください。",
  "- 既存ノードと同じものかもしれない別表記は、similarExistingNode にその既存ノード名、similarReason に理由を書いて挙げます。なければ空文字にします。",
  "- properties には、付けたラベルのプロパティ（と全ノード共通のプロパティ）のうち、文書に値が書かれているものだけを入れます。",
  "- 選択肢が添えてあるプロパティ（選択型）は、選択肢のどれかをそのまま値にします。文書の記述がどの選択肢にも当てはまらないときは、そのプロパティは入れません。",
  "",
  "カテゴリノード：",
  "- 文書が個々の具体物ではなく、ある種類全体について言い切っている事実（例：「支柱はJIS S1039に基づく」＝すべての支柱について言えること）は、その種類を表すカテゴリノードを始点・終点にして挙げます。",
  "- カテゴリノードは、name をラベル名そのもの（例：「支柱」）にし、labels にそのラベル（と上位のラベル）を挙げ、isCategory を true にします。それ以外のノードでは isCategory は false にします。",
  "- 個々の具体物についての事実を、カテゴリノードに付けてはいけません。種類全体について言い切っているときだけ使います。",
  "",
  "リレーションシップ：",
  "- 文書にはっきり書かれている事実だけを、始点ノード・タイプ・終点ノードの形で挙げます。推測で補いません。",
  "- startNode・endNode は、既存ノード名か、この回答で挙げたノード候補の name にします。",
  "- relationshipType には、既存リレーションシップタイプの日本語の名前（「AはB…」の形）をそのまま書きます。英名は書きません。始点ノードのラベルにペアの始点ラベル、終点ノードのラベルにペアの終点ラベルが含まれる組み合わせだけを挙げます。",
  "- 既存のリレーションシップと同じものは挙げないでください。",
  "- properties には、そのタイプのプロパティのうち、文書に値が書かれているものだけを入れます。選択肢が添えてあるもの（選択型）は、選択肢のどれかをそのまま値にし、当てはまらなければ入れません。",
  "- conditionSets には、その関係が成り立つ条件が文書にはっきり書かれているときだけ、そのタイプの「成立条件の項目」にある対象データ（variable）を使って値を入れます。条件がなければ空の配列にします。",
  "  - 1つのセットの中の条件は「かつ」です。「どれかを満たせば成立」という別々の条件の組は、セットを分けます（セット同士は「または」）。",
  `  - operator は ${CONDITION_OPERATORS.map((o) => `${o.value}（${o.label}）`).join("、")} のどれかです。`,
  "  - 比較の演算子は value、範囲（between・notBetween）は valueMin と valueMax、集合（in・notIn）は values に値を入れ、使わない欄は空文字・空の配列にします。単位は書かず数値や語だけを入れます。",
  "",
  "evidence には根拠となる原文を短く抜き出してください。",
].join("\n")

const keyValues = {
  type: "array",
  items: {
    type: "object",
    additionalProperties: false,
    required: ["key", "value"],
    properties: { key: str, value: str },
  },
}

const GRAPH_FORMAT = {
  type: "object",
  additionalProperties: false,
  required: ["nodes", "relationships"],
  properties: {
    nodes: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "sourceText", "labels", "isCategory", "properties", "evidence", "similarExistingNode", "similarReason"],
        properties: {
          name: str, sourceText: str,
          labels: { type: "array", items: str },
          isCategory: { type: "boolean" },
          properties: keyValues,
          evidence: str, similarExistingNode: str, similarReason: str,
        },
      },
    },
    relationships: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["startNode", "relationshipType", "endNode", "evidence", "properties", "conditionSets"],
        properties: {
          startNode: str, relationshipType: str, endNode: str, evidence: str,
          properties: keyValues,
          conditionSets: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["conditions"],
              properties: {
                conditions: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["variable", "operator", "value", "valueMin", "valueMax", "values"],
                    properties: {
                      variable: str,
                      operator: { type: "string", enum: CONDITION_OPERATORS.map((o) => o.value) },
                      value: str, valueMin: str, valueMax: str,
                      values: { type: "array", items: str },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
}

// 既存ノードの一覧は、名前の付け方の手本として渡す。多すぎるときはラベルごとに均して間引く。
const NODE_SAMPLE_LIMIT = 1500

function graphContextText(ctx: GraphContext, implied: Map<string, string[]>): string {
  const { labels, relTypes, nodes, relationships, propertyDefs } = ctx
  const labelName = new Map(labels.map((l) => [l.id, l.name]))
  const live = nodes.filter((n) => n.status !== "merged")
  const sample = live.length > NODE_SAMPLE_LIMIT ? live.filter((_, i) => i % Math.ceil(live.length / NODE_SAMPLE_LIMIT) === 0) : live
  const nodeText = sample.map((n) =>
    `- ${n.name}［${(n.labelIds ?? []).map((id) => labelName.get(id) ?? "?").join("・") || "ラベルなし"}］${n.aliases?.length ? `（別名: ${n.aliases.join("、")}）` : ""}`,
  ).join("\n") || "（なし）"
  const projectKeys = propertyDefs.filter((d) => d.targetType === "project").map(propLabel)
  const impliedText = [...implied].map(([x, ys]) =>
    `- 「${labelName.get(x) ?? "?"}」を付けたノードには、これまで必ず ${ys.map((y) => `「${labelName.get(y) ?? "?"}」`).join("")} も付いています`,
  ).join("\n") || "（なし）"
  return `【既存ラベル】（名前・英名・同義語・説明・プロパティ）\n${labelsContextText(labels, propertyDefs)}` +
    `${projectKeys.length ? `\n（全ノード共通のプロパティ: ${projectKeys.join("、")}）` : ""}\n\n` +
    `【既存リレーションシップタイプ】（名前・英名・始点→終点のラベルペア・説明・プロパティ・成立条件の項目と、既存リレーションシップの例）\n` +
    `${relTypesContextText(labels, relTypes, relationships, propertyDefs)}\n\n` +
    `【ラベルの付け方の実績】（既存ノードから読み取った組み合わせ。必ず守る）\n${impliedText}\n\n` +
    `【既存ノード】${sample.length < live.length ? `（${live.length}件のうち${sample.length}件）` : ""}（［］内がラベル。「${CATEGORY_LABEL_NAME}」が付いたものはカテゴリノード）\n${nodeText}`
}

// 文書からグラフデータの候補を挙げさせる。implied は【ラベルの付け方の実績】（チェック側で既存ノードから求めたもの）
export async function extractGraphRaw(text: string, ctx: GraphContext, implied: Map<string, string[]>): Promise<GraphRaw[]> {
  const chunks = splitText(text)
  const context = graphContextText(ctx, implied)
  const instruction = instructionBlock(ctx.instruction, "graph")
  return mapChunks(chunks, (chunk, i) =>
    callStructured<GraphRaw>(
      GRAPH_SYSTEM, `${context}\n\n${instruction}【文書】${partLabel(i, chunks.length)}\n${chunk}`, GRAPH_FORMAT, ctx.signal,
    ), ctx.signal)
}
