#!/usr/bin/env bash
set -euo pipefail
echo "== typecheck =="; npx tsc --noEmit
# 測試執行時不讓背景 PR 更新 fork 真實的 `gh` 寫入使用者資料，也不讓解除安裝
# 呼叫 `launchctl` 停掉使用者正在跑的 helm serve。
export HELM_NO_REAL_PREFS=1
echo "== test + coverage =="; node --test --experimental-test-coverage "src/**/*.test.ts"
