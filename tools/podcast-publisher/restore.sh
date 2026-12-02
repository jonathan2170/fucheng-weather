#!/usr/bin/env bash
# Podcast 發布失敗時，把輸出資料夾還原成上一個提交（#197；由 fucheng-weather 的 publish.yml 呼叫，見 SYNC.md）。
#
# 用法：bash tools/podcast-publisher/restore.sh site/podcast/v1/
# 結束碼：0＝資料夾與上一個提交逐檔一致（可以提交）；非 0＝還原失敗或無法確認，**呼叫端必須停止、不提交**。
#
# 規則：
# - 每一個 Git 指令都獨立執行並檢查結束碼（不放在 `test`／`[ ]` 的命令替換裡，避免外層只拿到字串測試的結束碼）。
# - 只有「首次發布、還沒有任何追蹤中的檔」可以跳過 checkout；有追蹤檔就必須還原成功。
# - 最後再以 git diff 與 git status 驗證；兩個查詢本身失敗也算失敗（不把「沒有輸出」當成「一致」）。
set -euo pipefail

dir="${1:?用法：restore.sh <輸出資料夾>}"

# 指派敘述的結束碼就是命令替換的結束碼：git ls-files 失敗時 set -e 會停止
tracked="$(git ls-files -- "$dir")"
if [ -n "$tracked" ]; then
  git checkout -- "$dir"
fi
git clean -fdq -- "$dir"

# 已追蹤的檔與上一個提交一致（結束碼 1＝有差異、其他＝查詢失敗，兩者都停止）
git diff --quiet HEAD -- "$dir"

# 沒有未追蹤或未提交的檔：先獨立執行查詢（失敗就停止），再判斷輸出
status="$(git status --porcelain --untracked-files=all -- "$dir")"
if [ -n "$status" ]; then
  echo "podcast 輸出資料夾還原後仍與上一個提交不一致，停止（不提交）" >&2
  exit 1
fi
