"use client"

import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

// 一覧のページ送り（SO部品摘要表の取り込みの一覧と同じ作り）。行が多くても画面が重くならないよう、1ページずつ描く
export const LIST_PAGE_SIZE = 200

const OFF = "disabled:opacity-100 disabled:border-dashed disabled:border-border disabled:bg-transparent disabled:text-muted-foreground/70 disabled:shadow-none"

export function ListPager({ page, total, onPage, pageSize = LIST_PAGE_SIZE }: {
  page: number
  total: number
  onPage: (page: number) => void
  pageSize?: number
}) {
  return (
    <div className="flex shrink-0 items-center gap-2">
      <span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
        {total === 0 ? "該当なし" : `${(page * pageSize + 1).toLocaleString()}〜${Math.min(total, (page + 1) * pageSize).toLocaleString()} 件目 ／ ${total.toLocaleString()} 件`}
      </span>
      <Button variant="outline" className={cn("h-7 px-3 text-xs", OFF)} disabled={page === 0} onClick={() => onPage(page - 1)}>前へ</Button>
      <Button variant="outline" className={cn("h-7 px-3 text-xs", OFF)} disabled={(page + 1) * pageSize >= total} onClick={() => onPage(page + 1)}>次へ</Button>
    </div>
  )
}
