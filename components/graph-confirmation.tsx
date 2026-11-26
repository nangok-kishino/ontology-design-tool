import { Badge } from "@/components/ui/badge"
import { Tooltip } from "@/components/ui/tooltip"
import { formatConfirmDateTime } from "@/lib/confirmation"
import type { GraphConfirmation } from "@/lib/graph-confirmation"

// グラフデータ（ノード／リレーションシップ）一覧の「確認」列。名寄せ列と同じ見た目の 未／済。
export function GraphConfirmationBadge({ status }: { status: GraphConfirmation }) {
  if (!status.confirmed) {
    return <Badge variant="outline" className="font-normal">未</Badge>
  }
  return (
    <Tooltip
      content={
        <div className="space-y-0.5">
          <p className="whitespace-nowrap">最終確認日　{formatConfirmDateTime(status.at)}</p>
          {status.by && <p>確認者　{status.by}</p>}
        </div>
      }
    >
      <Badge variant="secondary" className="font-normal">済</Badge>
    </Tooltip>
  )
}

// 詳細パネルの基本情報に出す1行。済のときだけ最終確認日と確認した人を出す。
export function GraphConfirmationLine({ status }: { status: GraphConfirmation }) {
  if (!status.confirmed) return null
  return (
    <p>
      最終確認日 {formatConfirmDateTime(status.at)}
      {status.by && `（${status.by}）`}
    </p>
  )
}
