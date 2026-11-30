import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { openDatabase } from '../db/native-binding.js'
import type { ParseSessionResult, ParsedMessage, ParsedSession } from '../types.js'
import { stripSpoolSystemPrelude } from './spool-prelude.js'

export const ANTIGRAVITY_INDEX_VERSION = 'antigravity-v1'

export interface AntigravitySummaryMeta {
  title: string
  cwd: string
  isSubagent: boolean
}

interface AntigravityToolCall {
  name?: string
  args?: Record<string, unknown>
}

interface AntigravityTranscriptRecord {
  step_index?: number
  source?: string
  type?: string
  status?: string
  created_at?: string
  content?: unknown
  model?: string
  thinking?: string
  tool_calls?: AntigravityToolCall[]
}

/** Resolve `<baseDir>/conversation_summaries.db` from a brain transcript path
 *  (`<baseDir>/brain/<conversation_id>/.system_generated/logs/transcript.jsonl`). */
export function getAntigravitySummaryDbPath(filePath: string): string | null {
  const logsDir = dirname(filePath)
  const systemGeneratedDir = dirname(logsDir)
  const convDir = dirname(systemGeneratedDir)
  const brainDir = dirname(convDir)
  if (basename(logsDir) !== 'logs' || basename(systemGeneratedDir) !== '.system_generated') {
    return null
  }
  const dbPath = join(dirname(brainDir), 'conversation_summaries.db')
  return existsSync(dbPath) ? dbPath : null
}

/** Extract the conversation UUID from `<root>/<uuid>/.system_generated/logs/transcript.jsonl`. */
export function extractAntigravitySessionUuid(filePath: string): string {
  const logsDir = dirname(filePath)
  const systemGeneratedDir = dirname(logsDir)
  const convDir = dirname(systemGeneratedDir)
  const candidate = basename(convDir)
  return candidate && candidate !== '.' && candidate !== '/' ? candidate : filePath
}

/** Load title, workspace cwd, and subagent flags for all conversations in an
 *  Antigravity `conversation_summaries.db` in one pass. Safe to call when the
 *  DB does not exist or is locked — returns an empty map on failure. */
export function loadAntigravitySummaryIndex(dbPath: string): Map<string, AntigravitySummaryMeta> {
  const index = new Map<string, AntigravitySummaryMeta>()
  if (!existsSync(dbPath)) return index

  let db: ReturnType<typeof openDatabase> | null = null
  try {
    db = openDatabase(dbPath, { readonly: true, fileMustExist: true })
    db.pragma('busy_timeout = 2000')

    const rows = db
      .prepare(
        `SELECT conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth
         FROM conversation_summaries`,
      )
      .all() as Array<{
      conversation_id: string
      title: string
      workspace_uris: string
      parent_conversation_id: string
      nesting_depth: number
    }>

    for (const row of rows) {
      if (!row.conversation_id) continue
      index.set(row.conversation_id, {
        title: (row.title ?? '').trim(),
        cwd: extractCwdFromWorkspaceUris(row.workspace_uris),
        isSubagent:
          (typeof row.parent_conversation_id === 'string' &&
            row.parent_conversation_id.trim().length > 0) ||
          (typeof row.nesting_depth === 'number' && row.nesting_depth > 0),
      })
    }

    // Backfill title/workspace for older conversations present in FTS but pruned
    // from conversation_summaries.
    try {
      const ftsRows = db
        .prepare(
          `SELECT conversation_id, title, workspace
           FROM conversations_fts
           WHERE title != '' OR workspace != ''`,
        )
        .all() as Array<{ conversation_id: string; title: string; workspace: string }>
      for (const row of ftsRows) {
        if (!row.conversation_id) continue
        const existing = index.get(row.conversation_id)
        if (!existing) {
          index.set(row.conversation_id, {
            title: (row.title ?? '').trim(),
            cwd: parseWorkspacePath(row.workspace),
            isSubagent: false,
          })
        } else {
          if (!existing.title && row.title?.trim()) existing.title = row.title.trim()
          if (!existing.cwd && row.workspace?.trim()) {
            existing.cwd = parseWorkspacePath(row.workspace)
          }
        }
      }
    } catch {
      /* conversations_fts table may not exist in minimal fixtures */
    }
  } catch {
    /* ignore locked/corrupt summary DB — transcript.jsonl alone is still indexable */
  } finally {
    try {
      db?.close()
    } catch {
      /* ignore */
    }
  }

  return index
}

function loadSingleSummaryMeta(
  filePath: string,
  sessionUuid: string,
): AntigravitySummaryMeta | null {
  const dbPath = getAntigravitySummaryDbPath(filePath)
  if (!dbPath) return null

  let db: ReturnType<typeof openDatabase> | null = null
  try {
    db = openDatabase(dbPath, { readonly: true, fileMustExist: true })
    db.pragma('busy_timeout = 2000')

    const row = db
      .prepare(
        `SELECT title, workspace_uris, parent_conversation_id, nesting_depth
         FROM conversation_summaries
         WHERE conversation_id = ?`,
      )
      .get(sessionUuid) as
      | {
          title: string
          workspace_uris: string
          parent_conversation_id: string
          nesting_depth: number
        }
      | undefined

    if (row) {
      return {
        title: (row.title ?? '').trim(),
        cwd: extractCwdFromWorkspaceUris(row.workspace_uris),
        isSubagent:
          (typeof row.parent_conversation_id === 'string' &&
            row.parent_conversation_id.trim().length > 0) ||
          (typeof row.nesting_depth === 'number' && row.nesting_depth > 0),
      }
    }

    try {
      const ftsRow = db
        .prepare(
          `SELECT title, workspace
           FROM conversations_fts
           WHERE conversation_id = ? AND (title != '' OR workspace != '')
           LIMIT 1`,
        )
        .get(sessionUuid) as { title: string; workspace: string } | undefined
      if (ftsRow) {
        return {
          title: (ftsRow.title ?? '').trim(),
          cwd: parseWorkspacePath(ftsRow.workspace),
          isSubagent: false,
        }
      }
    } catch {
      /* conversations_fts may not exist */
    }
  } catch {
    return null
  } finally {
    try {
      db?.close()
    } catch {
      /* ignore */
    }
  }

  return null
}

/** Parses an Antigravity conversation transcript (`transcript.jsonl`).
 *
 *  Each line is a step record (`USER_INPUT`, `PLANNER_RESPONSE`, `GENERIC`,
 *  `SYSTEM_MESSAGE`, `ERROR_MESSAGE`, `CHECKPOINT`). Only `USER_INPUT` and
 *  `PLANNER_RESPONSE` records are indexed: `GENERIC` carries raw tool outputs
 *  while `PLANNER_RESPONSE` already names and summarizes its `tool_calls`. */
export function loadAntigravitySession(
  filePath: string,
  options: { summaryMeta?: AntigravitySummaryMeta | null | undefined } = {},
): ParseSessionResult {
  const sessionUuid = extractAntigravitySessionUuid(filePath)
  const summaryMeta =
    options.summaryMeta !== undefined
      ? options.summaryMeta
      : loadSingleSummaryMeta(filePath, sessionUuid)

  if (summaryMeta?.isSubagent) return { kind: 'filtered' }

  const raw = readFileSync(filePath, 'utf8')
  const messages: ParsedMessage[] = []
  let model = ''

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const record = parsed as AntigravityTranscriptRecord

    const type = record.type
    if (type !== 'USER_INPUT' && type !== 'PLANNER_RESPONSE') continue

    const timestamp =
      typeof record.created_at === 'string' && record.created_at
        ? record.created_at
        : new Date().toISOString()
    const uuid =
      typeof record.step_index === 'number'
        ? `antigravity-${sessionUuid}-${record.step_index}`
        : `antigravity-${sessionUuid}-${messages.length}`

    if (type === 'USER_INPUT') {
      const contentText = cleanUserInput(typeof record.content === 'string' ? record.content : '')
      if (!contentText) continue
      messages.push({
        uuid,
        parentUuid: null,
        role: 'user',
        contentText,
        timestamp,
        isSidechain: false,
        toolNames: [],
        seq: messages.length,
      })
      continue
    }

    // PLANNER_RESPONSE
    if (typeof record.model === 'string' && record.model.trim()) {
      model = record.model.trim()
    }

    const prose = stripSpoolSystemPrelude(
      typeof record.content === 'string' ? record.content : '',
    ).trim()
    const toolNames = extractToolNames(record.tool_calls)
    const toolSummaries = summarizeToolCalls(record.tool_calls)

    const contentParts: string[] = []
    if (prose) contentParts.push(prose)
    if (toolSummaries.length > 0) contentParts.push(...toolSummaries)
    const contentText = contentParts.join('\n').trim()

    if (!contentText && toolNames.length === 0) continue

    messages.push({
      uuid,
      parentUuid: null,
      role: 'assistant',
      contentText,
      timestamp,
      isSidechain: false,
      toolNames,
      seq: messages.length,
      ...(toolNames.length > 0 && !prose ? { toolCallOnly: true } : {}),
    })
  }

  if (!messages.some((m) => m.role === 'user' || m.role === 'assistant')) {
    return { kind: 'skipped' }
  }

  const firstUserMessage = messages.find(
    (m) => m.role === 'user' && m.contentText.trim().length > 0,
  )
  const title =
    summaryMeta?.title?.trim() || firstUserMessage?.contentText.trim().slice(0, 120) || '(no title)'
  const cwd = summaryMeta?.cwd ?? ''

  const timestamps = messages
    .map((m) => m.timestamp)
    .filter(Boolean)
    .sort()

  return {
    kind: 'parsed',
    session: {
      source: 'antigravity',
      sessionUuid,
      filePath,
      title,
      cwd,
      model,
      startedAt: timestamps[0] ?? new Date().toISOString(),
      endedAt: timestamps[timestamps.length - 1] ?? new Date().toISOString(),
      messages,
    },
  }
}

export function parseAntigravitySession(filePath: string): ParsedSession | null {
  try {
    const result = loadAntigravitySession(filePath)
    return result.kind === 'parsed' ? result.session : null
  } catch {
    return null
  }
}

/** Strip Antigravity wrapper tags (`<USER_REQUEST>`, `<ADDITIONAL_METADATA>`,
 *  `<USER_SETTINGS_CHANGE>`) so titles and FTS only see what the user typed. */
function cleanUserInput(raw: string): string {
  let text = stripTagBlock(raw, 'ADDITIONAL_METADATA')
  text = stripTagBlock(text, 'USER_SETTINGS_CHANGE')

  const openTag = '<USER_REQUEST>'
  const closeTag = '</USER_REQUEST>'
  const openIdx = text.indexOf(openTag)
  const closeIdx = openIdx !== -1 ? text.indexOf(closeTag, openIdx + openTag.length) : -1
  if (openIdx !== -1 && closeIdx !== -1) {
    text = text.slice(openIdx + openTag.length, closeIdx)
  }

  return stripSpoolSystemPrelude(text).trim()
}

function stripTagBlock(text: string, tagName: string): string {
  const openTag = `<${tagName}>`
  const closeTag = `</${tagName}>`
  let result = text
  let open = result.indexOf(openTag)
  while (open !== -1) {
    const close = result.indexOf(closeTag, open + openTag.length)
    if (close === -1) break
    result = result.slice(0, open) + result.slice(close + closeTag.length)
    open = result.indexOf(openTag)
  }
  return result
}

function extractToolNames(toolCalls: unknown): string[] {
  if (!Array.isArray(toolCalls)) return []
  return Array.from(
    new Set(
      toolCalls
        .map((tc) => {
          if (!tc || typeof tc !== 'object') return undefined
          const name = (tc as AntigravityToolCall).name
          return typeof name === 'string' && name.trim().length > 0 ? name.trim() : undefined
        })
        .filter((name): name is string => typeof name === 'string'),
    ),
  )
}

function summarizeToolCalls(toolCalls: unknown): string[] {
  if (!Array.isArray(toolCalls)) return []
  const summaries: string[] = []
  for (const tc of toolCalls) {
    if (!tc || typeof tc !== 'object') continue
    const { name, args } = tc as AntigravityToolCall
    const summary = summarizeToolCall(name, args)
    if (summary) summaries.push(summary)
  }
  return summaries
}

function unwrapArgString(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (typeof parsed === 'string') return parsed.trim()
    } catch {
      /* fall through */
    }
  }
  return trimmed
}

function summarizeToolCall(name: string | undefined, args: unknown): string {
  const tool = typeof name === 'string' && name.trim() ? name.trim() : 'tool'
  const record = args && typeof args === 'object' ? (args as Record<string, unknown>) : null
  if (!record) return tool

  const str = (key: string): string => unwrapArgString(record[key])

  if (tool === 'run_command') {
    const cmd = str('CommandLine') || str('command')
    if (cmd) return `$ ${cmd.split('\n')[0]!.slice(0, 160)}`
  }

  const path =
    str('Path') ||
    str('AbsolutePath') ||
    str('TargetFile') ||
    str('path') ||
    str('file_path') ||
    str('filePath')
  if (path) return path

  const query = str('Query') || str('query') || str('Pattern') || str('pattern')
  if (query) {
    const dir = str('SearchPath') || str('SearchDirectory')
    return dir ? `${query} (${dir})` : query.split('\n')[0]!.slice(0, 160)
  }

  const fallback = str('focus') || str('toolSummary') || str('url') || str('Url')
  if (fallback) return fallback.split('\n')[0]!.slice(0, 160)

  return tool
}

function extractCwdFromWorkspaceUris(workspaceUris: string | null | undefined): string {
  if (!workspaceUris || !workspaceUris.trim()) return ''
  try {
    const parsed = JSON.parse(workspaceUris)
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item !== 'string') continue
        const path = parseWorkspacePath(item)
        if (path) return path
      }
    }
  } catch {
    return parseWorkspacePath(workspaceUris)
  }
  return ''
}

function parseWorkspacePath(value: string | null | undefined): string {
  if (!value) return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('file://')) {
    try {
      return fileURLToPath(trimmed)
    } catch {
      return decodeURIComponent(trimmed.replace(/^file:\/\//, ''))
    }
  }
  if (trimmed.startsWith('/')) return trimmed
  return ''
}
