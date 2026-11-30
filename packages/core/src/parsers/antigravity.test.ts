import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import {
  extractAntigravitySessionUuid,
  loadAntigravitySession,
  loadAntigravitySummaryIndex,
  parseAntigravitySession,
} from './antigravity.js'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'spool-antigravity-test-'))
  tempDirs.push(dir)
  return dir
}

function writeTranscript(baseDir: string, convId: string, records: unknown[]): string {
  const logsDir = join(baseDir, 'brain', convId, '.system_generated', 'logs')
  mkdirSync(logsDir, { recursive: true })
  const filePath = join(logsDir, 'transcript.jsonl')
  writeFileSync(filePath, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  return filePath
}

function createSummaryDb(
  baseDir: string,
  rows: Array<{
    conversation_id: string
    title?: string
    workspace_uris?: string
    parent_conversation_id?: string
    nesting_depth?: number
  }>,
): string {
  const dbPath = join(baseDir, 'conversation_summaries.db')
  const db = new Database(dbPath)
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      workspace_uris TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0
    );
  `)
  const insert = db.prepare(
    `INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth)
     VALUES (?, ?, ?, ?, ?)`,
  )
  for (const row of rows) {
    insert.run(
      row.conversation_id,
      row.title ?? '',
      row.workspace_uris ?? '',
      row.parent_conversation_id ?? '',
      row.nesting_depth ?? 0,
    )
  }
  db.close()
  return dbPath
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('antigravity parser', () => {
  it('extracts conversation uuid from brain transcript path', () => {
    const filePath =
      '/Users/test/.gemini/antigravity/brain/3f159845-b6a8-4f93-8e14-51871b8094ff/.system_generated/logs/transcript.jsonl'
    expect(extractAntigravitySessionUuid(filePath)).toBe('3f159845-b6a8-4f93-8e14-51871b8094ff')
  })

  it('parses USER_INPUT and PLANNER_RESPONSE, strips wrapper tags, and reads summary metadata', () => {
    const baseDir = makeTempDir()
    const convId = '11111111-2222-3333-4444-555555555555'
    createSummaryDb(baseDir, [
      {
        conversation_id: convId,
        title: 'Refactor Plugin Manager',
        workspace_uris: JSON.stringify(['file:///Users/test/my-repo']),
      },
    ])

    const filePath = writeTranscript(baseDir, convId, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-11-30T10:00:00Z',
        content:
          '<USER_REQUEST>\nFix the login bug\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-30T18:00:00+08:00.\n</ADDITIONAL_METADATA>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-30T10:00:05Z',
        model: 'gemini-4-neon-medium',
        tool_calls: [
          { name: 'read_file', args: { Path: '"/Users/test/my-repo/src/auth.ts"' } },
          { name: 'run_command', args: { CommandLine: '"pnpm test"' } },
        ],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-11-30T10:00:06Z',
        content: 'Created At: ... raw tool output ignored',
      },
      {
        step_index: 3,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-11-30T10:00:07Z',
        content: 'Internal reminder',
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-30T10:00:10Z',
        model: 'gemini-4-neon-medium',
        content: 'Fixed the token check in auth.ts.',
      },
    ])

    const session = parseAntigravitySession(filePath)
    expect(session).not.toBeNull()
    expect(session!.source).toBe('antigravity')
    expect(session!.sessionUuid).toBe(convId)
    expect(session!.title).toBe('Refactor Plugin Manager')
    expect(session!.cwd).toBe('/Users/test/my-repo')
    expect(session!.model).toBe('gemini-4-neon-medium')
    expect(session!.startedAt).toBe('2026-11-30T10:00:00Z')
    expect(session!.endedAt).toBe('2026-11-30T10:00:10Z')

    expect(session!.messages).toHaveLength(3)
    expect(session!.messages[0]).toMatchObject({
      uuid: `antigravity-${convId}-0`,
      role: 'user',
      contentText: 'Fix the login bug',
      toolNames: [],
    })
    expect(session!.messages[1]).toMatchObject({
      uuid: `antigravity-${convId}-1`,
      role: 'assistant',
      contentText: '/Users/test/my-repo/src/auth.ts\n$ pnpm test',
      toolNames: ['read_file', 'run_command'],
      toolCallOnly: true,
    })
    expect(session!.messages[2]).toMatchObject({
      uuid: `antigravity-${convId}-4`,
      role: 'assistant',
      contentText: 'Fixed the token check in auth.ts.',
      toolNames: [],
    })
    expect(session!.messages[2]!.toolCallOnly).toBeUndefined()
  })

  it('filters out subagent conversations recorded in conversation_summaries.db', () => {
    const baseDir = makeTempDir()
    const convId = 'subagent-conv-id'
    createSummaryDb(baseDir, [
      {
        conversation_id: convId,
        parent_conversation_id: 'parent-conv-id',
        nesting_depth: 1,
      },
    ])
    const filePath = writeTranscript(baseDir, convId, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-30T10:00:00Z',
        content: '<USER_REQUEST>\nSubagent task\n</USER_REQUEST>',
      },
    ])

    expect(loadAntigravitySession(filePath)).toEqual({ kind: 'filtered' })
  })

  it('falls back to first user message title when summary DB is absent', () => {
    const baseDir = makeTempDir()
    const convId = 'no-db-conv'
    const filePath = writeTranscript(baseDir, convId, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-30T10:00:00Z',
        content: '<USER_REQUEST>\nHello Antigravity\n</USER_REQUEST>',
      },
    ])

    const session = parseAntigravitySession(filePath)
    expect(session).not.toBeNull()
    expect(session!.title).toBe('Hello Antigravity')
    expect(session!.cwd).toBe('')
  })

  it('loads summary index in bulk', () => {
    const baseDir = makeTempDir()
    const dbPath = createSummaryDb(baseDir, [
      {
        conversation_id: 'c1',
        title: 'First',
        workspace_uris: JSON.stringify(['file:///Users/test/a']),
      },
      {
        conversation_id: 'c2',
        parent_conversation_id: 'c1',
        nesting_depth: 1,
      },
    ])

    const index = loadAntigravitySummaryIndex(dbPath)
    expect(index.get('c1')).toEqual({
      title: 'First',
      cwd: '/Users/test/a',
      isSubagent: false,
    })
    expect(index.get('c2')?.isSubagent).toBe(true)
  })
})
