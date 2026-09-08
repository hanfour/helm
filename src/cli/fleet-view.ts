import { stripVTControlCharacters } from 'node:util'
import { aggregateStatus } from '../session-status.ts'
import { STALE_MS, PEER_ABANDON_MS } from '../serve/config.ts'
import type { MergedMachine, MergedPayload } from '../serve/merge.ts'
import type { FleetProject, FleetSession } from '../serve/payload.ts'
import { sanitizeForTerminal } from '../render/sanitize.ts'
import { renderProjectRows, summaryCounts, type RowProject, type RowSession } from '../render/rows.ts'
import type { RenderOptions } from '../render/table.ts'

function toRowSession(s: FleetSession): RowSession {
  return {
    lifecycle: s.lifecycle,
    // toPayload 改名過；只在這裡轉回來，避免把低信心結束當成事實。
    lifecycleConfidence: s.confidence,
    nativeStatus: s.nativeStatus,
    idleSince: s.idleSince,
  }
}

function toRowProject(p: FleetProject, machineNow: number): RowProject {
  const sessions = p.sessions.map(toRowSession)
  return {
    // 先移除完整終端機指令，再把殘餘控制字元換成可見符號。
    name: sanitizeForTerminal(stripVTControlCharacters(p.name)),
    pinned: p.pinned,
    lastActivityMs: p.lastActivityMs,
    aggregateStatus: aggregateStatus(sessions, machineNow),
    sessionCount: sessions.length,
    sessions,
  }
}

/** 每台先用自己的鐘分桶，再合併總計；不能先攤平成一份 session 清單。 */
export function machineSections(merged: MergedPayload, opts: RenderOptions): string {
  const counts = new Map<string, { count: number; guess: boolean }>()
  let projectCount = 0
  const sections = merged.machines.map((machine) => {
    const heading = machineHeading(machine)
    if (machine.state !== 'ok' || machine.payload === null
      || (!machine.self && machine.ageMs > PEER_ABANDON_MS)) return heading
    const machineNow = machine.payload.generatedAt + machine.ageMs
    const machineOpts = { ...opts, nowMs: machineNow }
    const projects = machine.payload.projects.map((p) => toRowProject(p, machineNow))
    projectCount += projects.length
    for (const [label, bucket] of summaryCounts(projects, machineOpts)) {
      const previous = counts.get(label)
      counts.set(label, { count: (previous?.count ?? 0) + bucket.count, guess: (previous?.guess ?? false) || bucket.guess })
    }
    const rows = renderProjectRows(projects, machineOpts)
    return `${heading}\n${rows || '沒有找到符合條件的專案。'}`
  })
  // 固定跨機器桶順序，避免第一台的狀態左右總計順序。
  const order = ['已中斷', '跑完了', '執行中', '等輸入', '沒有動靜', '已結束']
  const parts = order.flatMap((label) => {
    const bucket = counts.get(label)
    return bucket === undefined ? [] : [`${label} ${bucket.count}${bucket.guess ? '?' : ''}`]
  })
  sections.push(`${projectCount} 個專案${parts.length === 0 ? '' : `・${parts.join('・')}`}`)
  if (merged.peersError !== null) {
    sections.push(`peers.json：${sanitizeForTerminal(stripVTControlCharacters(merged.peersError))}`)
  }
  return `${sections.join('\n\n')}\n`
}

function machineHeading(machine: MergedMachine): string {
  if (machine.state === 'error') {
    return `${machine.name}：${sanitizeForTerminal(stripVTControlCharacters(machine.error ?? '算不出這台機器的狀態'))}`
  }
  if (machine.state === 'unreachable' || (!machine.self && machine.ageMs > PEER_ABANDON_MS)) {
    return machine.lastOkAt === null
      ? `${machine.name} 還沒問到`
      : `${machine.name} 問不到 · 最後成功 ${ageLabel(machine.ageMs)}`
  }
  if (machine.self) return machine.name
  return `${machine.name}  ${machine.ageMs > STALE_MS ? '⚠ ' : ''}${ageLabel(machine.ageMs)}`
}

function ageLabel(ageMs: number): string {
  if (ageMs < 60_000) return `${Math.floor(ageMs / 1_000)} 秒前`
  if (ageMs < 3_600_000) return `${Math.floor(ageMs / 60_000)} 分鐘前`
  if (ageMs < 86_400_000) return `${Math.floor(ageMs / 3_600_000)} 小時前`
  return `${Math.floor(ageMs / 86_400_000)} 天前`
}
