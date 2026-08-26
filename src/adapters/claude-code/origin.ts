import type { SessionOrigin } from '../../types.ts'

/**
 * 黑名單而不是白名單。
 *
 * 「只收 `cli`」會讓 Claude Code 之後新增的任何互動 entrypoint 值整批從看板上
 * 消失，而 `table.ts:131-135` 的註解已經寫過這是這塊看板最糟的失敗模式：
 * 使用者不會知道自己在找的東西為什麼不見了。多列一個程式跑的 session 只是多
 * 一列。
 */
export function originOfEntrypoint(entrypoint: string | null): SessionOrigin {
  if (entrypoint === null || entrypoint === '') return 'unknown'
  return entrypoint.startsWith('sdk') ? 'programmatic' : 'interactive'
}
