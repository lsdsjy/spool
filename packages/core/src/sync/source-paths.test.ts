import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, test, vi } from 'vite-plus/test'

import { detectSessionSource, getSessionRoots, getSessionWatchPatterns } from './source-paths.js'

const tempDirs: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('getSessionRoots', () => {
  test('should normalize configured profile roots to their session directories', () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'spool-source-paths-'))
    tempDirs.push(baseDir)

    const workProfile = join(baseDir, 'work')
    const personalProjects = join(baseDir, 'personal', 'projects')
    mkdirSync(join(workProfile, 'projects'), { recursive: true })
    mkdirSync(personalProjects, { recursive: true })

    vi.stubEnv('SPOOL_CLAUDE_DIR', `${workProfile}\n${personalProjects}`)

    expect(getSessionRoots('claude')).toEqual([join(workProfile, 'projects'), personalProjects])
  })

  test('should normalize explicit Antigravity home overrides to the brain root', () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'spool-antigravity-override-'))
    tempDirs.push(baseDir)

    mkdirSync(join(baseDir, 'brain', 'conv-1', '.system_generated', 'logs'), { recursive: true })
    vi.stubEnv('SPOOL_ANTIGRAVITY_DIR', baseDir)

    expect(getSessionRoots('antigravity')).toEqual([join(baseDir, 'brain')])
  })

  test('should normalize pi home overrides to the agent sessions directory', () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'spool-pi-source-paths-'))
    tempDirs.push(baseDir)

    mkdirSync(join(baseDir, 'agent', 'sessions', '--Users-me-work--'), { recursive: true })
    vi.stubEnv('SPOOL_PI_DIR', baseDir)

    expect(getSessionRoots('pi')).toEqual([join(baseDir, 'agent', 'sessions')])
  })

  test('should normalize OpenCode data directories and database paths', () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'spool-opencode-source-paths-'))
    const opencodeDir = join(baseDir, '.local', 'share', 'opencode')
    tempDirs.push(baseDir)

    mkdirSync(opencodeDir, { recursive: true })
    writeFileSync(join(opencodeDir, 'opencode.db'), '')
    vi.stubEnv('SPOOL_OPENCODE_DIR', join(opencodeDir, 'opencode.db'))

    expect(getSessionRoots('opencode')).toEqual([opencodeDir])
  })
})

describe('detectSessionSource', () => {
  test('should classify profile-backed Claude and Codex session files correctly', () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'spool-source-detect-'))
    tempDirs.push(baseDir)

    const claudeRoot = join(baseDir, 'claude-work', 'projects')
    const codexRoot = join(baseDir, 'codex-personal', 'sessions')
    const antigravityRoot = join(baseDir, 'antigravity', 'brain')
    const opencodeRoot = join(baseDir, 'opencode')
    mkdirSync(join(claudeRoot, 'project-a'), { recursive: true })
    mkdirSync(join(codexRoot, '2026', '03', '29'), { recursive: true })
    mkdirSync(join(antigravityRoot, 'conv-1', '.system_generated', 'logs'), { recursive: true })
    mkdirSync(opencodeRoot, { recursive: true })

    const sourceRoots = {
      claude: [claudeRoot],
      codex: [codexRoot],
      antigravity: [antigravityRoot],
      opencode: [opencodeRoot],
      pi: [join(baseDir, 'pi-empty')],
    } as const

    expect(detectSessionSource(join(claudeRoot, 'project-a', 'session.jsonl'), sourceRoots)).toBe(
      'claude',
    )
    expect(
      detectSessionSource(join(codexRoot, '2026', '03', '29', 'rollout.jsonl'), sourceRoots),
    ).toBe('codex')
    expect(
      detectSessionSource(
        join(antigravityRoot, 'conv-1', '.system_generated', 'logs', 'transcript.jsonl'),
        sourceRoots,
      ),
    ).toBe('antigravity')
    expect(detectSessionSource(join(opencodeRoot, 'opencode.db'), sourceRoots)).toBe('opencode')
    expect(
      detectSessionSource(join(baseDir, 'other', 'session.jsonl'), sourceRoots),
    ).toBeUndefined()
  })

  test('rejects nested Claude files (subagent scratchpads) below the slug directory', () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'spool-claude-nested-'))
    tempDirs.push(baseDir)

    const claudeRoot = join(baseDir, '.claude', 'projects')
    mkdirSync(
      join(claudeRoot, '-Users-me-spool', 'c3859389-e126-4b46-b207-63f322f41893', 'subagents'),
      {
        recursive: true,
      },
    )

    const sourceRoots = {
      claude: [claudeRoot],
      codex: [join(baseDir, 'codex-empty')],
      antigravity: [join(baseDir, 'antigravity-empty')],
    } as const

    // Top-level session: indexed as claude.
    expect(
      detectSessionSource(
        join(claudeRoot, '-Users-me-spool', 'c3859389-e126-4b46-b207-63f322f41893.jsonl'),
        sourceRoots,
      ),
    ).toBe('claude')

    // Subagent jsonl shares the parent's sessionId — must be ignored.
    expect(
      detectSessionSource(
        join(
          claudeRoot,
          '-Users-me-spool',
          'c3859389-e126-4b46-b207-63f322f41893',
          'subagents',
          'agent-aac075d8798c35986.jsonl',
        ),
        sourceRoots,
      ),
    ).toBeUndefined()

    // Hypothetical future nested dirs (checkpoints, snapshots, etc.) are also ignored,
    // not just files literally under /subagents/.
    expect(
      detectSessionSource(
        join(claudeRoot, '-Users-me-spool', 'c3859389', 'checkpoints', 'snap.jsonl'),
        sourceRoots,
      ),
    ).toBeUndefined()
  })

  test('keeps Codex deep paths and Claude slugs containing "subagents" working', () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'spool-claude-slug-edge-'))
    tempDirs.push(baseDir)

    const claudeRoot = join(baseDir, '.claude', 'projects')
    const codexRoot = join(baseDir, '.codex', 'sessions')
    // Edge case: a real project whose cwd path contains "subagents" → slug includes it.
    mkdirSync(join(claudeRoot, '-Users-me-work-subagents-app'), { recursive: true })
    mkdirSync(join(codexRoot, '2026', '05', '21'), { recursive: true })

    const sourceRoots = {
      claude: [claudeRoot],
      codex: [codexRoot],
      antigravity: [join(baseDir, 'antigravity-empty')],
    } as const

    // Slug with "subagents" substring must still classify as claude.
    expect(
      detectSessionSource(
        join(
          claudeRoot,
          '-Users-me-work-subagents-app',
          'fffe1234-5678-90ab-cdef-000000000000.jsonl',
        ),
        sourceRoots,
      ),
    ).toBe('claude')

    // Codex deep path (YYYY/MM/DD/rollout-*.jsonl) is unaffected by the claude rule.
    expect(
      detectSessionSource(join(codexRoot, '2026', '05', '21', 'rollout-abc.jsonl'), sourceRoots),
    ).toBe('codex')
  })

  test('accepts Antigravity transcript.jsonl and ignores transcript_full.jsonl and chunks', () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'spool-antigravity-detect-'))
    tempDirs.push(baseDir)

    const antigravityRoot = join(baseDir, 'antigravity', 'brain')
    const logsDir = join(antigravityRoot, 'conv-1', '.system_generated', 'logs')
    mkdirSync(join(logsDir, 'chunks', 'transcript'), { recursive: true })

    const sourceRoots = {
      claude: [join(baseDir, 'claude-empty')],
      codex: [join(baseDir, 'codex-empty')],
      antigravity: [antigravityRoot],
      opencode: [join(baseDir, 'opencode-empty')],
      pi: [join(baseDir, 'pi-empty')],
    } as const

    expect(detectSessionSource(join(logsDir, 'transcript.jsonl'), sourceRoots)).toBe('antigravity')
    expect(detectSessionSource(join(logsDir, 'transcript_full.jsonl'), sourceRoots)).toBeUndefined()
    expect(
      detectSessionSource(join(logsDir, 'chunks', 'transcript', '00000000.jsonl'), sourceRoots),
    ).toBeUndefined()
  })
})

describe('detectSessionSource — pi', () => {
  test('classifies pi session files and rejects nested scratch files', () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'spool-pi-detect-'))
    tempDirs.push(baseDir)

    const piRoot = join(baseDir, '.pi', 'agent', 'sessions')
    mkdirSync(join(piRoot, '--Users-me-work-paperboy--'), { recursive: true })

    const sourceRoots = {
      claude: [join(baseDir, 'claude-empty')],
      codex: [join(baseDir, 'codex-empty')],
      antigravity: [join(baseDir, 'antigravity-empty')],
      opencode: [join(baseDir, 'opencode-empty')],
      pi: [piRoot],
    } as const

    expect(
      detectSessionSource(
        join(
          piRoot,
          '--Users-me-work-paperboy--',
          '2026-04-02T09-05-13-662Z_f41a7803-b075-4b88-8d74-f46a3a06f67d.jsonl',
        ),
        sourceRoots,
      ),
    ).toBe('pi')

    // Files nested below the cwd-slug directory are not sessions.
    expect(
      detectSessionSource(
        join(piRoot, '--Users-me-work-paperboy--', 'scratch', 'notes.jsonl'),
        sourceRoots,
      ),
    ).toBeUndefined()

    // Non-jsonl files in the slug directory are ignored.
    expect(
      detectSessionSource(join(piRoot, '--Users-me-work-paperboy--', 'settings.json'), sourceRoots),
    ).toBeUndefined()
  })
})

describe('getSessionWatchPatterns', () => {
  test('watches Antigravity transcript.jsonl files', () => {
    const antigravityRoot = join('/tmp', 'antigravity', 'brain')

    expect(getSessionWatchPatterns('antigravity', [antigravityRoot])).toEqual([
      join(antigravityRoot, '*', '.system_generated', 'logs', 'transcript.jsonl'),
    ])
  })
})
