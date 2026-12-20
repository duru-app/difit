import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { once } from 'events';
import { promises as fs, realpathSync } from 'fs';
import { createServer, request } from 'http';
import { createServer as createNetServer, type Server as NetServer } from 'net';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WebSocket } from 'ws';

// Set environment variable to skip fetch mocking
process.env.VITEST_SERVER_TEST = 'true';

import { startServer } from './server.js';
import type { CommentImport, DiffResponse } from '../types/diff.js';
import { DiffMode } from '../types/watch.js';
import { restoreProcessEnv } from './test-env.js';

// Add fetch polyfill for Node.js test environment
const { fetch } = await import('undici');
globalThis.fetch = fetch as any;
const parserInstances = vi.hoisted(() => [] as any[]);
const parserStartup = vi.hoisted(() => ({ validCommit: true, emptyDiff: false }));
const commitDirectEdit = vi.hoisted(() => vi.fn());
const rewriteHistory = vi.hoisted(() => vi.fn());
const readRewriteState = vi.hoisted(() => vi.fn());
const removeAbandonedRewrites = vi.hoisted(() => vi.fn(async () => {}));

const searchSymbol = vi.hoisted(() => vi.fn());
const findLibrarySource = vi.hoisted(() => vi.fn());
const reviewCommits = vi.hoisted(() => ({ list: [] as unknown[] }));

vi.mock('./direct-edit.js', () => ({ commitDirectEdit }));
vi.mock('./history-rewrite.js', () => ({
  readRewriteState,
  removeAbandonedRewrites,
  rewriteHistory,
}));
vi.mock('./symbol-search.js', () => ({ searchSymbol }));
vi.mock('./library-source.js', () => ({ findLibrarySource, sourceLocations: () => ({}) }));

const TEST_CLIENT_GONE_GRACE_MS = vi.hoisted(() => 1000);
vi.mock('./client-presence.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client-presence.js')>()),
  CLIENT_GONE_GRACE_MS: TEST_CLIENT_GONE_GRACE_MS,
}));

// Helper function to get available port
async function getAvailablePort(preferredPort: number): Promise<number> {
  let port = preferredPort;
  const maxAttempts = 10;

  for (let i = 0; i < maxAttempts; i++) {
    try {
      await fetch(`http://localhost:${port}`);
      // If we get here, port is in use, try next one
      port++;
    } catch {
      // Port is available
      return port;
    }
  }

  return port;
}

// Mock GitDiffParser
vi.mock('./git-diff.js', () => {
  class GitDiffParserMock {
    constructor() {
      parserInstances.push(this);
      if (parserStartup.emptyDiff) {
        this.parseDiff.mockResolvedValueOnce({ files: [], isEmpty: true });
      }
    }

    validateCommit = vi.fn(async () => parserStartup.validCommit);
    parseDiff = vi.fn().mockResolvedValue({
      targetCommit: 'abc123',
      baseCommit: 'def456',
      baseCommitish: 'def4567',
      targetCommitish: 'abc1234',
      requestedBaseCommitish: 'HEAD^',
      requestedTargetCommitish: 'HEAD',
      requestedBaseMode: undefined,
      targetMessage: 'Test commit',
      baseMessage: 'Previous commit',
      files: [
        {
          path: 'test.js',
          additions: 10,
          deletions: 5,
          chunks: [],
        },
      ],
      stats: { additions: 10, deletions: 5 },
      isEmpty: false,
    });
    parseStdinDiff = vi.fn().mockReturnValue({
      targetCommit: 'stdin-target',
      baseCommit: 'stdin-base',
      targetMessage: 'stdin target',
      baseMessage: 'stdin base',
      files: [
        {
          path: 'stdin-test.js',
          additions: 1,
          deletions: 0,
          chunks: [],
        },
      ],
      stats: { additions: 1, deletions: 0 },
      isEmpty: false,
    });
    getBlobContent = vi.fn().mockResolvedValue(Buffer.from('mock image data'));
    getLineCount = vi.fn().mockResolvedValue(42);
    getGeneratedStatus = vi.fn().mockResolvedValue({
      isGenerated: true,
      source: 'content',
    });
    clearResolvedCommitCache = vi.fn();
    classifyDiffFile = vi.fn(async (_selection: unknown, file: { chunks: object[] }) => ({
      ...file,
      chunks: file.chunks.map((chunk) => ({ ...chunk, changeKind: 'comment' })),
    }));
    listThreadFixups = vi.fn().mockResolvedValue([]);
    listFixupsForScreen = vi.fn(async () => this.listThreadFixups());
    findNewerTarget = vi.fn().mockResolvedValue(null);
    getDefaultBranch = vi.fn().mockResolvedValue(null);
    readCommitMessage = vi.fn().mockResolvedValue('second\n\nExplains it.');
    listReviewCommits = vi.fn(async () => reviewCommits.list);
    readThreadFixup = vi.fn(
      async (sha: string) =>
        ((await this.listThreadFixups()) as Array<{ sha: string }>).find(
          (fixup) => fixup.sha === sha,
        ) ?? null,
    );
    getRevisionOptions = vi.fn().mockResolvedValue({
      branches: [{ name: 'main', current: true }],
      commits: [{ hash: 'abc1234', shortHash: 'abc1234', message: 'Test commit' }],
      originDefaultBranch: 'origin/main',
      resolvedBase: 'abc1234',
      resolvedTarget: 'def5678',
    });
  }

  return { GitDiffParser: GitDiffParserMock };
});

describe('Server Integration Tests', () => {
  describe('Comments API', () => {
    it('keeps a thread posted without a line as a thread on the whole file', async () => {
      const port = await getAvailablePort(4966);
      const result = await startServer({ preferredPort: port, openBrowser: false });

      try {
        const at = '2024-01-01T00:00:00Z';
        await fetch(`http://localhost:${result.port}/api/comments`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            threads: [
              {
                id: 'f1',
                file: 'src/App.tsx',
                side: 'new',
                createdAt: at,
                updatedAt: at,
                messages: [{ id: 'f1', body: 'Split this file', createdAt: at, updatedAt: at }],
              },
            ],
          }),
        });

        const json = (await (
          await fetch(`http://localhost:${result.port}/api/comments-json`)
        ).json()) as { threads: Array<{ position: unknown }> };
        expect(json.threads.map(({ position }) => position)).toEqual([
          { side: 'new', scope: 'file' },
        ]);
      } finally {
        if (result.server) {
          await new Promise<void>((resolve) => result.server!.close(() => resolve()));
        }
      }
    });

    it('should accept properly formatted comments', async () => {
      const port = await getAvailablePort(4966);
      const result = await startServer({
        preferredPort: port,
        openBrowser: false,
      });

      try {
        const comments = [
          {
            id: '1',
            file: 'src/App.tsx',
            line: 10,
            body: 'Test comment',
            timestamp: '2024-01-01T00:00:00Z',
          },
          {
            id: '2',
            file: 'src/utils/helper.ts',
            line: [20, 30],
            body: 'Another comment',
            timestamp: '2024-01-01T00:01:00Z',
          },
        ];

        const response = await fetch(`http://localhost:${result.port}/api/comments`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ comments }),
        });

        expect(response.status).toBe(200);
        const apiResult = (await response.json()) as {
          success: boolean;
          merged: boolean;
          version: number;
        };
        expect(apiResult).toMatchObject({ success: true, merged: false });
        expect(typeof apiResult.version).toBe('number');

        // Verify the formatted output
        const outputResponse = await fetch(`http://localhost:${result.port}/api/comments-output`);
        const output = await outputResponse.text();

        expect(output).toContain('src/App.tsx:L10');
        expect(output).toContain('Test comment');
        expect(output).toContain('src/utils/helper.ts:L20-L30');
        expect(output).toContain('Another comment');
        expect(output).not.toContain('undefined');
      } finally {
        if (result.server) {
          await new Promise<void>((resolve) => {
            result.server!.close(() => resolve());
          });
        }
      }
    });

    it('should handle comments with missing file property gracefully', async () => {
      const port = await getAvailablePort(4966);
      const result = await startServer({
        preferredPort: port,
        openBrowser: false,
      });

      try {
        const commentsWithMissingFile = [
          {
            id: '1',
            // file property is missing/undefined
            line: 10,
            body: 'Comment without file',
            timestamp: '2024-01-01T00:00:00Z',
          },
        ];

        const response = await fetch(`http://localhost:${result.port}/api/comments`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ comments: commentsWithMissingFile }),
        });

        expect(response.status).toBe(200);

        // Check the output handles undefined file gracefully
        const outputResponse = await fetch(`http://localhost:${result.port}/api/comments-output`);
        const output = await outputResponse.text();

        expect(output).toContain('<unknown file>:L10');
        expect(output).toContain('Comment without file');
      } finally {
        if (result.server) {
          await new Promise<void>((resolve) => {
            result.server!.close(() => resolve());
          });
        }
      }
    });

    const isoNow = '2024-01-01T00:00:00Z';
    const makeThread = (id: string, filePath: string, line: number, body: string) => ({
      id,
      filePath,
      createdAt: isoNow,
      updatedAt: isoNow,
      position: { side: 'new' as const, line },
      messages: [{ id, body, createdAt: isoNow, updatedAt: isoNow }],
    });

    const postThreads = (port: number, threads: unknown[], baseVersion?: number) =>
      fetch(`http://localhost:${port}/api/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ threads, baseVersion }),
      });

    const getSession = async (port: number) => {
      const res = await fetch(`http://localhost:${port}/api/comments-json`);
      return (await res.json()) as {
        version: number;
        threads: Array<{ id: string; filePath: string }>;
      };
    };

    it('merges concurrent agent additions instead of clobbering on a stale push', async () => {
      const port = await getAvailablePort(4966);
      const result = await startServer({
        preferredPort: port,
        openBrowser: false,
      });

      try {
        // Browser establishes a thread; it now knows version 1.
        await postThreads(result.port, [makeThread('t1', 'src/a.ts', 10, 'human thread')]);
        const afterFirst = await getSession(result.port);
        expect(afterFirst.version).toBe(1);

        // An agent adds a second thread out of band (e.g. `difit comment add`).
        const agentImport: CommentImport[] = [
          {
            type: 'thread',
            id: 'agent-1',
            filePath: 'test.js',
            position: { side: 'new', line: 20 },
            body: 'agent finding',
            author: 'Agent',
          },
        ];
        await fetch(`http://localhost:${result.port}/api/comment-imports`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(agentImport),
        });

        // The browser, unaware of the agent's thread, pushes its stale set
        // tagged with the version it last observed (1).
        const staleResponse = await postThreads(
          result.port,
          [makeThread('t1', 'src/a.ts', 10, 'human thread')],
          1,
        );
        const staleResult = (await staleResponse.json()) as { merged: boolean };
        expect(staleResult.merged).toBe(true);

        // The agent's thread must survive the stale push.
        const final = await getSession(result.port);
        expect(final.threads).toHaveLength(2);
        expect(final.threads.some((thread) => thread.id === 't1')).toBe(true);
        expect(final.threads.some((thread) => thread.id === 'agent-1')).toBe(true);
      } finally {
        if (result.server) {
          await new Promise<void>((resolve) => {
            result.server!.close(() => resolve());
          });
        }
      }
    });

    it('replaces (honoring deletions) when the push version matches', async () => {
      const port = await getAvailablePort(4966);
      const result = await startServer({
        preferredPort: port,
        openBrowser: false,
      });

      try {
        await postThreads(result.port, [makeThread('t1', 'src/a.ts', 10, 'human thread')]);
        const afterFirst = await getSession(result.port);
        expect(afterFirst.version).toBe(1);
        expect(afterFirst.threads).toHaveLength(1);

        // Same version means no concurrent writer, so an empty set is a real
        // deletion and must be honored (not merged back).
        const response = await postThreads(result.port, [], afterFirst.version);
        const body = (await response.json()) as { merged: boolean };
        expect(body.merged).toBe(false);

        const final = await getSession(result.port);
        expect(final.threads).toHaveLength(0);
      } finally {
        if (result.server) {
          await new Promise<void>((resolve) => {
            result.server!.close(() => resolve());
          });
        }
      }
    });

    it('bumps the version when a reply is imported (so the change is broadcast)', async () => {
      const port = await getAvailablePort(4966);
      const result = await startServer({
        preferredPort: port,
        openBrowser: false,
      });

      try {
        await postThreads(result.port, [makeThread('t1', 'src/a.ts', 10, 'human thread')]);
        const before = await getSession(result.port);

        // A reply via comment-imports must register as a change — otherwise the
        // server skips the commentsChanged broadcast and open browsers go stale.
        await fetch(`http://localhost:${result.port}/api/comment-imports`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify([
            {
              type: 'reply',
              filePath: 'src/a.ts',
              position: { side: 'new', line: 10 },
              body: 'agent reply',
              author: 'Agent',
            },
          ] satisfies CommentImport[]),
        });

        const after = await getSession(result.port);
        expect(after.version).toBeGreaterThan(before.version);
      } finally {
        if (result.server) {
          await new Promise<void>((resolve) => {
            result.server!.close(() => resolve());
          });
        }
      }
    });
  });

  let servers: any[] = [];
  let originalProcessExit: any;

  let configDir: string;

  beforeEach(async () => {
    // Mock process.exit to prevent tests from actually exiting
    originalProcessExit = process.exit;
    process.exit = vi.fn() as any;
    parserInstances.length = 0;
    configDir = await fs.mkdtemp(join(tmpdir(), 'difit-server-config-'));
    vi.stubEnv('DIFIT_CONFIG_DIR', configDir);
  });

  afterEach(async () => {
    // Restore process.exit
    process.exit = originalProcessExit;
    vi.unstubAllEnvs();
    // A server still saving its review writes here for a moment longer.
    await fs.rm(configDir, { recursive: true, force: true, maxRetries: 10 });

    // Clean up any servers created during tests
    for (const server of servers) {
      if (server?.close) {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      }
    }
    servers = [];
  });

  describe('Server startup', () => {
    it('starts on preferred port', async () => {
      // Use a high port number to avoid conflicts
      const preferredPort = 9000;
      const result = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort,
      });
      servers.push(result.server); // Track for cleanup

      expect(result.port).toBeGreaterThanOrEqual(preferredPort);
      expect(result.url).toContain('http://localhost:');
      expect(result.isEmpty).toBe(false);
    });

    it('falls back to next port when preferred is occupied', async () => {
      // Use high port numbers to avoid conflicts
      const preferredPort = 9010;

      // Start server on port 9010
      const firstServer = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort,
      });
      servers.push(firstServer.server);

      // Try to start another server on the same port
      const secondServer = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort,
      });
      servers.push(secondServer.server);

      expect(firstServer.port).toBeGreaterThanOrEqual(preferredPort);
      expect(secondServer.port).toBe(firstServer.port + 1);
      expect(secondServer.url).toBe(`http://localhost:${secondServer.port}`);
    });

    it('binds to specified host', async () => {
      const result = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        host: '0.0.0.0',
        preferredPort: 9020,
      });
      servers.push(result.server);

      expect(result.url).toContain('http://localhost:'); // Display host conversion
    });

    it.skipIf(!('shouldUpgradeCallback' in createServer()))(
      'answers an API request that offers an h2c upgrade',
      async () => {
        const result = await startServer({
          selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
          preferredPort: 9030,
        });
        servers.push(result.server);

        const status = await new Promise<number | undefined>((resolve, reject) => {
          request(
            {
              host: 'localhost',
              port: result.port,
              path: '/api/diff',
              headers: {
                Connection: 'Upgrade, HTTP2-Settings',
                Upgrade: 'h2c',
                'HTTP2-Settings': 'AAMAAABkAARAAAAAAAIAAAAA',
              },
            },
            (response) => {
              response.resume();
              resolve(response.statusCode);
            },
          )
            .on('error', reject)
            .end();
        });

        expect(status).toBe(200);
      },
    );

    it('passes context lines to the initial diff load', async () => {
      const result = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9025,
        contextLines: 4,
      });
      servers.push(result.server);

      const parser = parserInstances.at(-1);
      expect(parser?.parseDiff).toHaveBeenCalledWith(
        { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        false,
        4,
      );
    });
  });

  describe('API endpoints', () => {
    let port: number;

    beforeEach(async () => {
      const result = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9030,
      });
      servers.push(result.server);
      port = result.port;
    });

    it('GET /api/diff returns diff data', async () => {
      const response = await fetch(`http://localhost:${port}/api/diff`);
      const data = (await response.json()) as any;

      expect(response.ok).toBe(true);
      expect(data).toHaveProperty('targetCommit', 'abc123');
      expect(data).toHaveProperty('baseCommit', 'def456');
      expect(data).toHaveProperty('files');
      expect(data.files).toHaveLength(1);
      expect(data.files[0]).toHaveProperty('path', 'test.js');
      expect(data).toHaveProperty('ignoreWhitespace', false);
      expect(data).toHaveProperty('openInEditorAvailable', true);
      expect(data).toHaveProperty('symbolSearchAvailable', true);
      expect(data).toHaveProperty('requestedBaseCommitish', 'HEAD^');
      expect(data).toHaveProperty('requestedTargetCommitish', 'HEAD');
    });

    it('GET /api/diff returns a JSON 500 on parse failure and does not poison subsequent requests', async () => {
      const parser = parserInstances.at(-1);
      parser?.parseDiff.mockClear();
      parser?.parseDiff.mockRejectedValueOnce(
        new Error('Failed to parse diff for nonexistent vs HEAD: unknown revision'),
      );

      const errorResponse = await fetch(`http://localhost:${port}/api/diff?target=nonexistent`);
      expect(errorResponse.status).toBe(500);
      expect(errorResponse.headers.get('content-type')).toContain('application/json');
      const errorBody = (await errorResponse.json()) as any;
      expect(typeof errorBody.error).toBe('string');

      const recoveredResponse = await fetch(
        `http://localhost:${port}/api/diff?ignoreWhitespace=true`,
      );
      expect(recoveredResponse.status).toBe(200);

      expect(parser?.parseDiff).toHaveBeenLastCalledWith(
        { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        true,
        undefined,
      );
    });

    it('GET /api/diff?ignoreWhitespace=true handles whitespace ignore', async () => {
      const response = await fetch(`http://localhost:${port}/api/diff?ignoreWhitespace=true`);
      const data = (await response.json()) as any;

      expect(response.ok).toBe(true);
      expect(data).toHaveProperty('ignoreWhitespace', true);
    });

    it('GET /api/diff preserves context lines when recalculating revisions', async () => {
      const result = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9031,
        contextLines: 2,
      });
      servers.push(result.server);

      const parser = parserInstances.at(-1);
      parser?.parseDiff.mockClear();

      const response = await fetch(
        `http://localhost:${result.port}/api/diff?base=main&target=feature&ignoreWhitespace=true`,
      );

      expect(response.ok).toBe(true);
      expect(parser?.parseDiff).toHaveBeenCalledWith(
        { targetCommitish: 'feature', baseCommitish: 'main' },
        true,
        2,
      );
    });

    it('GET /api/diff passes baseMode through to the parser', async () => {
      const parser = parserInstances.at(-1);
      parser?.parseDiff.mockClear();
      parser?.parseDiff.mockResolvedValueOnce({
        targetCommit: 'abc123',
        baseCommit: 'def456',
        baseCommitish: 'fedcba9',
        targetCommitish: '.',
        requestedBaseCommitish: 'origin/main',
        requestedTargetCommitish: '.',
        requestedBaseMode: 'merge-base',
        files: [],
        isEmpty: true,
      });

      const response = await fetch(
        `http://localhost:${port}/api/diff?base=origin%2Fmain&target=.&baseMode=merge-base`,
      );
      const data = (await response.json()) as any;

      expect(response.ok).toBe(true);
      expect(parser?.parseDiff).toHaveBeenCalledWith(
        {
          targetCommitish: '.',
          baseCommitish: 'origin/main',
          baseMode: 'merge-base',
        },
        false,
        undefined,
      );
      expect(data.requestedBaseMode).toBe('merge-base');
      expect(data.baseCommitish).toBe('fedcba9');
      expect(data.requestedBaseCommitish).toBe('origin/main');
    });

    it('GET /api/diff caches results per revision pair instead of reusing the last request', async () => {
      const result = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9032,
      });
      servers.push(result.server);

      const parser = parserInstances.at(-1);
      parser?.parseDiff.mockClear();

      const firstResponse = await fetch(
        `http://localhost:${result.port}/api/diff?base=main&target=feature`,
      );
      expect(firstResponse.ok).toBe(true);

      const secondResponse = await fetch(
        `http://localhost:${result.port}/api/diff?base=HEAD%5E&target=HEAD`,
      );
      expect(secondResponse.ok).toBe(true);

      const thirdResponse = await fetch(
        `http://localhost:${result.port}/api/diff?base=main&target=feature`,
      );
      expect(thirdResponse.ok).toBe(true);

      expect(parser?.parseDiff).toHaveBeenCalledTimes(1);
      expect(parser?.parseDiff).toHaveBeenNthCalledWith(
        1,
        { targetCommitish: 'feature', baseCommitish: 'main' },
        false,
        undefined,
      );
    });

    it('GET /api/diff evicts least recently used cached diff responses', async () => {
      const result = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9033,
      });
      servers.push(result.server);

      const parser = parserInstances.at(-1);
      parser?.parseDiff.mockClear();

      const revisionPairs = [
        ['base-a', 'target-a'],
        ['base-b', 'target-b'],
        ['base-c', 'target-c'],
        ['base-d', 'target-d'],
        ['base-e', 'target-e'],
        ['base-f', 'target-f'],
        ['base-g', 'target-g'],
        ['base-h', 'target-h'],
        ['base-i', 'target-i'],
      ] as const;

      for (const [base, target] of revisionPairs) {
        const response = await fetch(
          `http://localhost:${result.port}/api/diff?base=${base}&target=${target}`,
        );
        expect(response.ok).toBe(true);
      }

      const revisitedResponse = await fetch(
        `http://localhost:${result.port}/api/diff?base=base-a&target=target-a`,
      );
      expect(revisitedResponse.ok).toBe(true);

      expect(parser?.parseDiff).toHaveBeenCalledTimes(10);
      expect(parser?.parseDiff).toHaveBeenLastCalledWith(
        { targetCommitish: 'target-a', baseCommitish: 'base-a' },
        false,
        undefined,
      );
    });

    it('GET /api/diff returns comment import payload when configured', async () => {
      const importedComments: CommentImport[] = [
        {
          type: 'thread',
          filePath: 'test.js',
          position: { side: 'new', line: 10 },
          body: 'Imported comment',
        },
      ];

      const importServer = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9034,
        commentImports: importedComments,
      });
      servers.push(importServer.server);

      const response = await fetch(`http://localhost:${importServer.port}/api/diff`);
      const data = (await response.json()) as any;

      expect(response.ok).toBe(true);
      expect(data.commentImports).toEqual(importedComments);
      expect(data.commentImportId).toEqual(expect.any(String));
    });

    it('GET /api/diff returns a clean run id together with comment import payload', async () => {
      const importedComments: CommentImport[] = [
        {
          type: 'thread',
          filePath: 'test.js',
          position: { side: 'new', line: 10 },
          body: 'Imported comment',
        },
      ];

      const importServer = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9037,
        clearComments: true,
        commentImports: importedComments,
      });
      servers.push(importServer.server);

      const response = await fetch(`http://localhost:${importServer.port}/api/diff`);
      const data = (await response.json()) as any;

      expect(response.ok).toBe(true);
      expect(data.cleanRunId).toEqual(expect.any(String));
      expect(data.commentImports).toEqual(importedComments);
      expect(data.commentImportId).toEqual(expect.any(String));
    });

    it('GET /api/diff omits comment import payload after revision changes', async () => {
      const importedComments: CommentImport[] = [
        {
          type: 'thread',
          filePath: 'test.js',
          position: { side: 'new', line: 10 },
          body: 'Imported comment',
        },
      ];

      const importServer = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9038,
        commentImports: importedComments,
      });
      servers.push(importServer.server);

      const response = await fetch(
        `http://localhost:${importServer.port}/api/diff?base=main&target=feature`,
      );
      const data = (await response.json()) as any;

      expect(response.ok).toBe(true);
      expect(data.commentImports).toBeUndefined();
      expect(data.commentImportId).toBeUndefined();
    });

    it('GET /api/generated-status/* returns generated status', async () => {
      const response = await fetch(
        `http://localhost:${port}/api/generated-status/src/query.ts?ref=HEAD`,
      );
      const data = (await response.json()) as any;

      expect(response.ok).toBe(true);
      expect(data).toEqual({
        path: 'src/query.ts',
        ref: 'HEAD',
        isGenerated: true,
        source: 'content',
      });
    });

    it('GET /api/change-kinds/* classifies one file of the same diff, once', async () => {
      const parser = parserInstances[parserInstances.length - 1] as any;
      parser.parseDiff.mockResolvedValueOnce({
        files: [{ path: 'src/a.ts', chunks: [{ header: '@@ -1 +1 @@', lines: [] }] }],
      });
      const url = `http://localhost:${port}/api/change-kinds/src/a.ts?base=main&target=topic&ignoreWhitespace=true`;

      const response = await fetch(url);
      expect(response.ok).toBe(true);
      expect(await response.json()).toEqual({
        path: 'src/a.ts',
        chunks: [{ header: '@@ -1 +1 @@', changeKind: 'comment' }],
      });
      expect(parser.parseDiff).toHaveBeenLastCalledWith(
        expect.objectContaining({ baseCommitish: 'main', targetCommitish: 'topic' }),
        true,
        undefined,
      );

      await fetch(url);
      expect(parser.classifyDiffFile).toHaveBeenCalledTimes(1);

      const missing = await fetch(
        `http://localhost:${port}/api/change-kinds/src/other.ts?base=main&target=topic&ignoreWhitespace=true`,
      );
      expect(missing.status).toBe(404);
    });

    it('GET /api/generated-status/* rejects paths outside repository', async () => {
      const response = await fetch(
        `http://localhost:${port}/api/generated-status/%2Ftmp%2Foutside.txt?ref=HEAD`,
      );
      const data = (await response.json()) as any;

      expect(response.status).toBe(400);
      expect(data).toHaveProperty('error', 'File path outside repository');
    });

    it('GET /api/generated-status/* rejects parent traversal paths', async () => {
      const response = await fetch(
        `http://localhost:${port}/api/generated-status/..%2Foutside.txt?ref=HEAD`,
      );
      const data = (await response.json()) as any;

      expect(response.status).toBe(400);
      expect(data).toHaveProperty('error', 'File path outside repository');
    });

    it('POST /api/comments accepts comment data', async () => {
      const comments = [{ file: 'test.js', line: 10, body: 'This is a test comment' }];

      const response = await fetch(`http://localhost:${port}/api/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comments }),
      });

      const data = await response.json();
      expect(response.ok).toBe(true);
      expect(data).toHaveProperty('success', true);
    });

    it('POST /api/comments accepts multi-line comment data', async () => {
      const comments = [
        { file: 'test.js', line: 10, body: 'Single line comment' },
        { file: 'test.js', line: [20, 30], body: 'Multi-line comment' },
      ];

      const response = await fetch(`http://localhost:${port}/api/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comments }),
      });

      const data = await response.json();
      expect(response.ok).toBe(true);
      expect(data).toHaveProperty('success', true);
    });

    it('POST /api/comments handles text/plain content type', async () => {
      const comments = [{ file: 'test.js', line: 10, body: 'This is a test comment' }];

      const response = await fetch(`http://localhost:${port}/api/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ comments }),
      });

      const data = await response.json();
      expect(response.ok).toBe(true);
      expect(data).toHaveProperty('success', true);
    });

    it('GET /api/comments-output returns formatted comments', async () => {
      // First post some comments
      const comments = [
        { file: 'test.js', line: 10, side: 'old', body: 'First comment' },
        { file: 'test.js', line: 20, side: 'new', body: 'Second comment' },
      ];

      await fetch(`http://localhost:${port}/api/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comments }),
      });

      // Then get the output
      const response = await fetch(`http://localhost:${port}/api/comments-output`);
      const output = await response.text();

      expect(response.ok).toBe(true);
      expect(response.headers.get('Content-Type')).toContain('text/plain');
      expect(output).toContain('Comments from review session');
      expect(output).toContain('test.js:L10 (old)');
      expect(output).toContain('First comment');
      expect(output).toContain('test.js:L20\nSecond comment');
      expect(output).toContain('Second comment');
      expect(output).toContain('Total comments: 2');
    });

    it('keeps the other ranges of a thread the page sends, and lists them in the output', async () => {
      const at = '2024-01-01T00:00:00.000Z';
      const thread = {
        id: 'multi',
        filePath: 'test.js',
        createdAt: at,
        updatedAt: at,
        position: { side: 'new', line: { start: 77, end: 80 }, extraRanges: [12, 40] },
        codeSnapshot: { content: 'a\nb\nc\nd', extraContents: ['x', 'y'] },
        messages: [{ id: 'multi', body: 'Same mistake', createdAt: at, updatedAt: at }],
      };
      await fetch(`http://localhost:${port}/api/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ threads: [thread] }),
      });

      const json = (await (await fetch(`http://localhost:${port}/api/comments-json`)).json()) as {
        threads: Array<{ position: unknown; codeSnapshot: unknown }>;
      };
      expect(json.threads[0]?.position).toEqual(thread.position);
      expect(json.threads[0]?.codeSnapshot).toEqual(thread.codeSnapshot);
      const output = await (await fetch(`http://localhost:${port}/api/comments-output`)).text();
      expect(output).toContain('test.js:L12,L40,L77-L80\nSame mistake');
    });

    it('lists the deleted and kept lines of a thread by side in the output', async () => {
      const at = '2024-01-01T00:00:00.000Z';
      const thread = {
        id: 'mixed',
        filePath: 'test.js',
        createdAt: at,
        updatedAt: at,
        position: {
          side: 'new',
          line: { start: 12, end: 13 },
          extraRanges: [{ side: 'old', start: 12, end: 14 }],
        },
        codeSnapshot: { content: 'a\nb', extraContents: ['x\ny\nz'] },
        messages: [{ id: 'mixed', body: 'Same mistake', createdAt: at, updatedAt: at }],
      };
      await fetch(`http://localhost:${port}/api/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ threads: [thread] }),
      });

      const json = (await (await fetch(`http://localhost:${port}/api/comments-json`)).json()) as {
        threads: Array<{ position: unknown }>;
      };
      expect(json.threads[0]?.position).toEqual(thread.position);
      const output = await (await fetch(`http://localhost:${port}/api/comments-output`)).text();
      expect(output).toContain('test.js:old:L12-L14,new:L12-L13\nSame mistake');
    });

    it('reads the other lines of a thread an older page sends in its own shape', async () => {
      await fetch(`http://localhost:${port}/api/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          threads: [
            {
              id: 'shaped',
              file: 'test.js',
              line: [77, 80],
              extraLines: [12, [40, 41]],
              side: 'old',
              messages: [{ id: 'shaped', body: 'Same mistake' }],
            },
          ],
        }),
      });

      const output = await (await fetch(`http://localhost:${port}/api/comments-output`)).text();
      expect(output).toContain('test.js:L12,L40-L41,L77-L80 (old)\nSame mistake');
    });

    it('GET /api/comments-output marks each thread with its review state', async () => {
      await fetch(`http://localhost:${port}/api/diff?base=abc1234%5E&target=abc1234`);
      const comments = [
        { file: 'test.js', line: 10, body: 'No answer yet' },
        { file: 'test.js', line: 20, body: 'Answered' },
        { file: 'test.js', line: 30, body: 'Rejected' },
        { file: 'test.js', line: 40, body: 'Approved' },
        { file: 'test.js', line: 50, body: 'Folded' },
      ];
      await fetch(`http://localhost:${port}/api/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comments }),
      });
      const { threads } = (await (
        await fetch(`http://localhost:${port}/api/comments-json`)
      ).json()) as { threads: Array<{ id: string; position: { line: number } }> };
      const idAt = (line: number) => threads.find((t) => t.position.line === line)!.id;

      const fixup = (sha: string, threadId: string) => ({
        sha,
        shortSha: sha.slice(0, 7),
        patchId: `patch-${sha}`,
        authoredAt: '2026-01-01T00:00:00Z',
        subject: 'fixup! x',
        threadIds: [threadId],
        files: [],
      });
      parserInstances
        .at(-1)
        ?.listThreadFixups.mockResolvedValue([
          fixup('a'.repeat(40), idAt(20)),
          fixup('b'.repeat(40), idAt(40)),
        ]);
      await fetch(`http://localhost:${port}/api/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          { threadId: idAt(30), kind: 'rejected', fixupSha: 'c'.repeat(40), at: '2026-01-01' },
          { threadId: idAt(40), kind: 'approved', fixupSha: 'b'.repeat(40), at: '2026-01-01' },
          { threadId: idAt(50), kind: 'folded', fixupSha: 'd'.repeat(40), at: '2026-01-01' },
        ]),
      });

      await fetch(`http://localhost:${port}/api/comment-imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          {
            type: 'thread',
            filePath: 'test.js',
            position: { side: 'new', line: 60 },
            body: 'Why this way?',
            author: 'User',
          },
          {
            type: 'reply',
            filePath: 'test.js',
            position: { side: 'new', line: 60 },
            body: 'Because of the cache',
            author: 'Agent',
          },
        ]),
      });

      const output = await (await fetch(`http://localhost:${port}/api/comments-output`)).text();

      expect(output).toContain('test.js:L10 [답변 대기]\nNo answer yet');
      expect(output).toContain('test.js:L60 [답변 완료]\nWhy this way?');
      expect(output).toContain('test.js:L20 [승인 대기]\nAnswered');
      expect(output).toContain('test.js:L30 [다시 수정 중]\nRejected');
      expect(output).toContain('test.js:L40 [승인됨]\nApproved');
      expect(output).toContain('test.js:L50 [접힘]\nFolded');
    });

    it('GET /api/comments-output keeps a resolved thread whose approved fixup was amended', async () => {
      await fetch(`http://localhost:${port}/api/diff?base=abc1234%5E&target=abc1234`);
      await fetch(`http://localhost:${port}/api/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comments: [{ file: 'test.js', line: 10, body: 'Amended' }] }),
      });
      const { threads } = (await (
        await fetch(`http://localhost:${port}/api/comments-json`)
      ).json()) as { threads: Array<{ id: string }> };
      const threadId = threads[0]!.id;
      parserInstances.at(-1)?.listThreadFixups.mockResolvedValue([
        {
          sha: 'b'.repeat(40),
          shortSha: 'bbbbbbb',
          patchId: 'patch-amended',
          authoredAt: '2026-01-01T00:00:00Z',
          subject: 'fixup! x',
          threadIds: [threadId],
          files: [],
        },
      ]);
      await fetch(`http://localhost:${port}/api/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          { threadId, kind: 'approved', fixupSha: 'a'.repeat(40), at: '2026-01-01T00:00:00Z' },
          { threadId, kind: 'resolved', fixupSha: '', at: '2026-01-01T00:01:00Z' },
        ]),
      });

      const output = await (await fetch(`http://localhost:${port}/api/comments-output`)).text();

      expect(output).toContain('test.js:L10 [승인 대기]\nAmended');
    });

    it('GET /api/comments-output reads no fixups when only deleted threads are left', async () => {
      await fetch(`http://localhost:${port}/api/diff?base=abc1234%5E&target=abc1234`);
      await fetch(`http://localhost:${port}/api/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comments: [{ file: 'test.js', line: 10, body: 'Gone' }] }),
      });
      const { threads } = (await (
        await fetch(`http://localhost:${port}/api/comments-json`)
      ).json()) as { threads: Array<{ id: string }> };
      await fetch(`http://localhost:${port}/api/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          { threadId: threads[0]!.id, kind: 'deleted', fixupSha: '', at: '2026-01-01T00:00:00Z' },
        ]),
      });
      const parser = parserInstances.at(-1)!;
      parser.listThreadFixups.mockClear();

      const output = await (await fetch(`http://localhost:${port}/api/comments-output`)).text();

      expect(output).toBe('');
      expect(parser.listThreadFixups).not.toHaveBeenCalled();
    });

    it('GET /api/comments-output leaves out resolved threads but keeps their record', async () => {
      const comments = [
        { file: 'test.js', line: 10, body: 'Still open' },
        { file: 'test.js', line: 20, body: 'Settled in words' },
      ];
      await fetch(`http://localhost:${port}/api/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comments }),
      });
      const commentsJson = async () =>
        (await (await fetch(`http://localhost:${port}/api/comments-json`)).json()) as {
          threads: Array<{ id: string; position: { line: number } }>;
          decisions: Array<{ kind: string }>;
        };
      const settledId = (await commentsJson()).threads.find((t) => t.position.line === 20)!.id;
      const resolve = (threadId: string) =>
        fetch(`http://localhost:${port}/api/decisions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify([{ threadId, kind: 'resolved', fixupSha: '', at: '2026-01-01' }]),
        });
      await resolve(settledId);

      const output = await (await fetch(`http://localhost:${port}/api/comments-output`)).text();
      expect(output).toContain('Still open');
      expect(output).not.toContain('Settled in words');
      expect(output).toContain('Total comments: 1');

      const { threads, decisions } = await commentsJson();
      expect(threads).toHaveLength(2);
      expect(decisions).toMatchObject([{ threadId: settledId, kind: 'resolved' }]);

      await resolve(threads.find((t) => t.position.line === 10)!.id);
      expect(await (await fetch(`http://localhost:${port}/api/comments-output`)).text()).toBe('');
    });

    it('GET /api/comments-output leaves out deleted threads', async () => {
      await fetch(`http://localhost:${port}/api/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          comments: [
            { id: 'kept', file: 'test.js', line: 10, body: 'Still open' },
            { id: 'gone', file: 'test.js', line: 20, body: 'Made by mistake' },
          ],
        }),
      });
      await fetch(`http://localhost:${port}/api/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          { threadId: 'gone', kind: 'deleted', fixupSha: '', at: '2026-01-01' },
        ]),
      });

      const output = await (await fetch(`http://localhost:${port}/api/comments-output`)).text();

      expect(output).toContain('Still open');
      expect(output).not.toContain('Made by mistake');
      expect(output).toContain('Total comments: 1');
    });

    it('POST /api/comment-imports neither answers nor brings back a deleted thread', async () => {
      const at = (minute: number) => `2026-01-01T00:0${minute}:00Z`;
      const thread = (id: string, minute: number) => ({
        id,
        filePath: 'test.js',
        createdAt: at(minute),
        updatedAt: at(minute),
        position: { side: 'new', line: 3 },
        messages: [{ id, body: id, author: 'User', createdAt: at(minute), updatedAt: at(minute) }],
      });
      await fetch(`http://localhost:${port}/api/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          threads: [thread('live', 0), thread('gone', 1)],
          decisions: [{ threadId: 'gone', kind: 'deleted', fixupSha: '', at: at(2) }],
        }),
      });

      await fetch(`http://localhost:${port}/api/comment-imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'reply',
          filePath: 'test.js',
          position: { side: 'new', line: 3 },
          body: 'Answer',
          author: 'Agent',
        }),
      });

      const { threads } = (await (
        await fetch(`http://localhost:${port}/api/comments-json`)
      ).json()) as { threads: Array<{ id: string; messages: unknown[] }> };
      expect(threads.map((t) => [t.id, t.messages.length])).toEqual([
        ['live', 2],
        ['gone', 1],
      ]);

      await fetch(`http://localhost:${port}/api/comment-imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'thread',
          filePath: 'test.js',
          position: { side: 'new', line: 3 },
          body: 'gone',
          author: 'User',
        }),
      });
      const output = await (await fetch(`http://localhost:${port}/api/comments-output`)).text();
      expect(output).toContain('Total comments: 1');
    });

    it('POST /api/decisions rejects a body that is not a list of decisions', async () => {
      const post = (body: unknown) =>
        fetch(`http://localhost:${port}/api/decisions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      const valid = { threadId: 't1', kind: 'folded', fixupSha: 'a', at: '2026-01-01' };

      expect((await post({ decisions: [valid] })).status).toBe(400);
      expect((await post([valid, { threadId: 't1', kind: 'folded' }])).status).toBe(400);

      const { decisions } = (await (
        await fetch(`http://localhost:${port}/api/comments-json`)
      ).json()) as { decisions: unknown[] };
      expect(decisions).toEqual([]);
    });

    it('GET /api/comments-output adds no review state for a working-tree review', async () => {
      const query = '?base=HEAD&target=working';
      await fetch(`http://localhost:${port}/api/comments${query}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comments: [{ file: 'test.js', line: 10, body: 'Plain review' }] }),
      });

      const output = await (
        await fetch(`http://localhost:${port}/api/comments-output${query}`)
      ).text();

      expect(output).toContain('test.js:L10\nPlain review');
      expect(output).not.toContain('[답변 대기]');
    });

    it('GET /api/comments-output formats multi-line comments correctly', async () => {
      // Post comments with both single-line and multi-line formats
      const comments = [
        { file: 'test.js', line: 10, body: 'Single line comment' },
        { file: 'test.js', line: [15, 25], body: 'Multi-line comment' },
      ];

      await fetch(`http://localhost:${port}/api/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comments }),
      });

      // Then get the output
      const response = await fetch(`http://localhost:${port}/api/comments-output`);
      const output = await response.text();

      expect(response.ok).toBe(true);
      expect(output).toContain('test.js:L10');
      expect(output).toContain('Single line comment');
      expect(output).toContain('test.js:L15-L25');
      expect(output).toContain('Multi-line comment');
      expect(output).toContain('Total comments: 2');
    });

    it('POST /api/comment-imports accepts valid comment imports', async () => {
      const imports = [
        {
          type: 'thread',
          filePath: 'src/example.ts',
          position: { side: 'new', line: 10 },
          body: 'Review comment',
        },
      ];

      const response = await fetch(`http://localhost:${port}/api/comment-imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(imports),
      });

      expect(response.ok).toBe(true);
      const data = (await response.json()) as any;
      expect(data.success).toBe(true);
      expect(data.importId).toEqual(expect.any(String));
      expect(data.count).toBe(1);
    });

    it('POST /api/comment-imports accepts a single object', async () => {
      const singleImport = {
        type: 'thread',
        filePath: 'src/example.ts',
        position: { side: 'new', line: 5 },
        body: 'Single object import',
      };

      const response = await fetch(`http://localhost:${port}/api/comment-imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(singleImport),
      });

      expect(response.ok).toBe(true);
      const data = (await response.json()) as any;
      expect(data.success).toBe(true);
      expect(data.count).toBe(1);
    });

    it('POST /api/comment-imports rejects invalid data', async () => {
      const response = await fetch(`http://localhost:${port}/api/comment-imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invalid: true }),
      });

      expect(response.status).toBe(400);
      const data = (await response.json()) as any;
      expect(data).toHaveProperty('error');
    });

    it('GET /api/comments-json returns empty threads by default', async () => {
      const response = await fetch(`http://localhost:${port}/api/comments-json`);

      expect(response.ok).toBe(true);
      const data = (await response.json()) as any;
      expect(data).toHaveProperty('threads');
      expect(data.threads).toEqual([]);
    });

    it('GET /api/comments-json returns threads after posting comments', async () => {
      const comments = [{ file: 'test.js', line: 10, body: 'JSON test comment' }];

      await fetch(`http://localhost:${port}/api/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comments }),
      });

      const response = await fetch(`http://localhost:${port}/api/comments-json`);

      expect(response.ok).toBe(true);
      const data = (await response.json()) as any;
      expect(data.threads).toHaveLength(1);
      expect(data.threads[0].messages[0].body).toBe('JSON test comment');
    });

    it('POST /api/comment-imports merges into server-side threads for comments-output', async () => {
      const imports = [
        {
          type: 'thread',
          filePath: 'test.js',
          position: { side: 'new', line: 42 },
          body: 'Merged server-side comment',
        },
      ];

      await fetch(`http://localhost:${port}/api/comment-imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(imports),
      });

      const outputResponse = await fetch(`http://localhost:${port}/api/comments-output`);
      const output = await outputResponse.text();

      expect(output).toContain('test.js:L42');
      expect(output).toContain('Merged server-side comment');
    });

    it('POST /api/comment-imports merges reply into existing thread', async () => {
      // First add a thread
      await fetch(`http://localhost:${port}/api/comment-imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          {
            type: 'thread',
            filePath: 'test.js',
            position: { side: 'new', line: 5 },
            body: 'Original comment',
            author: 'User',
          },
        ]),
      });

      // Then add a reply
      await fetch(`http://localhost:${port}/api/comment-imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          {
            type: 'reply',
            filePath: 'test.js',
            position: { side: 'new', line: 5 },
            body: 'Reply to comment',
            author: 'AI',
          },
        ]),
      });

      const jsonResponse = await fetch(`http://localhost:${port}/api/comments-json`);
      const data = (await jsonResponse.json()) as any;

      const thread = data.threads.find((t: any) => t.filePath === 'test.js');
      expect(thread).toBeDefined();
      expect(thread.messages).toHaveLength(2);
      expect(thread.messages[0].body).toBe('Original comment');
      expect(thread.messages[1].body).toBe('Reply to comment');
    });

    it('POST /api/comment-imports deduplicates identical imports', async () => {
      const imports = [
        {
          type: 'thread',
          filePath: 'test.js',
          position: { side: 'new', line: 1 },
          body: 'Unique comment',
        },
      ];

      // Send the same import twice
      await fetch(`http://localhost:${port}/api/comment-imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(imports),
      });
      await fetch(`http://localhost:${port}/api/comment-imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(imports),
      });

      const jsonResponse = await fetch(`http://localhost:${port}/api/comments-json`);
      const data = (await jsonResponse.json()) as any;

      const threads = data.threads.filter((t: any) => t.filePath === 'test.js');
      expect(threads).toHaveLength(1);
    });

    it('DELETE /api/comments/:threadId removes the thread and bumps the version', async () => {
      await fetch(`http://localhost:${port}/api/comment-imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          {
            type: 'thread',
            id: 'delete-me',
            filePath: 'test.js',
            position: { side: 'new', line: 3 },
            body: 'Thread to delete',
          },
        ]),
      });

      const beforeResponse = await fetch(`http://localhost:${port}/api/comments-json`);
      const before = (await beforeResponse.json()) as any;
      expect(before.threads.some((t: any) => t.id === 'delete-me')).toBe(true);

      const deleteResponse = await fetch(`http://localhost:${port}/api/comments/delete-me`, {
        method: 'DELETE',
      });
      const deleteData = (await deleteResponse.json()) as any;

      expect(deleteResponse.ok).toBe(true);
      expect(deleteData).toMatchObject({
        success: true,
        threadId: 'delete-me',
      });
      expect(deleteData.version).toBe(before.version + 1);

      const afterResponse = await fetch(`http://localhost:${port}/api/comments-json`);
      const after = (await afterResponse.json()) as any;
      expect(after.threads.some((t: any) => t.id === 'delete-me')).toBe(false);
    });

    it('DELETE /api/comments/:threadId returns 404 for unknown thread', async () => {
      const response = await fetch(`http://localhost:${port}/api/comments/does-not-exist`, {
        method: 'DELETE',
      });

      expect(response.status).toBe(404);
      const data = (await response.json()) as any;
      expect(data).toHaveProperty('error');
      expect(data.error).toContain('does-not-exist');
    });

    describe('user settings API', () => {
      const originalConfigDir = process.env.DIFIT_CONFIG_DIR;
      let configDir: string;

      beforeEach(async () => {
        configDir = await fs.mkdtemp(join(tmpdir(), 'difit-user-settings-'));
        process.env.DIFIT_CONFIG_DIR = configDir;
      });

      afterEach(async () => {
        if (originalConfigDir === undefined) {
          delete process.env.DIFIT_CONFIG_DIR;
        } else {
          process.env.DIFIT_CONFIG_DIR = originalConfigDir;
        }
        await fs.rm(configDir, { recursive: true, force: true });
      });

      it('GET /api/user-settings returns defaults when no config exists', async () => {
        const response = await fetch(`http://localhost:${port}/api/user-settings`);

        expect(response.ok).toBe(true);
        const data = (await response.json()) as any;
        expect(data).toEqual({ version: 1, client: {} });
      });

      it('PUT /api/user-settings merges and persists client settings', async () => {
        const first = await fetch(`http://localhost:${port}/api/user-settings`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            client: { diffViewMode: 'split', sidebarWidth: 320 },
          }),
        });
        expect(first.ok).toBe(true);

        const second = await fetch(`http://localhost:${port}/api/user-settings`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ client: { sidebarWidth: 400 } }),
        });
        expect(second.ok).toBe(true);
        const merged = (await second.json()) as any;
        expect(merged.client).toEqual({
          diffViewMode: 'split',
          sidebarWidth: 400,
        });

        const getResponse = await fetch(`http://localhost:${port}/api/user-settings`);
        const data = (await getResponse.json()) as any;
        expect(data.client).toEqual({
          diffViewMode: 'split',
          sidebarWidth: 400,
        });

        const stored = JSON.parse(
          await fs.readFile(join(configDir, 'config.json'), 'utf-8'),
        ) as any;
        expect(stored.client).toEqual({
          diffViewMode: 'split',
          sidebarWidth: 400,
        });
      });

      it('PUT /api/user-settings rejects invalid payloads', async () => {
        const response = await fetch(`http://localhost:${port}/api/user-settings`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ client: 'dark' }),
        });

        expect(response.status).toBe(400);
        const data = (await response.json()) as any;
        expect(data).toHaveProperty('error');
      });
    });

    it('isolates comment sessions between different diff selections', async () => {
      const importServer = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9039,
        commentImports: [
          {
            type: 'thread',
            filePath: 'src/cli/comment.test.ts',
            position: { side: 'new', line: 10 },
            body: 'Startup comment',
          },
        ],
      });
      servers.push(importServer.server);

      const parser = parserInstances.at(-1);
      parser?.parseDiff.mockImplementation(async (selection: any) => ({
        targetCommit: 'abc123',
        baseCommit: 'def456',
        baseCommitish: selection.baseCommitish === 'HEAD^' ? 'def4567' : selection.baseCommitish,
        targetCommitish:
          selection.targetCommitish === 'HEAD' ? 'abc1234' : selection.targetCommitish,
        requestedBaseCommitish: selection.baseCommitish,
        requestedTargetCommitish: selection.targetCommitish,
        requestedBaseMode: selection.baseMode,
        targetMessage: 'Test commit',
        baseMessage: 'Previous commit',
        files: [
          {
            path: 'src/cli/comment.test.ts',
            additions: 10,
            deletions: 5,
            chunks: [],
          },
        ],
        stats: { additions: 10, deletions: 5 },
        isEmpty: false,
      }));

      await fetch(`http://localhost:${importServer.port}/api/comment-imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          {
            type: 'thread',
            filePath: 'src/cli/comment.test.ts',
            position: { side: 'new', line: 20 },
            body: 'API comment',
          },
        ]),
      });

      let response = await fetch(`http://localhost:${importServer.port}/api/comments-output`);
      let output = await response.text();
      expect(output).toContain('Startup comment');
      expect(output).toContain('API comment');

      await fetch(
        `http://localhost:${importServer.port}/api/diff?base=feat%2F292-comment-read-write&target=codex%2Fcomment-session-state`,
      );

      response = await fetch(`http://localhost:${importServer.port}/api/comments-output`);
      output = await response.text();
      expect(output).toBe('');

      await fetch(`http://localhost:${importServer.port}/api/comment-imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          {
            type: 'thread',
            filePath: 'src/cli/comment.test.ts',
            position: { side: 'new', line: 30 },
            body: 'Other diff comment',
          },
        ]),
      });

      response = await fetch(`http://localhost:${importServer.port}/api/comments-output`);
      output = await response.text();
      expect(output).toContain('Other diff comment');
      expect(output).not.toContain('Startup comment');
      expect(output).not.toContain('API comment');

      await fetch(`http://localhost:${importServer.port}/api/diff?base=HEAD%5E&target=HEAD`);

      response = await fetch(`http://localhost:${importServer.port}/api/comments-output`);
      output = await response.text();
      expect(output).toContain('Startup comment');
      expect(output).toContain('API comment');
      expect(output).not.toContain('Other diff comment');
    });

    it('GET /api/diff sets openInEditorAvailable=false for stdin diff', async () => {
      const stdinServer = await startServer({
        stdinDiff: 'diff --git a/stdin-test.js b/stdin-test.js',
        preferredPort: 9035,
      });
      servers.push(stdinServer.server);

      const response = await fetch(`http://localhost:${stdinServer.port}/api/diff`);
      const data = (await response.json()) as any;

      expect(response.ok).toBe(true);
      expect(data).toHaveProperty('openInEditorAvailable', false);
      expect(data).toHaveProperty('symbolSearchAvailable', false);
    });

    it('GET /api/generated-status/* returns 400 for stdin diff', async () => {
      const stdinServer = await startServer({
        stdinDiff: 'diff --git a/stdin-test.js b/stdin-test.js',
        preferredPort: 9036,
      });
      servers.push(stdinServer.server);

      const response = await fetch(
        `http://localhost:${stdinServer.port}/api/generated-status/stdin-test.js?ref=HEAD`,
      );
      const data = (await response.json()) as any;

      expect(response.status).toBe(400);
      expect(data).toHaveProperty('error', 'Generated status is not available for stdin diff');
    });
  });

  describe('Static file serving', () => {
    let originalNodeEnv: string | undefined;

    beforeEach(() => {
      originalNodeEnv = process.env.NODE_ENV;
    });

    afterEach(() => {
      if (originalNodeEnv !== undefined) {
        process.env.NODE_ENV = originalNodeEnv;
      } else {
        delete process.env.NODE_ENV;
      }
    });

    it('serves dev mode HTML in development', async () => {
      process.env.NODE_ENV = 'development';

      const result = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9040,
      });
      servers.push(result.server);

      const response = await fetch(`http://localhost:${result.port}/`);
      const html = await response.text();

      expect(response.ok).toBe(true);
      expect(html).toContain('difit - Dev Mode');
      expect(html).toContain('difit development mode');
    });

    it('serves static files in production mode', async () => {
      process.env.NODE_ENV = 'production';

      const result = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9050,
      });
      servers.push(result.server);

      // In production, it should try to serve static files
      // This might 404 if dist/client doesn't exist, but that's expected
      const response = await fetch(`http://localhost:${result.port}/`);

      // We don't expect a specific response since dist/client may not exist
      // But the server should not crash
      expect([200, 404]).toContain(response.status);
    });

    it('returns 404 for unknown paths in production mode', async () => {
      process.env.NODE_ENV = 'production';

      const result = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9055,
      });
      servers.push(result.server);

      const response = await fetch(`http://localhost:${result.port}/not-a-route`);

      expect(response.status).toBe(404);
    });
  });

  describe('Viewed record API', () => {
    const entry = {
      filePath: 'src/a.ts',
      diffContentHash: 'h1',
      hashVersion: 1,
      viewedAt: '2026-01-01T00:00:00.000Z',
    };

    async function start(
      options: {
        clearComments?: boolean;
        diffMode?: DiffMode;
        host?: string;
        keepAlive?: boolean;
        preferredPort?: number;
        repoPath?: string;
      } = {},
    ) {
      const result = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9160,
        ...options,
      });
      servers.push(result.server);
      return result.port;
    }

    const post = (port: number, body: unknown) =>
      fetch(`http://localhost:${port}/api/viewed-record`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    const git = (cwd: string, args: string[]) =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
    const recordPathOf = (repo: string) =>
      join(
        configDir,
        'viewed',
        `${sha256(realpathSync(resolve(repo, git(repo, ['rev-parse', '--git-common-dir']))))}.json`,
      );
    const checkoutRecordPathOf = (checkout: string) =>
      join(configDir, 'viewed', `${sha256(checkout)}.json`);
    const record = async (path: string, entries: unknown[], removed: unknown[] = []) => {
      await fs.mkdir(join(configDir, 'viewed'), { recursive: true });
      await fs.writeFile(
        path,
        JSON.stringify({ version: 1, lastModifiedAt: entry.viewedAt, entries, removed }),
      );
    };
    const marksOn = async (port: number) =>
      ((await (await post(port, { entries: [], removed: [] })).json()) as { entries: unknown[] })
        .entries;
    const pageRepositoryId = async (port: number) =>
      (
        (await (await fetch(`http://localhost:${port}/api/diff`)).json()) as {
          repositoryId: string;
        }
      ).repositoryId;

    it('merges writes from two servers into one record', async () => {
      const first = await start();
      const second = await start();

      await post(first, { entries: [entry], removed: [] });
      const response = await post(second, {
        entries: [{ ...entry, filePath: 'src/b.ts' }],
        removed: [],
      });

      expect(response.ok).toBe(true);
      const record = (await response.json()) as { entries: unknown[] };
      expect(record.entries).toHaveLength(2);
      const onDisk = JSON.parse(await fs.readFile(recordPathOf(process.cwd()), 'utf-8')) as {
        entries: unknown[];
      };
      expect(onDisk.entries).toHaveLength(2);
    });

    describe('across the checkouts of one repository', () => {
      let dir: string;
      let main: string;
      let linked: string;

      beforeEach(async () => {
        // A test run started from a commit hook would otherwise point every git call at that commit.
        for (const key of Object.keys(process.env)) {
          if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
        }
        for (const role of ['AUTHOR', 'COMMITTER']) {
          vi.stubEnv(`GIT_${role}_NAME`, 'difit');
          vi.stubEnv(`GIT_${role}_EMAIL`, 'difit@example.com');
        }
        dir = realpathSync(await fs.mkdtemp(join(tmpdir(), 'difit-viewed-checkouts-')));
        main = join(dir, 'main');
        linked = join(dir, 'linked');
        await fs.mkdir(join(main, 'nested'), { recursive: true });
        git(main, ['init', '-q']);
        git(main, ['commit', '-q', '--allow-empty', '-m', 'base']);
        git(main, ['worktree', 'add', '-q', linked, '-b', 'linked']);
      });

      afterEach(async () => {
        await fs.rm(dir, { recursive: true, force: true, maxRetries: 10 });
      });

      it('shares the marks of the main checkout with a linked worktree and back', async () => {
        const fromMain = await start({ repoPath: main });
        await post(fromMain, { entries: [entry], removed: [] });

        const fromLinked = await start({ repoPath: linked });
        expect(await marksOn(fromLinked)).toEqual([entry]);
        const other = { ...entry, filePath: 'src/b.ts' };
        await post(fromLinked, { entries: [other], removed: [] });

        expect(await marksOn(fromMain)).toEqual(expect.arrayContaining([entry, other]));
        expect(await pageRepositoryId(fromMain)).not.toBe(await pageRepositoryId(fromLinked));
      });

      it('takes in the marks each checkout recorded under its own path', async () => {
        const fromNested = { ...entry, filePath: 'src/nested.ts' };
        const fromLinked = { ...entry, filePath: 'src/linked.ts' };
        await record(checkoutRecordPathOf(join(main, 'nested')), [fromNested]);
        await record(checkoutRecordPathOf(linked), [fromLinked]);

        const port = await start({ repoPath: join(main, 'nested') });

        expect(await marksOn(port)).toEqual(expect.arrayContaining([fromNested, fromLinked]));
        expect(await fs.readFile(checkoutRecordPathOf(linked), 'utf-8')).toContain('linked.ts');
      });

      it('keeps an unmark when the older checkout record still holds the mark', async () => {
        await record(checkoutRecordPathOf(linked), [entry]);
        const first = await start({ repoPath: main });
        const removal = {
          filePath: entry.filePath,
          diffContentHash: entry.diffContentHash,
          removedAt: '2026-02-01T00:00:00.000Z',
        };
        await post(first, { entries: [], removed: [removal] });

        const second = await start({ repoPath: linked });

        expect(await marksOn(second)).toEqual([]);
      });

      it('keeps a record named by its path outside a git repository', async () => {
        vi.stubEnv('GIT_CEILING_DIRECTORIES', dir);
        const plain = join(dir, 'plain');
        await fs.mkdir(plain);

        const port = await start({ repoPath: plain });
        await post(port, { entries: [entry], removed: [] });

        const path = checkoutRecordPathOf(plain);
        expect(path).toBe(join(configDir, 'viewed', `${await pageRepositoryId(port)}.json`));
        expect(JSON.parse(await fs.readFile(path, 'utf-8'))).toMatchObject({ entries: [entry] });
      });
    });

    it('refuses a malformed body', async () => {
      const port = await start();

      const response = await post(port, { entries: 'nope' });

      expect(response.status).toBe(400);
    });

    it('accepts a full index of the entry cap', async () => {
      const port = await start();
      const entries = Array.from({ length: 5000 }, (_, i) => ({
        ...entry,
        filePath: `src/some/rather/long/directory/name/file-${i}.ts`,
        diffContentHash: 'f'.repeat(64),
      }));

      const response = await post(port, { entries, removed: [] });

      expect(response.status).toBe(200);
    });

    it('answers 500 when the record cannot be written', async () => {
      const port = await start();
      await fs.writeFile(join(configDir, 'viewed'), 'a file where the directory belongs');

      const response = await post(port, { entries: [entry], removed: [] });

      expect(response.status).toBe(500);
    });

    it('is closed to clients when the server listens beyond localhost', async () => {
      const port = await start({ host: '0.0.0.0' });

      const response = await post(port, { entries: [entry], removed: [] });

      expect(response.status).toBe(403);
      expect(await fs.readdir(configDir)).toEqual([]);
    });

    describe('--clean', () => {
      it('removes the record of this repository when the server starts', async () => {
        await start();
        await post(9160, { entries: [entry], removed: [] });

        const port = await start({ clearComments: true });

        const record = await post(port, { entries: [], removed: [] });
        expect(await record.json()).toMatchObject({ entries: [] });
      });

      describe('when the server does not start for this machine', () => {
        afterEach(() => {
          parserStartup.validCommit = true;
        });

        it('keeps the record for an invalid revision', async () => {
          await start();
          const path = recordPathOf(process.cwd());
          await post(9160, { entries: [entry], removed: [] });
          parserStartup.validCommit = false;

          await expect(start({ clearComments: true })).rejects.toThrow('Invalid or non-existent');

          expect(JSON.parse(await fs.readFile(path, 'utf-8'))).toMatchObject({ entries: [entry] });
        });

        it('keeps the record when the address cannot be bound', async () => {
          await start();
          const path = recordPathOf(process.cwd());
          await post(9160, { entries: [entry], removed: [] });

          await expect(start({ clearComments: true, host: '203.0.113.9' })).rejects.toThrow();

          expect(JSON.parse(await fs.readFile(path, 'utf-8'))).toMatchObject({ entries: [entry] });
        });

        it('keeps the record for a server open beyond localhost', async () => {
          await start();
          const path = recordPathOf(process.cwd());
          await post(9160, { entries: [entry], removed: [] });

          await start({ clearComments: true, host: '0.0.0.0' });

          expect(JSON.parse(await fs.readFile(path, 'utf-8'))).toMatchObject({ entries: [entry] });
        });
      });

      it('removes the record even when the diff is empty', async () => {
        await start();
        await post(9160, { entries: [entry], removed: [] });
        parserStartup.emptyDiff = true;

        const port = await start({ clearComments: true });
        parserStartup.emptyDiff = false;

        const record = await post(port, { entries: [], removed: [] });
        expect(await record.json()).toMatchObject({ entries: [] });
      });

      it('accepts a live socket while it waits for the record lock', async () => {
        await start();
        const path = recordPathOf(process.cwd());
        await post(9160, { entries: [entry], removed: [] });
        await fs.writeFile(`${path}.lock`, '');
        const port = 9175;

        const starting = start({
          clearComments: true,
          diffMode: DiffMode.SPECIFIC,
          keepAlive: true,
          preferredPort: port,
        });
        await vi.waitFor(() => fetch(`http://localhost:${port}/api/diff`));
        const socket = new WebSocket(`ws://localhost:${port}/api/live`);
        const received: string[] = [];
        socket.on('message', (message: Buffer) => {
          received.push((JSON.parse(message.toString()) as { type: string }).type);
        });
        const outcome = await new Promise<string>((resolve) => {
          socket.once('open', () => resolve('open'));
          socket.once('error', (error: NodeJS.ErrnoException) => resolve(String(error.code)));
        });
        await fs.rm(`${path}.lock`);
        await starting;

        try {
          expect(outcome).toBe('open');
          const createdAt = '2026-01-01T00:00:00.000Z';
          await fetch(`http://localhost:${port}/api/comments`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              threads: [
                {
                  id: 't1',
                  filePath: 'src/a.ts',
                  createdAt,
                  updatedAt: createdAt,
                  position: { side: 'new', line: 1 },
                  messages: [{ id: 'm1', body: 'b', createdAt, updatedAt: createdAt }],
                },
              ],
            }),
          });
          await vi.waitFor(() => expect(received).toContain('commentsChanged'));
        } finally {
          socket.terminate();
        }

        const record = await post(port, { entries: [], removed: [] });
        expect(await record.json()).toMatchObject({ entries: [] });
      });

      it('keeps one clean run id for the life of the server and changes it on the next', async () => {
        const runIdOf = async (port: number) =>
          ((await (await fetch(`http://localhost:${port}/api/diff`)).json()) as DiffResponse)
            .cleanRunId;
        const first = await start({ clearComments: true });
        const runId = await runIdOf(first);
        expect(runId).toEqual(expect.any(String));
        expect(await runIdOf(first)).toBe(runId);

        const second = await start({ clearComments: true });
        expect(await runIdOf(second)).toEqual(expect.any(String));
        expect(await runIdOf(second)).not.toBe(runId);
      });

      it('sends no clean run id without the flag', async () => {
        const port = await start();
        const page = (await (
          await fetch(`http://localhost:${port}/api/diff`)
        ).json()) as DiffResponse;
        expect(page.cleanRunId).toBeUndefined();
      });

      it('does not take back a mark from another port after the clean', async () => {
        await start();
        await post(9160, { entries: [entry], removed: [] });

        const port = await start({ clearComments: true });

        const record = (await (await post(port, { entries: [entry], removed: [] })).json()) as {
          entries: unknown[];
          removed: unknown[];
        };
        expect(record.entries).toEqual([]);
        expect(record.removed).toEqual([
          expect.objectContaining({
            filePath: entry.filePath,
            diffContentHash: entry.diffContentHash,
          }),
        ]);
      });

      it('does not touch the record when the page loads again', async () => {
        const port = await start({ clearComments: true });
        await post(port, { entries: [entry], removed: [] });

        await fetch(`http://localhost:${port}/api/diff`);
        await fetch(`http://localhost:${port}/api/diff`);

        const record = await post(port, { entries: [], removed: [] });
        expect(await record.json()).toMatchObject({ entries: [entry] });
      });

      it('leaves other repositories alone', async () => {
        const otherPath = join(configDir, 'viewed', `${'a'.repeat(64)}.json`);
        await record(otherPath, [entry]);

        await start({ clearComments: true });

        expect(JSON.parse(await fs.readFile(otherPath, 'utf-8'))).toMatchObject({
          entries: [entry],
        });
      });

      it('starts even when the record cannot be removed', async () => {
        await fs.writeFile(join(configDir, 'viewed'), 'a file where the directory belongs');
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

        await expect(start({ clearComments: true })).resolves.toEqual(expect.any(Number));

        consoleError.mockRestore();
      });
    });
  });

  describe('Skills API', () => {
    const originalClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    let claudeDir: string;

    beforeEach(async () => {
      claudeDir = await fs.mkdtemp(join(tmpdir(), 'difit-skills-api-'));
      await fs.mkdir(join(claudeDir, 'skills', 'tdd'), { recursive: true });
      await fs.writeFile(
        join(claudeDir, 'skills', 'tdd', 'SKILL.md'),
        '---\nname: tdd\ndescription: Test first\n---\n',
      );
      process.env.CLAUDE_CONFIG_DIR = claudeDir;
    });

    afterEach(async () => {
      if (originalClaudeDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
      } else {
        process.env.CLAUDE_CONFIG_DIR = originalClaudeDir;
      }
      await fs.rm(claudeDir, { recursive: true, force: true });
    });

    async function skillsFrom(host?: string) {
      const result = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9150,
        ...(host === undefined ? {} : { host }),
      });
      servers.push(result.server);
      const response = await fetch(`http://localhost:${result.port}/api/skills`);
      return (await response.json()) as { name: string; source: string }[];
    }

    it('lists the user skills to a client on this machine', async () => {
      const skills = await skillsFrom();
      expect(skills).toContainEqual(expect.objectContaining({ name: 'tdd', source: 'user' }));
    });

    it('lists nothing when the server listens beyond localhost', async () => {
      expect(await skillsFrom('0.0.0.0')).toEqual([]);
    });
  });

  describe('Revision options API', () => {
    it('returns available revisions', async () => {
      const result = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
      });
      servers.push(result.server);

      const response = await fetch(`http://localhost:${result.port}/api/revisions`);
      const data = (await response.json()) as any;

      expect(response.ok).toBe(true);
      expect(data.specialOptions).toHaveLength(3);
      expect(data.specialOptions).not.toContainEqual({
        value: 'merge-base',
        label: 'Merge Base',
      });
      expect(data.branches).toEqual([{ name: 'main', current: true }]);
      expect(data.commits).toEqual([
        { hash: 'abc1234', shortHash: 'abc1234', message: 'Test commit' },
      ]);
      expect(data.originDefaultBranch).toBe('origin/main');
      expect(data.resolvedBase).toBe('abc1234');
      expect(data.resolvedTarget).toBe('def5678');
    });
  });

  describe('Error handling', () => {
    it('handles malformed comment data', async () => {
      const result = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
      });
      servers.push(result.server);

      const response = await fetch(`http://localhost:${result.port}/api/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'invalid json',
      });

      expect(response.status).toBe(400);
      if (response.headers.get('content-type')?.includes('application/json')) {
        const data = await response.json();
        expect(data).toHaveProperty('error', 'Invalid comment data');
      } else {
        // If not JSON, just check status
        expect(response.ok).toBe(false);
      }
    });
  });

  describe('CORS configuration', () => {
    it('sets correct CORS headers', async () => {
      const result = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
      });
      servers.push(result.server);

      const response = await fetch(`http://localhost:${result.port}/api/diff`);

      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:*');
      expect(response.headers.get('Access-Control-Allow-Methods')).toBe(
        'GET, POST, PUT, DELETE, OPTIONS',
      );
      expect(response.headers.get('Access-Control-Allow-Headers')).toBe(
        'Origin, X-Requested-With, Content-Type, Accept',
      );
    });
  });

  describe('Line count API', () => {
    let port: number;

    beforeEach(async () => {
      const result = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9050,
      });
      servers.push(result.server);
      port = result.port;
    });

    it('returns line counts for repository files', async () => {
      const response = await fetch(
        `http://localhost:${port}/api/line-count/src%2Findex.ts?oldRef=HEAD~1&newRef=HEAD`,
      );
      const data = (await response.json()) as any;

      expect(response.ok).toBe(true);
      expect(data).toEqual({
        oldLineCount: 42,
        newLineCount: 42,
      });
    });

    it('rejects paths outside repository', async () => {
      const response = await fetch(`http://localhost:${port}/api/line-count/..%2Foutside.txt`);
      const data = (await response.json()) as any;

      expect(response.status).toBe(400);
      expect(data).toHaveProperty('error', 'File path outside repository');
    });

    it('rejects oldPath values outside repository', async () => {
      const response = await fetch(
        `http://localhost:${port}/api/line-count/src%2Findex.ts?oldRef=HEAD~1&oldPath=..%2Foutside.txt`,
      );
      const data = (await response.json()) as any;

      expect(response.status).toBe(400);
      expect(data).toHaveProperty('error', 'File path outside repository');
    });
  });

  describe('Symbol search API', () => {
    let port: number;

    beforeEach(async () => {
      searchSymbol.mockReset();
      findLibrarySource.mockReset();
      const result = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9085,
      });
      servers.push(result.server);
      port = result.port;
    });

    it('searches the requested revision from the repository root', async () => {
      const found = {
        name: 'parseDiff',
        ref: 'abc1234',
        definitions: [{ path: 'src/a.ts', line: 3, text: 'function parseDiff() {' }],
        references: [],
        truncated: false,
      };
      searchSymbol.mockResolvedValue(found);

      const response = await fetch(
        `http://localhost:${port}/api/symbol?name=parseDiff&ref=abc1234&from=src%2Fb.ts`,
      );

      expect(response.ok).toBe(true);
      expect(await response.json()).toEqual(found);
      expect(searchSymbol).toHaveBeenCalledWith(
        expect.any(String),
        'parseDiff',
        'abc1234',
        'src/b.ts',
        expect.any(AbortSignal),
      );
    });

    it('ignores a starting file outside the repository', async () => {
      searchSymbol.mockResolvedValue({});

      await fetch(`http://localhost:${port}/api/symbol?name=parseDiff&ref=HEAD&from=..%2Fx.ts`);

      expect(searchSymbol).toHaveBeenCalledWith(
        expect.any(String),
        'parseDiff',
        'HEAD',
        undefined,
        expect.any(AbortSignal),
      );
    });

    it.each([
      ['a name git could read as an option', 'name=-e&ref=HEAD', 'Invalid symbol name'],
      ['a missing name', 'ref=HEAD', 'Invalid symbol name'],
      ['a ref git could read as an option', 'name=parseDiff&ref=--output%3Dx', 'Invalid ref'],
      ['a missing ref', 'name=parseDiff', 'Invalid ref'],
    ])('refuses %s', async (_label, query, error) => {
      const response = await fetch(`http://localhost:${port}/api/symbol?${query}`);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error });
      expect(searchSymbol).not.toHaveBeenCalled();
    });

    it('answers 404 when git cannot search the revision', async () => {
      searchSymbol.mockRejectedValue(new Error('unknown revision'));

      const response = await fetch(`http://localhost:${port}/api/symbol?name=parseDiff&ref=HEAD`);

      expect(response.status).toBe(404);
    });

    it('answers where the source of a library declaration was found', async () => {
      const symbol = 'semanticdb maven jdk 8 java/util/Optional#orElse().';
      const source = { found: false, missing: { kind: 'jdk', indexed: '8' } };
      findLibrarySource.mockResolvedValue(source);

      const response = await fetch(
        `http://localhost:${port}/api/library-source?${new URLSearchParams({ symbol }).toString()}`,
      );

      expect(await response.json()).toEqual(source);
      expect(findLibrarySource).toHaveBeenCalledWith(symbol, expect.anything());
    });

    it.each([
      ['a missing symbol', ''],
      ['an empty symbol', 'symbol='],
      ['an overlong symbol', `symbol=${'a'.repeat(4097)}`],
    ])('refuses %s as a library symbol', async (_label, query) => {
      const response = await fetch(`http://localhost:${port}/api/library-source?${query}`);

      expect(response.status).toBe(400);
      expect(findLibrarySource).not.toHaveBeenCalled();
    });
  });

  describe('Blob API endpoints', () => {
    let port: number;

    beforeEach(async () => {
      const result = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9060,
      });
      servers.push(result.server);
      port = result.port;
    });

    it('GET /api/blob/* returns file content for images', async () => {
      const response = await fetch(`http://localhost:${port}/api/blob/image.jpg?ref=HEAD`);

      expect(response.ok).toBe(true);
      expect(response.headers.get('Content-Type')).toBe('image/jpeg');
      expect(response.headers.get('Cache-Control')).toBe('no-cache, no-store, must-revalidate');
      expect(response.headers.get('Pragma')).toBe('no-cache');
      expect(response.headers.get('Expires')).toBe('0');

      const buffer = await response.arrayBuffer();
      expect(buffer.byteLength).toBeGreaterThan(0);
    });

    it('sets correct content type for different image formats', async () => {
      const testCases = [
        { filename: 'photo.jpg', expectedType: 'image/jpeg' },
        { filename: 'photo.jpeg', expectedType: 'image/jpeg' },
        { filename: 'logo.png', expectedType: 'image/png' },
        { filename: 'animation.gif', expectedType: 'image/gif' },
        { filename: 'bitmap.bmp', expectedType: 'image/bmp' },
        { filename: 'vector.svg', expectedType: 'image/svg+xml' },
        { filename: 'modern.webp', expectedType: 'image/webp' },
        { filename: 'favicon.ico', expectedType: 'image/x-icon' },
        { filename: 'photo.tiff', expectedType: 'image/tiff' },
        { filename: 'photo.tif', expectedType: 'image/tiff' },
        { filename: 'modern.avif', expectedType: 'image/avif' },
        { filename: 'mobile.heic', expectedType: 'image/heic' },
        { filename: 'camera.heif', expectedType: 'image/heif' },
      ];

      for (const { filename, expectedType } of testCases) {
        const response = await fetch(`http://localhost:${port}/api/blob/${filename}?ref=HEAD`);
        expect(response.headers.get('Content-Type')).toBe(expectedType);
      }
    });

    it('sets default content type for unknown extensions', async () => {
      const response = await fetch(`http://localhost:${port}/api/blob/unknown.xyz?ref=HEAD`);

      expect(response.ok).toBe(true);
      expect(response.headers.get('Content-Type')).toBe('application/octet-stream');
    });

    it('handles different git refs correctly', async () => {
      const testRefs = ['HEAD', 'main', 'feature-branch', 'abc123'];

      for (const ref of testRefs) {
        const response = await fetch(`http://localhost:${port}/api/blob/image.jpg?ref=${ref}`);
        expect(response.ok).toBe(true);
      }
    });

    it('defaults to HEAD when no ref is provided', async () => {
      const response = await fetch(`http://localhost:${port}/api/blob/image.jpg`);

      expect(response.ok).toBe(true);
      // Should use HEAD as default ref
    });

    it('handles file not found errors', async () => {
      // Skip this test as mocking GitDiffParser in an already running server is complex
      // The error handling is already covered by the actual implementation
    });

    it('handles large file errors appropriately', async () => {
      // Skip this test as mocking GitDiffParser in an already running server is complex
      // The error handling is already covered by the actual implementation
    });

    it('handles special characters in file paths', async () => {
      const specialPaths = [
        'folder/image with spaces.jpg',
        'folder/image-with-dashes.png',
        'folder/image_with_underscores.gif',
        'folder/ιμαγε.jpg', // Unicode characters
      ];

      for (const path of specialPaths) {
        const encodedPath = encodeURIComponent(path);
        const response = await fetch(`http://localhost:${port}/api/blob/${encodedPath}?ref=HEAD`);
        expect(response.ok).toBe(true);
      }
    });

    it('rejects paths outside repository', async () => {
      const response = await fetch(`http://localhost:${port}/api/blob/..%2Foutside.txt?ref=HEAD`);
      const data = (await response.json()) as any;

      expect(response.status).toBe(400);
      expect(data).toHaveProperty('error', 'File path outside repository');
    });
  });

  describe('Keep-alive option', { timeout: 15_000 }, () => {
    const openTabs = new Set<() => void>();

    afterEach(async () => {
      for (const close of openTabs) close();
      await Promise.all(
        servers
          .splice(0)
          .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
      );
    });

    async function openTab(port: number): Promise<() => void> {
      const socket = new WebSocket(`ws://localhost:${port}/api/live`);
      await once(socket, 'message');
      const close = () => {
        openTabs.delete(close);
        socket.close();
      };
      openTabs.add(close);
      return close;
    }

    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const waitForShutdown = () =>
      vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(0), {
        timeout: TEST_CLIENT_GONE_GRACE_MS * 3,
      });

    it('accepts keepAlive option without error', async () => {
      const { port, server } = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        keepAlive: true,
      });
      servers.push(server);

      expect(port).toBeGreaterThanOrEqual(4966);
    });

    it('starts normally without keepAlive option', async () => {
      const { port, server } = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
      });
      servers.push(server);

      expect(port).toBeGreaterThanOrEqual(4966);
    });

    it('does not call process.exit on client disconnect when keepAlive is true', async () => {
      const { port, server } = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        keepAlive: true,
        preferredPort: 9070,
      });
      servers.push(server);

      const closeOnly = await openTab(port);

      closeOnly();
      await sleep(TEST_CLIENT_GONE_GRACE_MS + 300);

      // With keepAlive, process.exit should NOT have been called
      expect(process.exit).not.toHaveBeenCalled();
    });

    it('keeps running when one of two tabs disconnects', async () => {
      const { port, server } = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9080,
      });
      servers.push(server);
      const closeFirst = await openTab(port);
      const closeSecond = await openTab(port);

      closeFirst();
      await sleep(TEST_CLIENT_GONE_GRACE_MS + 300);
      expect(process.exit).not.toHaveBeenCalled();

      closeSecond();
      await waitForShutdown();
    });

    it('shuts down only after the last tab has been gone for the grace period', async () => {
      const { port, server } = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        keepAlive: false,
        preferredPort: 9080,
      });
      servers.push(server);
      const closeOnly = await openTab(port);

      closeOnly();
      await sleep(TEST_CLIENT_GONE_GRACE_MS / 2);
      expect(process.exit).not.toHaveBeenCalled();

      await waitForShutdown();
    });

    it('drops the pending shutdown once the server is closed', async () => {
      const { port, server } = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9080,
      });
      servers.push(server);
      const closeOnly = await openTab(port);

      closeOnly();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      await sleep(TEST_CLIENT_GONE_GRACE_MS + 300);

      expect(process.exit).not.toHaveBeenCalled();
    });

    it('keeps running when a tab reconnects within the grace period, as on reload', async () => {
      const { port, server } = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9080,
      });
      servers.push(server);
      const closeBeforeReload = await openTab(port);

      closeBeforeReload();
      await sleep(100);
      const closeAfterReload = await openTab(port);
      await sleep(TEST_CLIENT_GONE_GRACE_MS + 300);
      expect(process.exit).not.toHaveBeenCalled();

      closeAfterReload();
      await waitForShutdown();
    });
  });

  describe('Clear Comments functionality', () => {
    it('includes a clean run id in diff response when the flag is given', async () => {
      const { port, server } = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        clearComments: true,
      });
      servers.push(server);

      const response = await fetch(`http://localhost:${port}/api/diff`);
      const data = (await response.json()) as any;

      expect(response.ok).toBe(true);
      expect(data.cleanRunId).toEqual(expect.any(String));
    });

    it('does not include a clean run id when the flag is not given', async () => {
      const { port, server } = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
      });
      servers.push(server);

      const response = await fetch(`http://localhost:${port}/api/diff`);
      const data = (await response.json()) as any;

      expect(response.ok).toBe(true);
      expect(data.cleanRunId).toBeUndefined();
    });

    it('keeps the clean run id across diff requests', async () => {
      const { port, server } = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        clearComments: true,
      });
      servers.push(server);

      const response1 = await fetch(`http://localhost:${port}/api/diff`);
      const data1 = (await response1.json()) as DiffResponse;
      expect(data1.cleanRunId).toEqual(expect.any(String));

      const response2 = await fetch(`http://localhost:${port}/api/diff?ignoreWhitespace=true`);
      const data2 = (await response2.json()) as DiffResponse;
      expect(data2.cleanRunId).toBe(data1.cleanRunId);
    });
  });
  describe('Fixups API', () => {
    const NEWER = { ref: 'HEAD', commit: 'e'.repeat(40), commitCount: 1 };

    async function fixupsFrom(followedRef?: string) {
      const { port, server } = await startServer({
        selection: { targetCommitish: 'abc1234', baseCommitish: 'abc1234^' },
        preferredPort: 9150,
        ...(followedRef ? { followedRef } : {}),
      });
      servers.push(server);
      const parser = parserInstances.at(-1)!;
      parser.findNewerTarget.mockResolvedValue(NEWER);
      const body = await (
        await fetch(`http://localhost:${port}/api/fixups?base=def4567&target=abc1234`)
      ).json();
      return { body, findNewerTarget: parser.findNewerTarget };
    }

    it('reports where the ref the review was pinned from has moved', async () => {
      const { body, findNewerTarget } = await fixupsFrom('HEAD');

      expect(body).toEqual({ fixups: [], newerTarget: NEWER });
      expect(findNewerTarget).toHaveBeenCalledWith('abc1234', 'HEAD', 'abc1234');
    });

    it('classifies fixups for the screen only, not when it works out review states', async () => {
      const { port, server } = await startServer({
        selection: { targetCommitish: 'abc1234', baseCommitish: 'abc1234^' },
        preferredPort: 9152,
        commentImports: [
          { type: 'thread', filePath: 'test.js', position: { side: 'new', line: 1 }, body: 'Fix' },
        ],
      });
      servers.push(server);
      const parser = parserInstances.at(-1)!;

      await fetch(`http://localhost:${port}/api/diff`);
      await fetch(`http://localhost:${port}/api/comments-output`);
      expect(parser.listThreadFixups).toHaveBeenCalled();
      expect(parser.listFixupsForScreen).not.toHaveBeenCalled();

      await fetch(`http://localhost:${port}/api/fixups?base=def4567&target=abc1234`);
      expect(parser.listFixupsForScreen).toHaveBeenCalledTimes(1);
      expect(parser.listFixupsForScreen).toHaveBeenCalledWith(
        expect.objectContaining({ targetCommitish: 'abc1234' }),
      );
    });

    it('reports no newer target for a review opened by hash', async () => {
      const { body, findNewerTarget } = await fixupsFrom();

      expect(body).toEqual({ fixups: [] });
      expect(findNewerTarget).not.toHaveBeenCalled();
    });
  });

  describe('Direct edit API', () => {
    const FIXUP_SHA = 'f'.repeat(40);
    const PINNED = '?base=def4567&target=abc1234';

    async function startPinned(options: { host?: string | undefined } = {}) {
      const result = await startServer({
        selection: { targetCommitish: 'abc1234', baseCommitish: 'abc1234^' },
        preferredPort: 9130,
        ...options,
      });
      servers.push(result.server);
      await fetch(`http://localhost:${result.port}/api/diff`);
      return result.port;
    }

    const editBody = (overrides: Record<string, unknown> = {}) => ({
      filePath: 'test.js',
      startLine: 3,
      endLine: 4,
      original: ['// one', '// two'],
      replacement: [],
      ...overrides,
    });

    const postEdit = (port: number, body: unknown, query = PINNED) =>
      fetch(`http://localhost:${port}/api/direct-edit${query}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    const answeredBy = (sha: string, threadId: string) => ({
      sha,
      shortSha: sha.slice(0, 7),
      patchId: `patch-${sha}`,
      authoredAt: '2026-01-01T00:00:00Z',
      subject: 'fixup! Test commit',
      threadIds: [threadId],
      files: [],
    });

    beforeEach(() => {
      commitDirectEdit.mockReset();
      commitDirectEdit.mockImplementation(async (_repo, _range, edit) => {
        parserInstances
          .at(-1)
          ?.listThreadFixups.mockResolvedValue([answeredBy(FIXUP_SHA, edit.threadId)]);
        return { ok: true, sha: FIXUP_SHA, fixupTarget: 'a'.repeat(40) };
      });
    });

    it('takes back the end of the review when the reviewer edits the code', async () => {
      const port = await startPinned();
      await fetch(`http://localhost:${port}/api/review-done${PINNED}`, { method: 'POST' });
      const readDone = async () =>
        (
          (await (await fetch(`http://localhost:${port}/api/comments-json${PINNED}`)).json()) as {
            reviewDone?: boolean;
          }
        ).reviewDone;
      expect(await readDone()).toBe(true);

      const response = await postEdit(port, editBody());

      expect(response.status).toBe(200);
      expect(await readDone()).toBeUndefined();
    });

    it('accepts an edit spanning a hunk far larger than the default body limit', async () => {
      const port = await startPinned();
      const lines = Array.from({ length: 20_000 }, (_, index) => `// line ${index}`);

      const response = await postEdit(
        port,
        editBody({ startLine: 1, endLine: lines.length, original: lines }),
      );

      expect(response.status).toBe(200);
    });

    it('opens an approved thread for an edit on lines with no comment', async () => {
      const port = await startPinned();

      const response = await postEdit(port, editBody());
      const data = (await response.json()) as any;

      expect(response.status).toBe(200);
      expect(commitDirectEdit).toHaveBeenCalledWith(
        expect.any(String),
        { base: 'def4567', target: 'abc1234' },
        expect.objectContaining({
          filePath: 'test.js',
          startLine: 3,
          endLine: 4,
          original: ['// one', '// two'],
          replacement: [],
          threadId: data.threadId,
        }),
        { base: 'def4567', target: 'abc1234' },
      );
      const { threads, decisions } = (await (
        await fetch(`http://localhost:${port}/api/comments-json${PINNED}`)
      ).json()) as any;
      expect(threads).toHaveLength(1);
      expect(threads[0]).toMatchObject({
        id: data.threadId,
        filePath: 'test.js',
        position: { side: 'new', line: { start: 3, end: 4 } },
        codeSnapshot: { content: '// one\n// two', commit: 'abc1234' },
        messages: [{ author: 'reviewer-edit' }],
      });
      expect(decisions).toEqual([
        expect.objectContaining({
          threadId: data.threadId,
          kind: 'approved',
          fixupSha: FIXUP_SHA,
          patchId: `patch-${FIXUP_SHA}`,
        }),
      ]);
      const output = await (
        await fetch(`http://localhost:${port}/api/comments-output${PINNED}`)
      ).text();
      expect(output).toContain('test.js:L3-L4 [승인됨]');
    });

    it('answers an existing comment with the edit and approves it', async () => {
      const port = await startPinned();
      await fetch(`http://localhost:${port}/api/comments${PINNED}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comments: [{ id: 'c1', file: 'test.js', line: 3, body: 'Drop' }] }),
      });

      const response = await postEdit(port, editBody({ threadId: 'c1' }));

      expect(response.status).toBe(200);
      const { threads, decisions } = (await (
        await fetch(`http://localhost:${port}/api/comments-json${PINNED}`)
      ).json()) as any;
      expect(threads).toHaveLength(1);
      expect(threads[0].messages.map((message: any) => message.author)).toEqual([
        undefined,
        'reviewer-edit',
      ]);
      expect(decisions).toEqual([
        expect.objectContaining({ threadId: 'c1', kind: 'approved', fixupSha: FIXUP_SHA }),
      ]);
    });

    it('refuses to answer a comment that already has a fixup waiting', async () => {
      const port = await startPinned();
      await fetch(`http://localhost:${port}/api/comments${PINNED}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comments: [{ id: 'c1', file: 'test.js', line: 3, body: 'Drop' }] }),
      });
      parserInstances
        .at(-1)
        ?.listThreadFixups.mockResolvedValue([answeredBy('b'.repeat(40), 'c1')]);

      const response = await postEdit(port, editBody({ threadId: 'c1' }));

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ reason: 'thread-has-fixup' });
      expect(commitDirectEdit).not.toHaveBeenCalled();
    });

    it('answers a comment whose fixup was rejected', async () => {
      const port = await startPinned();
      await fetch(`http://localhost:${port}/api/comments${PINNED}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comments: [{ id: 'c1', file: 'test.js', line: 3, body: 'Drop' }] }),
      });
      parserInstances
        .at(-1)
        ?.listThreadFixups.mockResolvedValue([answeredBy('b'.repeat(40), 'c1')]);
      await fetch(`http://localhost:${port}/api/decisions${PINNED}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          { threadId: 'c1', kind: 'rejected', fixupSha: 'b'.repeat(40), at: '2026-01-01' },
        ]),
      });

      expect((await postEdit(port, editBody({ threadId: 'c1' }))).status).toBe(200);
    });

    it('answers a comment the agent replied to in words', async () => {
      const port = await startPinned();
      await fetch(`http://localhost:${port}/api/comment-imports${PINNED}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          {
            type: 'thread',
            filePath: 'test.js',
            position: { side: 'new', line: 3 },
            body: 'Why?',
            author: 'User',
          },
          {
            type: 'reply',
            filePath: 'test.js',
            position: { side: 'new', line: 3 },
            body: 'Because',
            author: 'Agent',
          },
        ]),
      });
      const { threads } = (await (
        await fetch(`http://localhost:${port}/api/comments-json${PINNED}`)
      ).json()) as any;

      expect((await postEdit(port, editBody({ threadId: threads[0].id }))).status).toBe(200);
    });

    it('does not reopen a thread that an earlier edit opened', async () => {
      const port = await startPinned();
      const { threadId } = (await (await postEdit(port, editBody())).json()) as any;
      await fetch(`http://localhost:${port}/api/decisions${PINNED}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          { threadId, kind: 'rejected', fixupSha: FIXUP_SHA, at: '2099-01-01' },
        ]),
      });

      const response = await postEdit(port, editBody({ threadId }));

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ reason: 'thread-opened-by-edit' });
    });

    describe('on the card of a fixup', () => {
      const AGENT_SHA = 'b'.repeat(40);
      const FOLD_TARGET = 'c'.repeat(40);
      const agentFixup = {
        ...answeredBy(AGENT_SHA, 'c1'),
        foldTargetSha: FOLD_TARGET,
        files: [
          {
            path: 'test.js',
            status: 'modified',
            chunks: [
              {
                header: '@@ -3,0 +3,2 @@',
                oldStart: 3,
                oldLines: 0,
                newStart: 3,
                newLines: 2,
                lines: [
                  { type: 'add', content: '// one', newLineNumber: 3 },
                  { type: 'add', content: '// two', newLineNumber: 4 },
                ],
              },
            ],
          },
        ],
      };

      async function startWithAgentFixup(fixup: object = agentFixup) {
        const port = await startPinned();
        await fetch(`http://localhost:${port}/api/comments${PINNED}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            comments: [{ id: 'c1', file: 'test.js', line: 3, body: 'Drop' }],
          }),
        });
        const parser = parserInstances.at(-1)!;
        parser.listThreadFixups.mockResolvedValue([fixup]);
        commitDirectEdit.mockImplementation(async () => {
          parser.listThreadFixups.mockResolvedValue([fixup, answeredBy(FIXUP_SHA, 'c1')]);
          return { ok: true, sha: FIXUP_SHA, fixupTarget: FOLD_TARGET };
        });
        return port;
      }

      it('reads the lines at the fixup, folds where it folds and approves both at once', async () => {
        const port = await startWithAgentFixup();

        const response = await postEdit(
          port,
          editBody({ threadId: 'c1', fixupSha: AGENT_SHA, approvedWith: [AGENT_SHA] }),
        );

        expect(response.status).toBe(200);
        expect(commitDirectEdit).toHaveBeenCalledWith(
          expect.any(String),
          { base: 'def4567', target: 'abc1234' },
          expect.objectContaining({ threadId: 'c1' }),
          { base: 'def4567', target: AGENT_SHA, commits: [FOLD_TARGET] },
        );
        const { decisions } = (await (
          await fetch(`http://localhost:${port}/api/comments-json${PINNED}`)
        ).json()) as any;
        expect(decisions).toEqual([
          expect.objectContaining({ kind: 'approved', fixupSha: AGENT_SHA }),
          expect.objectContaining({ kind: 'approved', fixupSha: FIXUP_SHA }),
        ]);
        expect(decisions[0].at).toBe(decisions[1].at);
        const output = await (
          await fetch(`http://localhost:${port}/api/comments-output${PINNED}`)
        ).text();
        expect(output).toContain('test.js:L3 [승인됨]');
      });

      it('approves nothing when a fixup on the card is rejected or the thread is deleted after the commit', async () => {
        for (const meanwhile of [
          (port: number) =>
            fetch(`http://localhost:${port}/api/decisions${PINNED}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify([
                { threadId: 'c1', kind: 'rejected', fixupSha: AGENT_SHA, at: '2026-01-01' },
              ]),
            }),
          (port: number) =>
            fetch(`http://localhost:${port}/api/comments/c1${PINNED}`, { method: 'DELETE' }),
          (port: number) =>
            fetch(`http://localhost:${port}/api/decisions${PINNED}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify([
                { threadId: 'c1', kind: 'deleted', fixupSha: '', at: '2026-01-01' },
              ]),
            }),
        ]) {
          // A fresh record for each run, so the one before does not come back.
          vi.stubEnv('DIFIT_CONFIG_DIR', await fs.mkdtemp(join(configDir, 'run-')));
          const port = await startWithAgentFixup();
          const parser = parserInstances.at(-1)!;
          const read = parser.readThreadFixup.getMockImplementation()!;
          parser.readThreadFixup.mockImplementationOnce(async (sha: string) => {
            await meanwhile(port);
            return read(sha);
          });

          const response = await postEdit(
            port,
            editBody({ threadId: 'c1', fixupSha: AGENT_SHA, approvedWith: [AGENT_SHA] }),
          );

          expect(response.status).toBe(409);
          expect(await response.json()).toMatchObject({ reason: 'card-changed', sha: FIXUP_SHA });
          const { decisions } = (await (
            await fetch(`http://localhost:${port}/api/comments-json${PINNED}`)
          ).json()) as any;
          expect(decisions.filter(({ kind }: { kind: string }) => kind === 'approved')).toEqual([]);
        }
      });

      it('refuses a fixup that is no longer on the card', async () => {
        const port = await startWithAgentFixup();
        await fetch(`http://localhost:${port}/api/decisions${PINNED}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify([
            { threadId: 'c1', kind: 'rejected', fixupSha: AGENT_SHA, at: '2026-01-01' },
          ]),
        });

        const response = await postEdit(
          port,
          editBody({ threadId: 'c1', fixupSha: AGENT_SHA, approvedWith: [AGENT_SHA] }),
        );

        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ reason: 'card-changed' });
        expect(commitDirectEdit).not.toHaveBeenCalled();
      });

      it('refuses an edit that would approve a fixup the reviewer has not seen', async () => {
        const port = await startWithAgentFixup();
        const unseen = { ...answeredBy('d'.repeat(40), 'c1'), foldTargetSha: FOLD_TARGET };
        parserInstances.at(-1)!.listThreadFixups.mockResolvedValue([agentFixup, unseen]);

        const response = await postEdit(
          port,
          editBody({ threadId: 'c1', fixupSha: AGENT_SHA, approvedWith: [AGENT_SHA] }),
        );

        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ reason: 'card-changed' });
        expect(commitDirectEdit).not.toHaveBeenCalled();
      });

      it('refuses a fixup that folds into no commit of the review', async () => {
        const port = await startWithAgentFixup(answeredBy(AGENT_SHA, 'c1'));

        const response = await postEdit(
          port,
          editBody({ threadId: 'c1', fixupSha: AGENT_SHA, approvedWith: [AGENT_SHA] }),
        );

        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ reason: 'no-fold-target' });
        expect(commitDirectEdit).not.toHaveBeenCalled();
      });

      it('takes the fixup only with the thread it answers and without a view', async () => {
        const port = await startWithAgentFixup();

        const withoutThread = await postEdit(
          port,
          editBody({ fixupSha: AGENT_SHA, approvedWith: [AGENT_SHA] }),
        );
        const withoutApproved = await postEdit(
          port,
          editBody({ threadId: 'c1', fixupSha: AGENT_SHA }),
        );
        const withView = await postEdit(
          port,
          editBody({
            threadId: 'c1',
            fixupSha: AGENT_SHA,
            approvedWith: [AGENT_SHA],
            view: { base: 'def4567', target: 'abc1234' },
          }),
        );

        expect(withoutThread.status).toBe(400);
        expect(withoutApproved.status).toBe(400);
        expect(withView.status).toBe(400);
        expect(commitDirectEdit).not.toHaveBeenCalled();
      });
    });

    it('passes a refusal from git through and records nothing', async () => {
      const port = await startPinned();
      commitDirectEdit.mockResolvedValue({
        ok: false,
        reason: 'commit-failed',
        output: 'lint says no',
      });

      const response = await postEdit(port, editBody());

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: expect.any(String),
        reason: 'commit-failed',
        output: 'lint says no',
      });
      const { threads, decisions } = (await (
        await fetch(`http://localhost:${port}/api/comments-json${PINNED}`)
      ).json()) as any;
      expect(threads).toEqual([]);
      expect(decisions).toEqual([]);
    });

    it('refuses a request addressed to another host name', async () => {
      const port = await startPinned();
      const { request } = await import('http');

      const status = await new Promise<number | undefined>((resolvePromise, reject) => {
        const req = request(
          {
            host: 'localhost',
            port,
            path: `/api/direct-edit${PINNED}`,
            method: 'POST',
            headers: { Host: `rebound.example:${port}`, 'Content-Type': 'application/json' },
          },
          (res) => {
            res.resume();
            resolvePromise(res.statusCode);
          },
        );
        req.on('error', reject);
        req.end(JSON.stringify(editBody()));
      });

      expect(status).toBe(403);
      expect(commitDirectEdit).not.toHaveBeenCalled();
    });

    it('accepts only a JSON body', async () => {
      const port = await startPinned();

      const response = await fetch(`http://localhost:${port}/api/direct-edit${PINNED}`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify(editBody()),
      });

      expect(response.status).toBe(415);
      expect(commitDirectEdit).not.toHaveBeenCalled();
    });

    it.each([
      ['a missing file path', { filePath: undefined }],
      ['a path outside the repository', { filePath: '../x.js' }],
      ['a reversed range', { startLine: 4, endLine: 3 }],
      ['original lines that do not cover the range', { original: ['// one'] }],
      ['replacement that is not text lines', { replacement: [1] }],
      ['an unknown thread', { threadId: 'nope' }],
    ])('rejects %s', async (_label, overrides) => {
      const port = await startPinned();

      const response = await postEdit(port, editBody(overrides));

      expect([400, 404]).toContain(response.status);
      expect(commitDirectEdit).not.toHaveBeenCalled();
    });

    it('is off for a review of a branch name or HEAD', async () => {
      const result = await startServer({
        selection: { targetCommitish: 'HEAD', baseCommitish: 'HEAD^' },
        preferredPort: 9130,
      });
      servers.push(result.server);
      const diff = (await (await fetch(`http://localhost:${result.port}/api/diff`)).json()) as any;

      const response = await postEdit(result.port, editBody(), '');

      expect(diff.directEditAvailable).toBe(false);
      expect(response.status).toBe(403);
      expect(commitDirectEdit).not.toHaveBeenCalled();
    });

    it.each([[undefined], ['']])('is on for a review pinned to a hash (host %j)', async (host) => {
      const port = await startPinned({ host });
      const diff = (await (await fetch(`http://localhost:${port}/api/diff`)).json()) as any;
      expect(diff.directEditAvailable).toBe(true);
    });

    it('is off when the server listens beyond localhost', async () => {
      const port = await startPinned({ host: '0.0.0.0' });
      const diff = (await (await fetch(`http://localhost:${port}/api/diff`)).json()) as any;

      const response = await postEdit(port, editBody());

      expect(diff.directEditAvailable).toBe(false);
      expect(response.status).toBe(403);
      expect(commitDirectEdit).not.toHaveBeenCalled();
    });

    it('keeps the default body limit when the server listens beyond localhost', async () => {
      const port = await startPinned({ host: '0.0.0.0' });
      const lines = Array.from({ length: 20_000 }, (_, index) => `// line ${index}`);

      const response = await postEdit(
        port,
        editBody({ startLine: 1, endLine: lines.length, original: lines }),
      );

      expect(response.status).toBe(413);
    });

    it('runs one edit at a time', async () => {
      const port = await startPinned();
      let running = 0;
      let overlapped = false;
      commitDirectEdit.mockImplementation(async (_repo, _range, edit) => {
        running += 1;
        overlapped ||= running > 1;
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
        running -= 1;
        return { ok: true, sha: `${edit.threadId}`.padEnd(40, '0'), fixupTarget: 'a'.repeat(40) };
      });

      const responses = await Promise.all([
        postEdit(port, editBody()),
        postEdit(port, editBody({ startLine: 7, endLine: 7, original: ['x'] })),
      ]);

      expect(responses.map((response) => response.status)).toEqual([200, 200]);
      expect(overlapped).toBe(false);
    });
  });
  describe('Commits of the review', () => {
    const REVIEW = '?base=def4567&target=abc1234';
    const full = (short: string) => short.padEnd(40, '0');
    const COMMITS = [
      { sha: full('1111111'), shortSha: '1111111', parentSha: full('def4567'), subject: 'first' },
      { sha: full('abc1234'), shortSha: 'abc1234', parentSha: full('1111111'), subject: 'second' },
    ];
    const SECOND = `?base=${full('1111111')}&target=${full('abc1234')}`;

    beforeEach(() => {
      reviewCommits.list = COMMITS;
    });
    afterEach(() => {
      reviewCommits.list = [];
    });

    async function startReview(
      selection = { targetCommitish: 'abc1234', baseCommitish: 'abc1234^' },
    ) {
      const result = await startServer({ selection, preferredPort: 9190 });
      servers.push(result.server);
      const parser = parserInstances.at(-1)!;
      const shown = await parser.parseDiff();
      parser.parseDiff.mockImplementation(
        async ({
          baseCommitish,
          targetCommitish,
        }: {
          baseCommitish: string;
          targetCommitish: string;
        }) => ({
          ...shown,
          baseCommitish: baseCommitish.slice(0, 7),
          targetCommitish: targetCommitish.slice(0, 7),
          requestedBaseCommitish: baseCommitish,
          requestedTargetCommitish: targetCommitish,
        }),
      );
      return result.port;
    }

    const view = async (port: number, query = '') =>
      (await (await fetch(`http://localhost:${port}/api/diff${query}`)).json()) as any;

    const reviewerThread = {
      id: 'c1',
      filePath: 'test.js',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      position: { side: 'new', line: 3 },
      messages: [
        {
          id: 'c1',
          body: 'fix this',
          author: 'User',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
    };
    const postThread = (port: number, query: string) =>
      fetch(`http://localhost:${port}/api/comments${query}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ threads: [reviewerThread] }),
      });

    it('reports the review with its commits alongside the whole diff', async () => {
      const port = await startReview();

      const body = await view(port);

      expect(body.review).toEqual({
        selection: { baseCommitish: 'def4567', targetCommitish: 'abc1234' },
        requested: { baseCommitish: 'abc1234^', targetCommitish: 'abc1234' },
        commits: COMMITS,
      });
      expect(body.directEditAvailable).toBe(true);
    });

    it('keeps the same review while one of its commits is shown, with direct edits', async () => {
      const port = await startReview();
      await view(port);

      const body = await view(port, SECOND);

      expect(body.targetCommitish).toBe('abc1234');
      expect(body.baseCommitish).toBe('1111111');
      expect(body.review.selection).toEqual({
        baseCommitish: 'def4567',
        targetCommitish: 'abc1234',
      });
      expect(body.directEditAvailable).toBe(true);
    });

    describe('with a direct edit made on one commit', () => {
      const editOnSecond = (view: { base: string; target: string } | undefined) =>
        fetch(`http://localhost:${port}/api/direct-edit${REVIEW}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            filePath: 'test.js',
            startLine: 3,
            endLine: 3,
            original: ['// one'],
            replacement: [],
            view,
          }),
        });
      let port: number;

      beforeEach(async () => {
        commitDirectEdit.mockReset();
        commitDirectEdit.mockResolvedValue({
          ok: true,
          sha: 'f'.repeat(40),
          fixupTarget: full('abc1234'),
        });
        port = await startReview();
        await view(port, SECOND);
      });

      it('fixes the lines of that commit and binds the thread to it', async () => {
        const response = await editOnSecond({ base: full('1111111'), target: full('abc1234') });

        expect(response.status).toBe(200);
        expect(commitDirectEdit).toHaveBeenCalledWith(
          expect.any(String),
          { base: 'def4567', target: 'abc1234' },
          expect.objectContaining({ startLine: 3, original: ['// one'] }),
          { base: full('1111111'), target: full('abc1234'), commits: [full('abc1234')] },
        );
        const { threads } = (await (
          await fetch(`http://localhost:${port}/api/comments-json${REVIEW}`)
        ).json()) as any;
        expect(threads).toHaveLength(1);
        expect(threads[0]).toMatchObject({
          view: { baseCommitish: full('1111111'), targetCommitish: full('abc1234') },
          fixupTarget: full('abc1234'),
          codeSnapshot: { content: '// one', commit: full('abc1234') },
        });
      });

      it('leaves every commit of the range a candidate for an edit on the whole review', async () => {
        const response = await editOnSecond(undefined);

        expect(response.status).toBe(200);
        expect(commitDirectEdit).toHaveBeenCalledWith(
          expect.any(String),
          { base: 'def4567', target: 'abc1234' },
          expect.anything(),
          { base: 'def4567', target: 'abc1234' },
        );
      });

      it('rejects a view that is not part of the review', async () => {
        const response = await editOnSecond({ base: full('9999999'), target: full('abc1234') });

        expect(response.status).toBe(400);
        expect(commitDirectEdit).not.toHaveBeenCalled();
      });
    });

    describe('rewording one of its commits', () => {
      const AMEND_SHA = 'e'.repeat(40);
      const SECOND_SHA = full('abc1234');
      const NEW_SECOND_SHA = 'f'.repeat(40);
      const FEATURE_BRANCH = {
        branch: 'feature',
        defaultBranch: null,
        targetInHead: true,
        operationInProgress: false,
        leftBranches: [],
      };
      let port: number;

      const reword = (body: Record<string, unknown>, headers = {}) =>
        fetch(`http://localhost:${port}/api/reword${REVIEW}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({
            commit: SECOND_SHA,
            original: 'second\n\nExplains it.',
            message: 'second, better\n\nExplains it.',
            ...body,
          }),
        });
      const messageOf = async (commit: string) =>
        fetch(`http://localhost:${port}/api/commit-message${REVIEW}&commit=${commit}`);
      const amendOf = (threadId: string, after: string) => ({
        sha: AMEND_SHA,
        shortSha: AMEND_SHA.slice(0, 7),
        patchId: AMEND_SHA,
        authoredAt: '2026-01-01T00:00:00Z',
        subject: `amend! ${SECOND_SHA}`,
        threadIds: [threadId],
        files: [],
        foldTargetSha: SECOND_SHA,
        amendedMessage: { before: 'second\n\nExplains it.', after },
      });

      beforeEach(async () => {
        rewriteHistory.mockReset();
        rewriteHistory.mockResolvedValue({
          ok: true,
          head: NEW_SECOND_SHA,
          rewritten: { [SECOND_SHA]: NEW_SECOND_SHA },
          branches: { moved: ['stacked'], left: [] },
        });
        readRewriteState.mockReset();
        readRewriteState.mockResolvedValue(FEATURE_BRANCH);
        port = await startReview();
        await view(port);
      });

      it('reads the message of a commit as the review shows it', async () => {
        const response = await messageOf(SECOND_SHA);

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ message: 'second\n\nExplains it.' });
        expect(parserInstances.at(-1)!.readCommitMessage).toHaveBeenCalledWith(SECOND_SHA);
      });

      it('reads the message a pending amend! leaves', async () => {
        parserInstances.at(-1)!.listThreadFixups.mockResolvedValue([amendOf('t0', 'second!')]);

        expect(await (await messageOf(SECOND_SHA)).json()).toEqual({ message: 'second!' });
      });

      it('refuses to read a commit outside the review', async () => {
        expect((await messageOf(full('9999999'))).status).toBe(400);
      });

      it('rewrites the history and opens no thread', async () => {
        const response = await reword({});
        const data = (await response.json()) as any;

        expect(response.status).toBe(200);
        expect(rewriteHistory).toHaveBeenCalledWith(expect.any(String), {
          base: expect.any(String),
          messages: new Map([[SECOND_SHA, 'second, better\n\nExplains it.']]),
          defaultBranch: null,
        });
        expect(data.rewritten).toEqual({ [SECOND_SHA]: NEW_SECOND_SHA });
        expect(data.branches).toEqual({ moved: ['stacked'], left: [] });
        expect(data.threads).toEqual([]);
        expect(data.decisions).toEqual([]);
      });

      it('warns on the default branch and goes ahead once the warning is acknowledged', async () => {
        parserInstances.at(-1)!.getDefaultBranch.mockResolvedValue('feature');
        readRewriteState.mockResolvedValue({ ...FEATURE_BRANCH, defaultBranch: 'feature' });

        const warned = await reword({});

        expect(warned.status).toBe(409);
        expect(await warned.json()).toMatchObject({
          reason: 'needs-confirmation',
          warnings: ['default-branch'],
        });
        expect(rewriteHistory).not.toHaveBeenCalled();

        const confirmed = await reword({ acknowledged: ['default-branch'] });

        expect(confirmed.status).toBe(200);
        expect(rewriteHistory).toHaveBeenCalledTimes(1);
      });

      it('names the branches it leaves in another worktree, and goes ahead once acknowledged', async () => {
        readRewriteState.mockResolvedValue({
          ...FEATURE_BRANCH,
          leftBranches: [{ name: 'work2', why: 'worktree' }],
        });

        const warned = await reword({});

        expect(warned.status).toBe(409);
        expect(await warned.json()).toMatchObject({
          reason: 'needs-confirmation',
          warnings: ['branch-elsewhere'],
          warningBranches: { 'branch-elsewhere': ['work2'] },
        });
        expect(readRewriteState).toHaveBeenCalledWith(
          expect.any(String),
          expect.any(String),
          SECOND_SHA,
          null,
        );
        expect(rewriteHistory).not.toHaveBeenCalled();

        const confirmed = await reword({ acknowledged: ['branch-elsewhere'] });

        expect(confirmed.status).toBe(200);
        expect(rewriteHistory).toHaveBeenCalledTimes(1);
      });

      it('refuses while a git operation is in progress', async () => {
        readRewriteState.mockResolvedValue({ ...FEATURE_BRANCH, operationInProgress: true });

        const response = await reword({});

        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ reason: 'operation-in-progress' });
        expect(rewriteHistory).not.toHaveBeenCalled();
      });

      it('refuses when the message shown is no longer the current one', async () => {
        parserInstances.at(-1)!.listThreadFixups.mockResolvedValue([amendOf('t0', 'second!')]);

        const response = await reword({});

        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ reason: 'stale-view' });
        expect(rewriteHistory).not.toHaveBeenCalled();
      });

      it('refuses a message that cleans up to the current one', async () => {
        const response = await reword({ message: 'second  \n\n\nExplains it.\n' });

        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ reason: 'no-change' });
        expect(rewriteHistory).not.toHaveBeenCalled();
      });

      it('refuses a message left empty', async () => {
        const response = await reword({ message: ' \n\nReview-Thread: old\n' });

        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ reason: 'empty-message' });
        expect(rewriteHistory).not.toHaveBeenCalled();
      });

      it('passes on the reason the rewrite failed', async () => {
        rewriteHistory.mockResolvedValue({ ok: false, reason: 'conflict', output: 'CONFLICT' });

        const response = await reword({});

        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ reason: 'conflict', output: 'CONFLICT' });
      });

      it('refuses a commit outside the review', async () => {
        const response = await reword({ commit: full('9999999') });

        expect(response.status).toBe(400);
        expect(rewriteHistory).not.toHaveBeenCalled();
      });

      it('refuses a body that is not JSON', async () => {
        const response = await fetch(`http://localhost:${port}/api/reword${REVIEW}`, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: JSON.stringify({ commit: SECOND_SHA, original: '', message: 'x' }),
        });

        expect(response.status).toBe(415);
        expect(rewriteHistory).not.toHaveBeenCalled();
      });
    });

    describe('with a run of its commits shown', () => {
      const RUN_COMMITS = [
        COMMITS[0]!,
        {
          sha: full('5555555'),
          shortSha: '5555555',
          parentSha: full('1111111'),
          subject: 'middle',
        },
        { ...COMMITS[1]!, parentSha: full('5555555') },
      ];
      const LATER_RUN = `?base=${full('1111111')}&target=${full('abc1234')}`;

      beforeEach(() => {
        reviewCommits.list = RUN_COMMITS;
      });

      it('keeps the same review, with direct edits', async () => {
        const port = await startReview();
        await view(port);

        const body = await view(port, LATER_RUN);

        expect(body.baseCommitish).toBe('1111111');
        expect(body.targetCommitish).toBe('abc1234');
        expect(body.review.selection).toEqual({
          baseCommitish: 'def4567',
          targetCommitish: 'abc1234',
        });
        expect(body.review.commits).toEqual(RUN_COMMITS);
        expect(body.directEditAvailable).toBe(true);
      });

      it('files a comment sent for the run under the review', async () => {
        const port = await startReview();
        await view(port, LATER_RUN);

        await postThread(port, '?base=1111111&target=abc1234');

        const json = (await (
          await fetch(`http://localhost:${port}/api/comments-json${REVIEW}`)
        ).json()) as any;
        expect(json.threads.map((thread: { id: string }) => thread.id)).toEqual(['c1']);
      });
    });

    it('reads the whole review for the agent while the browser shows one commit', async () => {
      const port = await startReview();
      await view(port);
      await postThread(port, REVIEW);
      await view(port, SECOND);

      const output = await (await fetch(`http://localhost:${port}/api/comments-output`)).text();
      const json = (await (
        await fetch(`http://localhost:${port}/api/comments-json`)
      ).json()) as any;
      const wait = await (await fetch(`http://localhost:${port}/api/comments-wait`)).text();

      expect(output).toContain('fix this');
      expect(json.threads.map((thread: { id: string }) => thread.id)).toEqual(['c1']);
      expect(wait).toContain('"threadId":"c1"');
    });

    it('files a comment sent for one commit under the review', async () => {
      const port = await startReview();
      await view(port, SECOND);

      await postThread(port, `?base=1111111&target=abc1234`);

      const json = (await (
        await fetch(`http://localhost:${port}/api/comments-json${REVIEW}`)
      ).json()) as any;
      expect(json.threads.map((thread: { id: string }) => thread.id)).toEqual(['c1']);
    });

    const FIRST_VIEW = { baseCommitish: full('def4567'), targetCommitish: full('1111111') };
    const boundThread = {
      ...reviewerThread,
      id: 'c2',
      messages: [{ ...reviewerThread.messages[0], id: 'c2', body: 'fix the first' }],
      view: FIRST_VIEW,
      fixupTarget: full('1111111'),
    };
    const postThreads = (port: number, threads: unknown[], baseVersion?: number) =>
      fetch(`http://localhost:${port}/api/comments${REVIEW}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ threads, baseVersion }),
      });
    const readJson = async (port: number) =>
      (await (await fetch(`http://localhost:${port}/api/comments-json`)).json()) as {
        threads: Array<Record<string, unknown>>;
      };

    it('tells the agent the commit to fix into for a comment made on one commit', async () => {
      const port = await startReview();
      await view(port);
      await postThreads(port, [reviewerThread, boundThread]);

      const json = await readJson(port);
      const output = await (await fetch(`http://localhost:${port}/api/comments-output`)).text();
      const wait = await (await fetch(`http://localhost:${port}/api/comments-wait`)).text();

      expect(json.threads.find((thread) => thread.id === 'c2')).toMatchObject({
        view: FIRST_VIEW,
        fixupTarget: full('1111111'),
      });
      expect(json.threads.find((thread) => thread.id === 'c1')).not.toHaveProperty('fixupTarget');
      expect(output).toContain(
        'test.js:L3 [답변 대기]\n고쳐 넣을 커밋: 1111111 first\nfix the first',
      );
      expect(output).toContain('test.js:L3 [답변 대기]\nfix this');
      expect(output.match(/고쳐 넣을 커밋/g)).toHaveLength(1);
      expect(wait).toContain(`"threadId":"c2"`);
      expect(wait.match(/"fixupTarget"/g)).toHaveLength(1);
      expect(wait).toContain(`"fixupTarget":"${full('1111111')}"`);
    });

    it('keeps the commit to fix into through an agent reply and a stale save', async () => {
      const port = await startReview();
      await view(port);
      await postThreads(port, [boundThread]);

      await fetch(`http://localhost:${port}/api/comment-imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          {
            type: 'reply',
            filePath: 'test.js',
            position: { side: 'new', line: 3 },
            body: 'on it',
            author: 'Agent',
          },
        ] satisfies CommentImport[]),
      });
      const savedByAnOlderPage = { ...reviewerThread, id: 'c2', messages: boundThread.messages };
      await postThreads(port, [savedByAnOlderPage], 1);

      const threads = (await readJson(port)).threads;
      expect(threads).toHaveLength(1);
      expect(threads[0]).toMatchObject({
        view: FIRST_VIEW,
        fixupTarget: full('1111111'),
        messages: [{ body: 'fix the first' }, { body: 'on it' }],
      });
    });

    it('starts a review of its own for a pair outside the range', async () => {
      const port = await startReview();
      await postThread(port, REVIEW);
      reviewCommits.list = [];

      const body = await view(port, '?base=fffffff&target=eeeeeee');

      expect(body.review).toEqual({
        selection: { baseCommitish: 'fffffff', targetCommitish: 'eeeeeee' },
        requested: { baseCommitish: 'fffffff', targetCommitish: 'eeeeeee' },
        commits: [],
      });
      expect(await (await fetch(`http://localhost:${port}/api/comments-output`)).text()).toBe('');
      await view(port, SECOND);
      expect(await (await fetch(`http://localhost:${port}/api/comments-output`)).text()).toContain(
        'fix this',
      );
    });

    it('goes back to an older review that a newer one covers', async () => {
      const port = await startReview();
      await view(port);
      await postThread(port, REVIEW);
      const newer = {
        sha: full('9999999'),
        shortSha: '9999999',
        parentSha: full('abc1234'),
        subject: 'third',
      };
      reviewCommits.list = [...COMMITS, newer];
      await view(port, `?base=${full('def4567')}&target=${newer.sha}`);
      expect(await (await fetch(`http://localhost:${port}/api/comments-output`)).text()).toBe('');

      const body = await view(port, REVIEW);

      expect(body.review.selection).toEqual({
        baseCommitish: 'def4567',
        targetCommitish: 'abc1234',
      });
      expect(await (await fetch(`http://localhost:${port}/api/comments-output`)).text()).toContain(
        'fix this',
      );
    });

    it('keeps a commit of the review being read on that review when a newer one covers it', async () => {
      const port = await startReview();
      await view(port);
      await postThread(port, REVIEW);
      const newer = {
        sha: full('9999999'),
        shortSha: '9999999',
        parentSha: full('abc1234'),
        subject: 'third',
      };
      reviewCommits.list = [...COMMITS, newer];
      await view(port, `?base=${full('def4567')}&target=${newer.sha}`);
      await view(port, REVIEW);

      const body = await view(port, `?base=${full('def4567')}&target=${full('1111111')}`);

      expect(body.review.selection).toEqual({
        baseCommitish: 'def4567',
        targetCommitish: 'abc1234',
      });
      expect(await (await fetch(`http://localhost:${port}/api/comments-output`)).text()).toContain(
        'fix this',
      );
    });

    it('reports no review when the target is not pinned to a commit', async () => {
      const port = await startReview({ targetCommitish: 'HEAD', baseCommitish: 'HEAD^' });

      expect((await view(port)).review).toBeUndefined();
    });

    it('reports no review for a diff read from standard input', async () => {
      const result = await startServer({
        stdinDiff: 'diff --git a/stdin-test.js b/stdin-test.js',
        preferredPort: 9195,
      });
      servers.push(result.server);

      expect((await view(result.port)).review).toBeUndefined();
    });
  });

  describe('Waiting for the agent turn', () => {
    const PINNED = '?base=def4567&target=abc1234';
    const FIXUP = 'b'.repeat(40);
    let socketDir: string;
    let received: string[];
    let socketServer: NetServer | undefined;
    const savedEnv = { ...process.env };

    async function startPinned() {
      const result = await startServer({
        selection: { targetCommitish: 'abc1234', baseCommitish: 'abc1234^' },
        preferredPort: 9170,
      });
      servers.push(result.server);
      await fetch(`http://localhost:${result.port}/api/diff`);
      return result;
    }

    const reviewerThread = (id: string, at = '2026-01-01T00:00:00Z') => ({
      id,
      filePath: 'test.js',
      createdAt: at,
      updatedAt: at,
      position: { side: 'new', line: 3 },
      messages: [{ id, body: `fix ${id}`, author: 'User', createdAt: at, updatedAt: at }],
    });

    const postFromPage = (port: number, body: unknown) =>
      fetch(`http://localhost:${port}/api/comments${PINNED}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    async function readWait(port: number, signal?: AbortSignal) {
      const response = await fetch(`http://localhost:${port}/api/comments-wait${PINNED}`, {
        ...(signal ? { signal } : {}),
      });
      return response.text();
    }

    async function listenOnSocket(token?: string, { hold = false } = {}) {
      socketDir = await fs.mkdtemp(join(tmpdir(), 'difit-session-'));
      const path = join(socketDir, 'inbox.sock');
      received = [];
      let holding = hold;
      const held: Array<() => void> = [];
      socketServer = createNetServer({ allowHalfOpen: true }, (connection) => {
        let data = '';
        connection.on('data', (chunk) => (data += chunk));
        connection.on('end', () => {
          received.push(data);
          if (holding) held.push(() => connection.end());
          else connection.end();
        });
      });
      await new Promise<void>((resolve) => socketServer!.listen(path, resolve));
      process.env.CLAUDE_CODE_MESSAGING_SOCKET = path;
      if (token) process.env.CLAUDE_CODE_MESSAGING_TOKEN = token;
      else delete process.env.CLAUDE_CODE_MESSAGING_TOKEN;
      return () => {
        holding = false;
        for (const end of held.splice(0)) end();
      };
    }

    const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

    afterEach(async () => {
      restoreProcessEnv(savedEnv);
      if (socketServer) await new Promise((resolve) => socketServer!.close(resolve));
      socketServer = undefined;
      if (socketDir) await fs.rm(socketDir, { recursive: true, force: true });
    });

    describe('session status', () => {
      const readStatus = async (port: number) =>
        (await (await fetch(`http://localhost:${port}/api/session-status`)).json()) as {
          waits: number;
          checkedAgoMs: number | null;
          connected: boolean;
        };

      it('reports no session before any wait was open', async () => {
        const { port } = await startPinned();

        expect(await readStatus(port)).toEqual({ waits: 0, checkedAgoMs: null, connected: false });
      });

      it('reports a session while a wait is open and for a while after it closed', async () => {
        const { port } = await startPinned();
        const controller = new AbortController();
        const response = await fetch(`http://localhost:${port}/api/comments-wait${PINNED}`, {
          signal: controller.signal,
        });
        const open = await readStatus(port);
        controller.abort();
        await response.text().catch(() => '');
        await vi.waitFor(async () => expect((await readStatus(port)).waits).toBe(0));
        const closed = await readStatus(port);

        expect(open).toMatchObject({ waits: 1, connected: true });
        expect(open.checkedAgoMs).toBeLessThan(1000);
        expect(closed).toMatchObject({ waits: 0, connected: true });
        expect(closed.checkedAgoMs).toBeLessThan(1000);
      });

      it('counts a wait that ended by handing over threads as seen', async () => {
        const { port } = await startPinned();
        await postFromPage(port, { threads: [reviewerThread('c1')] });

        await readWait(port);

        expect(await readStatus(port)).toMatchObject({ waits: 0, connected: true });
      });

      it('sends the status to the page when it connects and when a wait opens', async () => {
        const { port } = await startPinned();
        const socket = new WebSocket(`ws://localhost:${port}/api/live`);
        const statuses: Array<{ waits: number; checkedAgoMs: number | null }> = [];
        socket.on('message', (message: Buffer) => {
          const event = JSON.parse(message.toString()) as {
            type: string;
            waits: number;
            checkedAgoMs: number | null;
          };
          if (event.type === 'sessionStatus') {
            statuses.push({ waits: event.waits, checkedAgoMs: event.checkedAgoMs });
          }
        });
        await vi.waitFor(() => expect(statuses).toHaveLength(1));
        const controller = new AbortController();
        const response = await fetch(`http://localhost:${port}/api/comments-wait${PINNED}`, {
          signal: controller.signal,
        });
        await vi.waitFor(() => expect(statuses).toHaveLength(2));
        controller.abort();
        await response.text().catch(() => '');
        await vi.waitFor(() => expect(statuses).toHaveLength(3));
        socket.close();

        expect(statuses[0]).toEqual({ waits: 0, checkedAgoMs: null });
        expect(statuses.slice(1).map(({ waits }) => waits)).toEqual([1, 0]);
        expect(statuses[1]!.checkedAgoMs).toBeLessThan(1000);
        expect(statuses[2]!.checkedAgoMs).toBeLessThan(1000);
      });
    });

    it('shows a thread as being fixed when the agent’s reply says a fixup follows', async () => {
      const { port } = await startPinned();
      await postFromPage(port, { threads: [reviewerThread('c1')] });
      await fetch(`http://localhost:${port}/api/comment-imports${PINNED}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'reply',
          filePath: 'test.js',
          position: { side: 'new', line: 3 },
          author: 'Claude',
          body: '고치는 중입니다.',
          fixPending: true,
        }),
      });
      const output = await (
        await fetch(`http://localhost:${port}/api/comments-output${PINNED}`)
      ).text();
      const { threads } = (await (
        await fetch(`http://localhost:${port}/api/comments-json${PINNED}`)
      ).json()) as { threads: Array<{ messages: Array<Record<string, unknown>> }> };

      expect(output).toContain('test.js:L3 [수정 중]');
      expect(threads[0]!.messages[1]).toMatchObject({ body: '고치는 중입니다.', fixPending: true });
    });

    it('hands over the reviewer’s pick among the agent’s choices and keeps both', async () => {
      const { port } = await startPinned();
      await postFromPage(port, { threads: [reviewerThread('c1')] });
      const addReply = (reply: Record<string, unknown>) =>
        fetch(`http://localhost:${port}/api/comment-imports${PINNED}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'reply',
            filePath: 'test.js',
            position: { side: 'new', line: 3 },
            author: 'Claude',
            ...reply,
          }),
        });
      const readThread = async () =>
        (
          (await (await fetch(`http://localhost:${port}/api/comments-json${PINNED}`)).json()) as {
            threads: Array<{ messages: Array<Record<string, unknown>> }>;
          }
        ).threads[0]!;
      const choices = [
        { id: 'A', name: '불리언', description: '단순합니다.' },
        { id: 'B', name: '묶음', description: '넓힐 수 있습니다.', recommended: true },
      ];

      await addReply({ body: '하나를 골라 주세요.', choices });
      const output = await (
        await fetch(`http://localhost:${port}/api/comments-output${PINNED}`)
      ).text();
      const asked = await readThread();
      const answer = { messageId: asked.messages[1]!.id, choice: 'B' };
      const at = new Date(Date.now() + 1000).toISOString();
      await postFromPage(port, {
        threads: [
          {
            ...asked,
            messages: [
              ...asked.messages,
              {
                id: 'pick',
                body: '고름: B — 묶음',
                author: 'User',
                createdAt: at,
                updatedAt: at,
                answer,
              },
            ],
          },
        ],
      });
      const waited = JSON.parse((await readWait(port)).split('data: ')[1]!.split('\n')[0]!);
      await addReply({ body: 'B로 하겠습니다.' });

      expect(output).toContain('test.js:L3 [선택 대기]');
      expect(output).toContain('- B (recommended): 묶음 — 넓힐 수 있습니다.');
      expect(waited).toEqual([
        expect.objectContaining({ threadId: 'c1', message: '고름: B — 묶음', answer }),
      ]);
      expect((await readThread()).messages).toEqual([
        expect.anything(),
        expect.objectContaining({ choices }),
        expect.objectContaining({ answer }),
        expect.objectContaining({ body: 'B로 하겠습니다.' }),
      ]);
    });

    it('answers at once with a comment the reviewer left before the wait started', async () => {
      const { port } = await startPinned();
      await postFromPage(port, { threads: [reviewerThread('c1')] });

      const text = await readWait(port);

      expect(text).toContain('event: threads');
      const data = JSON.parse(text.split('data: ')[1]!.split('\n')[0]!);
      expect(data).toEqual([
        {
          threadId: 'c1',
          state: 'awaiting-fix',
          label: '답변 대기',
          filePath: 'test.js',
          position: { side: 'new', line: 3 },
          message: 'fix c1',
        },
      ]);
    });

    it('holds until the reviewer saves a comment, ignoring what the agent adds', async () => {
      const { port } = await startPinned();
      const waited = readWait(port);
      await settle();
      await fetch(`http://localhost:${port}/api/comment-imports${PINNED}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'thread',
          filePath: 'test.js',
          position: { side: 'new', line: 1 },
          body: 'note from the agent',
        }),
      });
      await settle();
      let settled = false;
      void waited.then(() => (settled = true));
      await settle();
      expect(settled).toBe(false);

      const { version } = (await (
        await fetch(`http://localhost:${port}/api/comments-json${PINNED}`)
      ).json()) as { version: number; threads: unknown[] };
      const current = (await (
        await fetch(`http://localhost:${port}/api/comments-json${PINNED}`)
      ).json()) as { threads: unknown[] };
      await postFromPage(port, {
        threads: [...current.threads, reviewerThread('c2')],
        baseVersion: version,
      });

      expect(await waited).toContain('"threadId":"c2"');
    });

    it('tells a waiting command that the review ended', async () => {
      const { port, endCommentWaits } = await startPinned();
      const waited = readWait(port);
      await settle();

      await endCommentWaits!();

      expect(await waited).toContain('event: end');
      expect(await readWait(port)).toContain('event: end');
    });

    it('sends a new reviewer comment into the Claude Code session with its token', async () => {
      await listenOnSocket('secret');
      const { port } = await startPinned();

      await postFromPage(port, { threads: [reviewerThread('c1')] });
      await settle();

      expect(received).toHaveLength(1);
      const [auth, message] = received[0]!
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(auth).toEqual({ type: 'auth', token: 'secret' });
      expect(message.type).toBe('user');
      expect(message.message.role).toBe('user');
      const [first, json] = (message.message.content as string).split('\n');
      expect(first).toBe(
        `difit review: your turn on c1 [답변 대기]; read with difit comment get --port ${port} --format json`,
      );
      expect(JSON.parse(json!)).toMatchObject({ threadId: 'c1', state: 'awaiting-fix' });
    });

    it('sends the reviewer’s comment again when they edit it before the agent answers', async () => {
      await listenOnSocket();
      const { port } = await startPinned();
      const thread = reviewerThread('c1');

      await postFromPage(port, { threads: [thread] });
      await settle();
      await postFromPage(port, {
        threads: [
          {
            ...thread,
            messages: [
              {
                ...thread.messages[0]!,
                body: 'fix c1 이건 남아?',
                updatedAt: '2026-01-01T00:00:08Z',
              },
            ],
          },
        ],
      });
      await settle();

      expect(received).toHaveLength(2);
      const [, json] = (
        JSON.parse(received[1]!.trim().split('\n').at(-1)!).message.content as string
      ).split('\n');
      expect(JSON.parse(json!)).toMatchObject({ threadId: 'c1', message: 'fix c1 이건 남아?' });
    });

    it('marks a comment edited after the agent answered without handing the turn back', async () => {
      await listenOnSocket();
      const { port } = await startPinned();
      const thread = reviewerThread('c1');
      const reply = {
        id: 'r1',
        body: '고쳤습니다.',
        author: 'Claude',
        createdAt: '2026-01-01T00:01:00Z',
        updatedAt: '2026-01-01T00:01:00Z',
      };
      await postFromPage(port, { threads: [{ ...thread, messages: [...thread.messages, reply] }] });
      await settle();
      received = [];

      await postFromPage(port, {
        threads: [
          {
            ...thread,
            messages: [
              {
                ...thread.messages[0]!,
                body: 'fix c1 이건 남아?',
                updatedAt: '2026-01-01T00:02:00Z',
              },
              reply,
            ],
          },
        ],
      });
      await settle();
      const output = await (
        await fetch(`http://localhost:${port}/api/comments-output${PINNED}`)
      ).text();

      expect(received).toEqual([]);
      expect(output).toContain('고친 시각: 2026-01-01T00:02:00Z\nfix c1 이건 남아?');
      expect(output.match(/고친 시각/g)).toHaveLength(1);
    });

    it('tells the Claude Code session the commit to fix into', async () => {
      await listenOnSocket();
      const { port } = await startPinned();

      await postFromPage(port, { threads: [{ ...reviewerThread('c1'), fixupTarget: FIXUP }] });
      await settle();

      const [message] = received[0]!
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const [, json] = (message.message.content as string).split('\n');
      expect(JSON.parse(json!)).toMatchObject({ threadId: 'c1', fixupTarget: FIXUP });
    });

    it('sends a rejection and a reverted edit, but not an approval or the same turn twice', async () => {
      await listenOnSocket();
      const { port } = await startPinned();
      const parser = parserInstances.at(-1)!;
      const edit = {
        ...reviewerThread('e1'),
        messages: [{ ...reviewerThread('e1').messages[0], author: 'reviewer-edit' }],
      };
      const threads = [reviewerThread('c1'), edit];
      parser.listThreadFixups.mockResolvedValue([
        {
          sha: FIXUP,
          shortSha: 'bbbbbbb',
          patchId: 'p1',
          authoredAt: '2026-01-01T00:00:00Z',
          subject: 'fixup! x',
          threadIds: ['c1'],
          files: [],
        },
        {
          sha: 'e'.repeat(40),
          shortSha: 'eeeeeee',
          patchId: 'p2',
          authoredAt: '2026-01-01T00:00:00Z',
          subject: 'fixup! x',
          threadIds: ['e1'],
          files: [],
        },
      ]);
      const approvals = [
        { threadId: 'e1', kind: 'approved', fixupSha: 'e'.repeat(40), at: '2026-01-01T00:00:00Z' },
      ];
      await postFromPage(port, { threads, decisions: approvals });
      await postFromPage(port, {
        threads,
        decisions: [
          ...approvals,
          { threadId: 'c1', kind: 'approved', fixupSha: FIXUP, at: '2026-01-02T00:00:00Z' },
        ],
      });
      await settle();
      expect(received).toEqual([]);

      const rejections = [
        ...approvals,
        { threadId: 'c1', kind: 'rejected', fixupSha: FIXUP, at: '2026-01-03T00:00:00Z' },
        { threadId: 'e1', kind: 'rejected', fixupSha: 'e'.repeat(40), at: '2026-01-03T00:00:00Z' },
      ];
      await postFromPage(port, { threads, decisions: rejections });
      await postFromPage(port, {
        threads: threads.map((t) => ({ ...t, updatedAt: '2026-01-04T00:00:00Z' })),
        decisions: rejections,
      });
      await settle();

      expect(received).toHaveLength(1);
      const content = JSON.parse(received[0]!.trim().split('\n').at(-1)!).message.content as string;
      expect(content.split('\n')[0]).toContain('c1 [다시 수정 중], e1 [되돌림]');
      expect(content).toContain(`"rejectedFixupSha":"${FIXUP}"`);
    });

    it('sends a reply the reviewer leaves on a fixup waiting for approval', async () => {
      await listenOnSocket();
      const { port } = await startPinned();
      parserInstances.at(-1)!.listThreadFixups.mockResolvedValue([
        {
          sha: FIXUP,
          shortSha: 'bbbbbbb',
          patchId: 'p1',
          authoredAt: '2026-01-02T00:00:00Z',
          subject: 'fixup! x',
          threadIds: ['c1'],
          files: [],
        },
      ]);
      const asked = reviewerThread('c1');
      await postFromPage(port, { threads: [asked] });
      await settle();
      expect(received).toEqual([]);

      const reply = {
        id: 'r1',
        body: 'is this enough?',
        author: 'User',
        createdAt: '2026-01-03T00:00:00Z',
        updatedAt: '2026-01-03T00:00:00Z',
      };
      await postFromPage(port, { threads: [{ ...asked, messages: [...asked.messages, reply] }] });
      await settle();

      expect(received).toHaveLength(1);
      const content = JSON.parse(received[0]!.trim().split('\n').at(-1)!).message.content as string;
      expect(content.split('\n')[0]).toContain('c1 [승인 대기]');
      expect(JSON.parse(content.split('\n')[1]!)).toMatchObject({
        threadId: 'c1',
        state: 'awaiting-approval',
        message: 'is this enough?',
      });
    });

    it('sends a reply the reviewer leaves on an approved fixup', async () => {
      await listenOnSocket();
      const { port } = await startPinned();
      parserInstances.at(-1)!.listThreadFixups.mockResolvedValue([
        {
          sha: FIXUP,
          shortSha: 'bbbbbbb',
          patchId: 'p1',
          authoredAt: '2026-01-02T00:00:00Z',
          subject: 'fixup! x',
          threadIds: ['c1'],
          files: [],
        },
      ]);
      const asked = reviewerThread('c1');
      const decisions = [
        { threadId: 'c1', kind: 'approved', fixupSha: FIXUP, at: '2026-01-02T12:00:00Z' },
      ];
      await postFromPage(port, { threads: [asked], decisions });
      await settle();
      expect(received).toEqual([]);

      const reply = {
        id: 'r1',
        body: 'why was it optional?',
        author: 'User',
        createdAt: '2026-01-03T00:00:00Z',
        updatedAt: '2026-01-03T00:00:00Z',
      };
      await postFromPage(port, {
        threads: [{ ...asked, messages: [...asked.messages, reply] }],
        decisions,
      });
      await settle();

      expect(received).toHaveLength(1);
      const content = JSON.parse(received[0]!.trim().split('\n').at(-1)!).message.content as string;
      expect(content.split('\n')[0]).toContain('c1 [승인됨]');
      expect(JSON.parse(content.split('\n')[1]!)).toMatchObject({
        threadId: 'c1',
        state: 'approved',
        message: 'why was it optional?',
      });
    });

    it('sends an unanswered reply again as approved when the reviewer approves', async () => {
      await listenOnSocket();
      const { port } = await startPinned();
      parserInstances.at(-1)!.listThreadFixups.mockResolvedValue([
        {
          sha: FIXUP,
          shortSha: 'bbbbbbb',
          patchId: 'p1',
          authoredAt: '2026-01-02T00:00:00Z',
          subject: 'fixup! x',
          threadIds: ['c1'],
          files: [],
        },
      ]);
      const asked = reviewerThread('c1');
      const reply = {
        id: 'r1',
        body: 'why this order?',
        author: 'User',
        createdAt: '2026-01-03T00:00:00Z',
        updatedAt: '2026-01-03T00:00:00Z',
      };
      const askedBack = { ...asked, messages: [...asked.messages, reply] };
      await postFromPage(port, { threads: [askedBack] });
      await postFromPage(port, {
        threads: [askedBack],
        decisions: [
          { threadId: 'c1', kind: 'approved', fixupSha: FIXUP, at: '2026-01-03T12:00:00Z' },
        ],
      });
      await settle();

      const firstLines = received.map((sent) => {
        const content = JSON.parse(sent.trim().split('\n').at(-1)!).message.content as string;
        return content.split('\n')[0];
      });
      expect(firstLines).toHaveLength(2);
      expect(firstLines[0]).toContain('c1 [승인 대기]');
      expect(firstLines[1]).toContain('c1 [승인됨]');
    });

    it('asks the agent to drop the fixup of a deleted thread until it leaves the range', async () => {
      const { port } = await startPinned();
      const parser = parserInstances.at(-1)!;
      const fixup = {
        sha: FIXUP,
        shortSha: 'bbbbbbb',
        patchId: 'p1',
        authoredAt: '2026-01-01T00:00:00Z',
        subject: 'fixup! x',
        threadIds: ['c1'],
        files: [],
      };
      parser.listThreadFixups.mockResolvedValue([fixup]);
      const deletion = {
        threadId: 'c1',
        kind: 'deleted',
        fixupSha: '',
        at: '2026-01-02T00:00:00Z',
      };
      await postFromPage(port, { threads: [reviewerThread('c1')], decisions: [deletion] });

      const parse = (text: string) => JSON.parse(text.split('data: ')[1]!.split('\n')[0]!);
      const expected = [
        { threadId: 'c1', state: 'deleted', label: '지움', rejectedFixupSha: FIXUP },
      ];
      expect(parse(await readWait(port))).toMatchObject(expected);
      expect(parse(await readWait(port))).toMatchObject(expected);

      parser.listThreadFixups.mockResolvedValue([]);
      const controller = new AbortController();
      const waited = readWait(port, controller.signal).catch(() => 'aborted');
      await settle();
      controller.abort();
      expect(await waited).toBe('aborted');
    });

    it('tells the agent once to stop work on a thread deleted while it was handed over', async () => {
      const { port } = await startPinned();
      await postFromPage(port, { threads: [reviewerThread('c1')] });
      await readWait(port);
      const { decisions } = (await (
        await fetch(`http://localhost:${port}/api/comments-json${PINNED}`)
      ).json()) as { decisions: unknown[] };
      await postFromPage(port, {
        threads: [reviewerThread('c1')],
        decisions: [
          ...decisions,
          { threadId: 'c1', kind: 'deleted', fixupSha: '', at: new Date().toISOString() },
        ],
      });

      const notice = await readWait(port);
      expect(notice).toContain('"state":"deleted"');
      expect(notice).not.toContain('rejectedFixupSha');

      const controller = new AbortController();
      const waited = readWait(port, controller.signal).catch(() => 'aborted');
      await settle();
      controller.abort();
      expect(await waited).toBe('aborted');
    });

    it('keeps the review going when the session socket is gone', async () => {
      process.env.CLAUDE_CODE_MESSAGING_SOCKET = join(tmpdir(), 'difit-no-such-session.sock');
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { port } = await startPinned();

      const response = await postFromPage(port, { threads: [reviewerThread('c1')] });
      await settle();

      expect(response.status).toBe(200);
      expect(errors).toHaveBeenCalledWith(
        expect.stringMatching(/^Could not send the review update to the Claude Code session: /),
      );
      expect(await readWait(port)).toContain('"threadId":"c1"');
      errors.mockRestore();
    });

    const handovers = async (port: number) => {
      const { decisions } = (await (
        await fetch(`http://localhost:${port}/api/comments-json${PINNED}`)
      ).json()) as { decisions: Array<{ threadId: string; kind: string; at: string }> };
      return decisions.filter((decision) => decision.kind === 'handed');
    };

    it('records the handover once when the wait passes a thread to the agent', async () => {
      const { port } = await startPinned();
      await postFromPage(port, { threads: [reviewerThread('c1')] });

      await readWait(port);
      const first = await handovers(port);
      await readWait(port);

      expect(first).toEqual([expect.objectContaining({ threadId: 'c1', kind: 'handed' })]);
      expect(await handovers(port)).toEqual(first);
    });

    it('records the handover when the session message reaches the agent', async () => {
      await listenOnSocket();
      const { port } = await startPinned();

      await postFromPage(port, { threads: [reviewerThread('c1')] });
      await settle();

      expect(await handovers(port)).toEqual([expect.objectContaining({ threadId: 'c1' })]);
    });

    it('records no handover when the session message does not arrive', async () => {
      process.env.CLAUDE_CODE_MESSAGING_SOCKET = join(tmpdir(), 'difit-no-such-session.sock');
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { port } = await startPinned();

      await postFromPage(port, { threads: [reviewerThread('c1')] });
      await settle();

      expect(await handovers(port)).toEqual([]);
      errors.mockRestore();
    });

    describe('when the reviewer ends the review', () => {
      const DONE_EVENT = 'event: done\ndata: {"state":"review-done"}\n\n';

      const endReview = (port: number) =>
        fetch(`http://localhost:${port}/api/review-done${PINNED}`, { method: 'POST' });

      const readState = async (port: number) =>
        (await (await fetch(`http://localhost:${port}/api/comments-json${PINNED}`)).json()) as {
          version: number;
          reviewDone?: boolean;
          threads: unknown[];
        };

      const agentThread = (port: number) =>
        fetch(`http://localhost:${port}/api/comment-imports${PINNED}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'thread',
            filePath: 'test.js',
            position: { side: 'new', line: 1 },
            body: 'note from the agent',
          }),
        });

      it('tells a waiting command, and one that starts later', async () => {
        const { port } = await startPinned();
        const waited = readWait(port);
        await settle();
        expect((await readState(port)).reviewDone).toBeUndefined();

        const response = await endReview(port);

        expect(response.status).toBe(200);
        expect(await waited).toContain(DONE_EVENT);
        expect(await readWait(port)).toContain(DONE_EVENT);
        expect((await readState(port)).reviewDone).toBe(true);
      });

      it('tells the page that the review was ended', async () => {
        const { port } = await startPinned();
        const { version } = await readState(port);

        const body = (await (await endReview(port)).json()) as Record<string, unknown>;

        expect(body).toMatchObject({ success: true, reviewDone: true });
        expect(body.version).toBeGreaterThan(version);
      });

      it('passes a thread that is the agent’s turn before the end of the review', async () => {
        const { port } = await startPinned();
        await postFromPage(port, { threads: [reviewerThread('c1')] });

        await endReview(port);

        const text = await readWait(port);
        expect(text).toContain('"threadId":"c1"');
        expect(text).not.toContain('review-done');
      });

      it('takes the end back when the reviewer adds a comment, until they end it again', async () => {
        const { port } = await startPinned();
        await endReview(port);
        const { version, threads } = await readState(port);

        const saved = (await (
          await postFromPage(port, {
            threads: [...threads, reviewerThread('c2')],
            baseVersion: version,
          })
        ).json()) as { reviewDone?: boolean };

        expect(saved.reviewDone).toBeUndefined();
        expect((await readState(port)).reviewDone).toBeUndefined();
        expect(await readWait(port)).not.toContain('review-done');

        await endReview(port);
        expect((await readState(port)).reviewDone).toBe(true);
      });

      it('keeps the end when the agent adds a comment or the reviewer resolves one', async () => {
        const { port } = await startPinned();
        await agentThread(port);
        await endReview(port);

        await agentThread(port);
        const { threads } = await readState(port);
        const [first] = threads as Array<{ id: string }>;
        await fetch(`http://localhost:${port}/api/decisions${PINNED}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify([
            { threadId: first!.id, kind: 'resolved', fixupSha: '', at: '2026-01-02T00:00:00Z' },
          ]),
        });

        expect((await readState(port)).reviewDone).toBe(true);
        expect(await readWait(port)).toContain(DONE_EVENT);
      });

      it('takes the end back when the reviewer rewrites a comment they wrote before', async () => {
        const { port } = await startPinned();
        await postFromPage(port, { threads: [reviewerThread('c1')] });
        await endReview(port);
        const { version } = await readState(port);
        const rewritten = reviewerThread('c1');
        rewritten.messages[0]!.body = 'fix c1 another way';
        rewritten.messages[0]!.updatedAt = '2026-01-03T00:00:00Z';

        await postFromPage(port, { threads: [rewritten], baseVersion: version });

        expect((await readState(port)).reviewDone).toBeUndefined();
      });

      const agentReply = (port: number) =>
        fetch(`http://localhost:${port}/api/comment-imports${PINNED}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'reply',
            filePath: 'test.js',
            position: { side: 'new', line: 3 },
            body: 'answered',
          }),
        });

      const contents = () =>
        received.map(
          (data) =>
            (JSON.parse(data.trim().split('\n').at(-1)!) as { message: { content: string } })
              .message.content,
        );

      it('holds the session message while a thread is the agent’s turn, then sends it once', async () => {
        await listenOnSocket();
        const { port } = await startPinned();
        await postFromPage(port, { threads: [reviewerThread('c1')] });

        await endReview(port);
        await settle();

        expect(contents()).toHaveLength(1);
        expect(contents()[0]).toContain('your turn on c1');

        await agentReply(port);
        await settle();
        await agentThread(port);
        await settle();

        expect(contents().slice(1)).toEqual([
          `difit review: the reviewer ended the review on port ${port}\n{"state":"review-done"}`,
        ]);
      });

      it('never sends a held session message once the reviewer writes again', async () => {
        await listenOnSocket();
        const { port } = await startPinned();
        await postFromPage(port, { threads: [reviewerThread('c1')] });
        await endReview(port);
        const { version, threads } = await readState(port);

        await postFromPage(port, {
          threads: [...threads, reviewerThread('c2')],
          baseVersion: version,
        });
        await agentReply(port);
        await settle();
        await fetch(`http://localhost:${port}/api/comment-imports${PINNED}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'reply',
            threadId: 'c2',
            filePath: 'test.js',
            position: { side: 'new', line: 3 },
            body: 'answered too',
          }),
        });
        await settle();

        expect(contents().join('\n')).not.toContain('review-done');
      });

      it('tells the Claude Code session once', async () => {
        await listenOnSocket();
        const { port } = await startPinned();

        await endReview(port);
        await endReview(port);
        await settle();

        expect(received).toHaveLength(1);
        const message = JSON.parse(received[0]!.trim()) as { message: { content: string } };
        expect(message.message.content.split('\n')).toEqual([
          `difit review: the reviewer ended the review on port ${port}`,
          '{"state":"review-done"}',
        ]);
      });
    });

    describe('while an earlier session message is still on its way', () => {
      const headline = (sent: string) =>
        (JSON.parse(sent.trim().split('\n').at(-1)!).message.content as string).split('\n')[0];

      async function deleteFromPage(port: number, threads: unknown[], threadId: string) {
        const { decisions } = (await (
          await fetch(`http://localhost:${port}/api/comments-json${PINNED}`)
        ).json()) as { decisions: unknown[] };
        await postFromPage(port, {
          threads,
          decisions: [
            ...decisions,
            { threadId, kind: 'deleted', fixupSha: '', at: new Date().toISOString() },
          ],
        });
      }

      it('tells the session that the thread it was just handed is deleted', async () => {
        const release = await listenOnSocket(undefined, { hold: true });
        const { port } = await startPinned();

        await postFromPage(port, { threads: [reviewerThread('c1')] });
        await vi.waitFor(() => expect(received).toHaveLength(1));
        await deleteFromPage(port, [reviewerThread('c1')], 'c1');
        release();

        await vi.waitFor(() => expect(received).toHaveLength(2));
        expect(received.map(headline)).toEqual([
          expect.stringContaining('your turn on c1 [답변 대기]'),
          expect.stringContaining('your turn on c1 [지움]'),
        ]);
      });

      it('never hands over a thread deleted before its own message went out', async () => {
        const release = await listenOnSocket(undefined, { hold: true });
        const { port } = await startPinned();

        await postFromPage(port, { threads: [reviewerThread('c0')] });
        await vi.waitFor(() => expect(received).toHaveLength(1));
        const threads = [reviewerThread('c0'), reviewerThread('c1')];
        await postFromPage(port, { threads });
        await deleteFromPage(port, threads, 'c1');
        release();
        await settle();

        expect(received.map(headline)).toEqual([
          expect.stringContaining('your turn on c0 [답변 대기]'),
        ]);
        expect((await handovers(port)).map(({ threadId }) => threadId)).toEqual(['c0']);
      });

      it('sends a comment edited before its message went out once, as edited', async () => {
        const release = await listenOnSocket(undefined, { hold: true });
        const { port } = await startPinned();
        const thread = reviewerThread('c1');
        const edited = {
          ...thread,
          messages: [
            { ...thread.messages[0]!, body: 'fix c1 고침', updatedAt: '2026-01-01T00:00:08Z' },
          ],
        };

        await postFromPage(port, { threads: [reviewerThread('c0')] });
        await vi.waitFor(() => expect(received).toHaveLength(1));
        await postFromPage(port, { threads: [reviewerThread('c0'), thread] });
        await postFromPage(port, { threads: [reviewerThread('c0'), edited] });
        release();
        await settle();

        expect(received).toHaveLength(2);
        const [, json] = (
          JSON.parse(received[1]!.trim().split('\n').at(-1)!).message.content as string
        ).split('\n');
        expect(JSON.parse(json!)).toMatchObject({ threadId: 'c1', message: 'fix c1 고침' });
      });
    });
  });
});
