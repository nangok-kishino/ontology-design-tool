// 名寄せの画面で組み替えた結果（最後のグループ）を、開いたときの状態（今のグループ）と比べ、
// 確定したときに行う処理（代表の入れ替え・統合の解除・統合）の手順にする。
//
//   initialRep：開いたときの各ノードの代表（別名なら代表の id、代表・単独なら null）
//   finalRep  ：組み替えた後の各ノードの代表（同じ形）
//
// 手順の順番：
//   1. 代表の入れ替え（swap）：最後の代表 F が、開いたときは P の別名で、P が最後も F のグループにいるとき。
//      ラベル・プロパティなどを P から引き継ぐので、統合の解除と統合ではなく入れ替えにする
//   2. 統合の解除（unmerge）：別名のうち、最後のグループの代表が、今の代表（統合で移る先も含めて）と違うもの
//   3. 統合（merge）：代表・単独で、最後は別のノードの別名になるもの。グループの代表なら、その別名ノードもサーバーが付け直す
export type ResolutionStep =
  | { action: "swap"; aliasId: string; canonicalId: string }
  | { action: "unmerge"; nodeId: string }
  | { action: "merge"; loserId: string; canonicalId: string }

export function planResolution(
  initialRep: Map<string, string | null>,
  finalRep: Map<string, string | null>,
): ResolutionStep[] {
  const steps: ResolutionStep[] = []
  const cur = new Map(initialRep)
  const fin = (id: string) => finalRep.get(id) ?? null

  // 1. 代表の入れ替え
  for (const [f, rep] of finalRep) {
    if (rep !== null) continue
    const p = cur.get(f) ?? null
    if (p === null || fin(p) !== f) continue
    steps.push({ action: "swap", aliasId: f, canonicalId: p })
    for (const [id, r] of cur) if (r === p) cur.set(id, f)
    cur.set(f, null)
    cur.set(p, f)
  }

  // 2. 統合の解除。今の代表 r が最後は別のノードへ統合されるなら、別名ノードもその先へ移る（サーバーが付け直す）
  const projected = (id: string) => {
    const r = cur.get(id) ?? null
    if (r === null) return null
    return fin(r) ?? r
  }
  for (const id of [...cur.keys()]) {
    if ((cur.get(id) ?? null) === null) continue
    if (projected(id) === fin(id)) continue
    steps.push({ action: "unmerge", nodeId: id })
    cur.set(id, null)
  }

  // 3. 統合。グループの代表を先に統合する（別名ノードの付け直しはサーバーが行う）
  const reps = [...cur.keys()].filter((id) => (cur.get(id) ?? null) === null && fin(id) !== null)
  const hasChildren = (id: string) => [...cur.values()].some((r) => r === id)
  reps.sort((a, b) => Number(hasChildren(b)) - Number(hasChildren(a)))
  for (const id of reps) {
    const target = fin(id)!
    steps.push({ action: "merge", loserId: id, canonicalId: target })
    for (const [x, r] of cur) if (r === id) cur.set(x, target)
    cur.set(id, target)
  }
  return steps
}
