import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readTranscriptDigest, DEFAULT_LIMITS } from './transcript.ts'
import { tempDir } from '../../temp-dir.ts'

function jsonl(records: object[]): string {
  const dir = tempDir('helm-tr-')
  const f = join(dir, 's.jsonl')
  writeFileSync(f, records.map((r) => JSON.stringify(r)).join('\n') + '\n')
  return f
}

const userText = (text: string, ts: string) => ({
  type: 'user', timestamp: ts, cwd: '/p', gitBranch: 'main',
  message: { content: [{ type: 'text', text }] },
})

const userStringContent = (text: string, ts: string) => ({
  type: 'user', timestamp: ts, message: { content: text },
})

const toolUse = (name: string, input: object, ts: string) => ({
  type: 'assistant', timestamp: ts,
  message: { content: [{ type: 'tool_use', name, input }] },
})

test('抽出純文字 user prompt', () => {
  const f = jsonl([
    userText('修好登入流程', '2026-08-11T01:00:00.000Z'),
    userText('繼續跑最終 review', '2026-08-11T02:00:00.000Z'),
  ])
  assert.deepEqual(readTranscriptDigest(f).prompts, ['修好登入流程', '繼續跑最終 review'])
})

test('message.content 為字串時也能抽出', () => {
  const f = jsonl([userStringContent('目前狀況？', '2026-08-11T01:00:00.000Z')])
  assert.deepEqual(readTranscriptDigest(f).prompts, ['目前狀況？'])
})

test('排除 tool_result 內容，不當成使用者說的話', () => {
  const f = jsonl([{
    type: 'user', timestamp: '2026-08-11T01:00:00.000Z',
    message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '一堆輸出' }] },
  }])
  assert.deepEqual(readTranscriptDigest(f).prompts, [])
})

test('排除 isMeta 標記的注入內容 —— 即使它不以尖括號開頭', () => {
  // 實測：圖片 caption 與 skill 重載訊息都不以 < 開頭，只靠前綴會漏 35%
  const f = jsonl([
    { ...userText('[Image: original 1080x2400, displayed at 900x2000.]', '2026-08-11T01:00:00.000Z'), isMeta: true },
    { ...userText('(Re-invocation of /superpowers:brainstorming)', '2026-08-11T01:30:00.000Z'), isMeta: true },
    userText('實機測試', '2026-08-11T02:00:00.000Z'),
  ])
  assert.deepEqual(readTranscriptDigest(f).prompts, ['實機測試'])
})

test('尖括號規則作為補強，涵蓋沒有 isMeta 標記的舊格式', () => {
  const f = jsonl([
    userText('<task-notification><task-id>abc</task-id></task-notification>', '2026-08-11T01:00:00.000Z'),
    userText('真的使用者訊息', '2026-08-11T02:00:00.000Z'),
  ])
  assert.deepEqual(readTranscriptDigest(f).prompts, ['真的使用者訊息'])
})

test('isMeta 為 false 的內容照常保留', () => {
  const f = jsonl([
    { ...userText('這是我打的字', '2026-08-11T01:00:00.000Z'), isMeta: false },
  ])
  assert.deepEqual(readTranscriptDigest(f).prompts, ['這是我打的字'])
})

test('只保留最後 N 則 prompt', () => {
  const many = Array.from({ length: 30 }, (_, i) =>
    userText(`p${i}`, `2026-08-11T01:00:${String(i).padStart(2, '0')}.000Z`))
  const d = readTranscriptDigest(jsonl(many), { prompts: 5, files: 50, tools: 3 })
  assert.deepEqual(d.prompts, ['p25', 'p26', 'p27', 'p28', 'p29'])
})

test('從 Edit/Write 的 tool_use 抽出碰過的檔案並去重', () => {
  const f = jsonl([
    toolUse('Edit', { file_path: '/p/a.ts' }, '2026-08-11T01:00:00.000Z'),
    toolUse('Write', { file_path: '/p/b.ts' }, '2026-08-11T01:01:00.000Z'),
    toolUse('Edit', { file_path: '/p/a.ts' }, '2026-08-11T01:02:00.000Z'),
    toolUse('Read', { file_path: '/p/c.ts' }, '2026-08-11T01:03:00.000Z'),
  ])
  assert.deepEqual(readTranscriptDigest(f).touchedFiles, ['/p/a.ts', '/p/b.ts'])
})

test('最後 N 筆工具呼叫，Bash 保留完整指令', () => {
  const f = jsonl([
    toolUse('Read', { file_path: '/x' }, '2026-08-11T01:00:00.000Z'),
    toolUse('Bash', { command: 'npm test -- --watch=false' }, '2026-08-11T01:01:00.000Z'),
  ])
  const d = readTranscriptDigest(f, { prompts: 20, files: 50, tools: 2 })
  assert.equal(d.recentTools.length, 2)
  assert.equal(d.recentTools[1]?.name, 'Bash')
  assert.equal(d.recentTools[1]?.summary, 'npm test -- --watch=false')
})

test('非 Bash 工具的 summary 取檔案路徑或縮短的輸入', () => {
  const f = jsonl([toolUse('Edit', { file_path: '/p/long/path.ts' }, '2026-08-11T01:00:00.000Z')])
  assert.equal(readTranscriptDigest(f).recentTools[0]?.summary, '/p/long/path.ts')
})

test('lastTs 取最後一筆有時間戳的記錄', () => {
  const f = jsonl([
    userText('a', '2026-08-11T01:00:00.000Z'),
    { type: 'ai-title', aiTitle: 'Clone codebase' },
    userText('b', '2026-08-11T03:00:00.000Z'),
  ])
  assert.equal(readTranscriptDigest(f).lastTs, Date.parse('2026-08-11T03:00:00.000Z'))
})

test('gitBranch 取最後一筆有記錄的值', () => {
  const f = jsonl([
    { ...userText('a', '2026-08-11T01:00:00.000Z'), gitBranch: 'old' },
    { ...userText('b', '2026-08-11T02:00:00.000Z'), gitBranch: 'feature/x' },
  ])
  assert.equal(readTranscriptDigest(f).gitBranch, 'feature/x')
})

test('畸形行被跳過，不影響其餘解析', () => {
  const dir = tempDir('helm-tr-')
  const f = join(dir, 's.jsonl')
  writeFileSync(f, `{壞掉\n${JSON.stringify(userText('好的', '2026-08-11T01:00:00.000Z'))}\n`)
  assert.deepEqual(readTranscriptDigest(f).prompts, ['好的'])
})

test('檔案不存在時回傳空 digest 而不拋錯', () => {
  const d = readTranscriptDigest('/nonexistent/x.jsonl')
  assert.deepEqual(d, {
    prompts: [], touchedFiles: [], recentTools: [], lastTs: null, gitBranch: null,
  })
})

test('Regression: malformed text block（缺 text 欄位或型別錯誤）不拋錯', () => {
  // 回歸測試：zod passthrough 允許 {type:'text'} 或 {type:'text', text:123}
  // 通過，但舊的 cast 會讓 isHumanText 收到 undefined 並拋 TypeError。
  const f = jsonl([
    {
      type: 'user', timestamp: '2026-08-11T01:00:00.000Z',
      message: { content: [
        { type: 'text' }, // 缺 text
        { type: 'text', text: 123 }, // 型別錯誤
        { type: 'text', text: '真的訊息' }, // 正常
      ] },
    },
  ])
  const d = readTranscriptDigest(f)
  assert.deepEqual(d.prompts, ['真的訊息'])
})

test('Regression: malformed tool_use block（input 不是 object）不拋錯', () => {
  // 回歸測試：{type:'tool_use', input:'not-an-object'} 落到 OtherBlock
  // 舊的 filter((b): b is ToolUse => b.type === 'tool_use') 型別述詞無 runtime 檢查
  // 所以會把錯誤的 block 當作 ToolUse，導致 input 是字串、然後取 input['file_path']
  // 時得到 undefined。新版本用 safeParse 會正確跳過它。
  const f = jsonl([
    {
      type: 'assistant', timestamp: '2026-08-11T01:00:00.000Z',
      message: { content: [
        { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }, // 正常
        { type: 'tool_use', name: 'Edit', input: 'not-an-object' }, // 型別錯誤
        { type: 'tool_use', name: 'Read', input: { file_path: '/p/x.ts' } }, // 正常
      ] },
    },
  ])
  const d = readTranscriptDigest(f)
  assert.equal(d.recentTools.length, 2) // 只有兩個正常的
  assert.equal(d.recentTools[0]?.name, 'Bash')
  assert.equal(d.recentTools[1]?.name, 'Read')
})

test('DEFAULT_LIMITS 對應規格 §8 的 20 / 50 / 3', () => {
  assert.deepEqual(DEFAULT_LIMITS, { prompts: 20, files: 50, tools: 3 })
})

test('工具呼叫數增加十倍時解析成長速度維持近似線性，不驗絕對速度', () => {
  // 用相差十倍的輸入比較成長速度，才能抓到二次方退化而不依賴機器當下的速度。
  // 每筆都帶同樣的大 payload，避免只量到小輸入的固定成本。
  const big = 'x'.repeat(500)
  const recordsFor = (count: number) => Array.from({ length: count }, (_, i) => ({
    type: 'assistant',
    timestamp: '2026-08-11T00:00:00.000Z',
    message: {
      content: [{
        type: 'tool_use',
        name: 'Write',
        input: { file_path: '/f' + i + '.ts', content: big },
      }],
    },
  }))
  const smallN = 2_000
  const largeN = smallN * 10
  const smallPath = jsonl(recordsFor(smallN))
  const largePath = jsonl(recordsFor(largeN))
  const timed = (path: string) => {
    const started = performance.now()
    const digest = readTranscriptDigest(path)
    return { digest, elapsed: performance.now() - started }
  }
  const small = timed(smallPath)
  const large = timed(largePath)

  assert.equal(large.digest.recentTools.length, 3)
  assert.equal(large.digest.recentTools[2]?.summary, '/f19999.ts')
  const linearScale = largeN / smallN
  // headroom 從 1.5 放寬到 3.5，因為 1.5 讓這條測試在整套並行跑時偶發失敗
  // （2026-09-08 實測：整套八次失敗一次，單獨跑那個檔案五次全過，在沒有這
  // 個分支任何改動的 main 上也重現得出來）。
  //
  // 門檻夾在兩個實測值之間，兩邊的餘裕都寫在這裡供以後重新判斷：
  //
  //   雜訊上限 18.4 ← 35 倍門檻 → 50 二次方
  //           （1.9 倍餘裕）  （1.4 倍餘裕）
  //
  // 雜訊那側：無負載時比值 10.7、最壞單次 12.2；整套負載下即使交錯量測各取
  // 最小值仍會到 18.3；實際失敗過的兩次是 16.9 與 18.4。
  // 二次方那側：用一個刻意寫成二次方的替身量出來是 50.1（線性替身是 13.2）。
  // 那是替身不是這個函式本身，所以 50 這個數字比 18.4 那側粗。
  //
  // 設不緊的原因是牆鐘在滿載時不可靠，而這點沒有便宜的解法。試過兩個都不
  // 成立：交錯取最小值仍會到 18.3；改數 JSON.stringify 的位元組數看起來完美
  // （比值精確 10.0000、零變異）但那些呼叫全部來自 zod 的錯誤訊息格式化，
  // 與被守的解析複雜度無關，是會永遠綠的假指標。
  const headroom = 3.5
  const limit = small.elapsed * linearScale * headroom
  assert.ok(
    large.elapsed <= limit,
    '解析成長速度超出線性預期，不是絕對速度門檻：N ' + smallN + ' 花 ' + small.elapsed.toFixed(0)
      + 'ms，N ' + largeN + ' 花 ' + large.elapsed.toFixed(0) + 'ms；'
      + '允許以小輸入實測值推導的 ' + (linearScale * headroom).toFixed(0)
      + ' 倍門檻。',
  )
})

test('touchedFiles 去重後仍受上限約束', () => {
  const lines = Array.from({ length: 300 }, (_, i) => ({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: `/f${i}.ts` } }] },
  }))
  const digest = readTranscriptDigest(jsonl(lines))
  assert.equal(digest.touchedFiles.length, 50)
})

test('同一個檔案被碰很多次只算一次', () => {
  const lines = Array.from({ length: 10 }, () => ({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/same.ts' } }] },
  }))
  const digest = readTranscriptDigest(jsonl(lines))
  assert.deepEqual(digest.touchedFiles, ['/same.ts'])
})
