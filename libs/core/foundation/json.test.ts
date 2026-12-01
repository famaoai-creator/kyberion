import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getFoundationIo,
  registerFoundationIo,
  type FoundationIo,
  type FoundationReadOptions,
} from './io.js';
import {
  parseSafeJsonInput,
  parseSafeJsonEntriesInput,
  parseSafeJsonObjectValue,
  parsePersistedPipelineStrategy,
  readJsonObjectRequest,
  readJsonLines,
  readJsonlFile,
  parseJsonLinesFromText,
  parseLastJsonLineFromText,
  writeJson,
  writeJsonLines,
} from './json.js';
import { safeReadFile, safeRmSync } from '../secure-io.js';

describe('foundation exclusive JSON writer', () => {
  const directory = 'active/shared/tmp/foundation-json-exclusive-tests';
  afterEach(() => safeRmSync(directory, { recursive: true, force: true }));

  it('forwards explicit private mode and preserves default writer calls', () => {
    const original = getFoundationIo();
    const calls: unknown[][] = [];
    registerFoundationIo({
      ...original,
      writeFile: (...args) => {
        calls.push(args);
      },
    });
    try {
      writeJson('private.json', { encrypted: true }, { mode: 0o600 });
      writeJson('ordinary.json', { ordinary: true });
      expect(calls[0]).toEqual(['private.json', '{\n  "encrypted": true\n}\n', { mode: 0o600 }]);
      expect(calls[1]).toEqual(['ordinary.json', '{\n  "ordinary": true\n}\n']);
      // Exclusive bridge has no mode contract; never silently discard a request.
      expect(() => writeJson('exclusive.json', {}, { createOnly: true, mode: 0o600 })).toThrow(
        'exclusive_json_mode_not_supported'
      );
      expect(calls).toHaveLength(2);
    } finally {
      registerFoundationIo(original);
    }
  });

  it('creates pretty JSON with a final newline and preserves existing reviewed bytes', () => {
    const file = `${directory}/reviewed.json`;
    writeJson(file, { digest: 'reviewed' }, { createOnly: true });
    const original = safeReadFile(file, { encoding: 'utf8' }).toString();
    expect(original).toBe('{\n  "digest": "reviewed"\n}\n');
    expect(() => writeJson(file, { digest: 'replacement' }, { createOnly: true })).toThrow();
    expect(safeReadFile(file, { encoding: 'utf8' }).toString()).toBe(original);
    writeJson(file, { digest: 'ordinary-update' });
    expect(safeReadFile(file, { encoding: 'utf8' }).toString()).toContain('ordinary-update');
  });

  it('replaces JSONL with one record per line and clears an empty ledger', () => {
    const file = `${directory}/records.jsonl`;
    const records = [
      { id: 'one', text: 'embedded\nnewline' },
      { id: 'two', text: 'second' },
    ];
    writeJsonLines(file, records);
    expect(readJsonLines(file)).toEqual(records);
    expect(safeReadFile(file, { encoding: 'utf8' }).toString().split('\n')).toHaveLength(3);
    writeJsonLines(file, []);
    expect(safeReadFile(file, { encoding: 'utf8' }).toString()).toBe('');
  });

  it('fails closed without an exclusive bridge instead of falling back to overwrite', () => {
    const original = getFoundationIo();
    let writes = 0;
    registerFoundationIo({
      ...original,
      createExclusiveFile: undefined,
      writeFile: () => {
        writes++;
      },
    });
    try {
      expect(() => writeJson(`${directory}/reviewed.json`, {}, { createOnly: true })).toThrow(
        'secure_foundation_exclusive_io_not_registered'
      );
      expect(writes).toBe(0);
    } finally {
      registerFoundationIo(original);
    }
  });
});

describe('foundation safe JSON parser', () => {
  it('accepts safe trees and rejects malformed or dangerous input', () => {
    expect(parseSafeJsonInput('{"items":[1,{"label":"ok"}]}', 'payload')).toEqual({
      items: [1, { label: 'ok' }],
    });
    expect(() => parseSafeJsonInput('{', 'payload')).toThrow('payload must be valid JSON');
    expect(() => parseSafeJsonInput('{"nested":{"constructor":{}}}', 'payload')).toThrow(
      'payload contains a dangerous JSON key'
    );
  });

  it('requires object roots after safe-tree validation', () => {
    expect(parseSafeJsonObjectValue({ ok: true }, 'request')).toEqual({ ok: true });
    expect(() => parseSafeJsonObjectValue([], 'request')).toThrow('request must be a JSON object');
  });

  it('validates JSON entries independently so unsafe siblings are skipped', () => {
    expect(
      parseSafeJsonEntriesInput('[{"__proto__":{"polluted":true}},{"topic":"valid"}]', 'entries')
    ).toEqual([{ topic: 'valid' }]);
    expect(() => parseSafeJsonEntriesInput('{', 'entries')).toThrow('entries must be valid JSON');
  });

  it('validates persisted pipeline strategy steps before execution', () => {
    const parsed = parsePersistedPipelineStrategy({
      strategies: [
        {
          pipeline: [
            {
              type: 'control',
              op: 'if',
              params: {
                condition: { path: 'ready', equals: true },
                then: [{ type: 'apply', op: 'log', params: { message: 'ready' } }],
              },
            },
          ],
        },
      ],
    });

    expect(parsed.strategies[0].pipeline[0].params.then).toEqual([
      { type: 'apply', op: 'log', params: { message: 'ready' } },
    ]);
    expect(() =>
      parsePersistedPipelineStrategy({
        strategies: [{ pipeline: [{ type: 'apply', op: 'log', params: [] }] }],
      })
    ).toThrow('params must be a JSON object');
    expect(() =>
      parsePersistedPipelineStrategy({
        strategies: [
          {
            pipeline: [
              {
                type: 'control',
                op: 'if',
                params: {
                  then: [
                    {
                      type: 'apply',
                      op: 'log',
                      params: JSON.parse('{"__proto__":{}}') as Record<string, unknown>,
                    },
                  ],
                },
              },
            ],
          },
        ],
      })
    ).toThrow('dangerous JSON key');
  });

  it.each([
    ['malformed JSON', () => Promise.reject(new SyntaxError('invalid JSON'))],
    ['null', async () => null],
    ['array', async () => []],
    ['dangerous object', async () => ({ nested: { constructor: {} } })],
  ])('rejects %s at the async request boundary', async (_label, json) => {
    await expect(readJsonObjectRequest({ json }, 'surface request')).resolves.toMatchObject({
      ok: false,
    });
  });

  it('returns a safe JSON object unchanged at the async request boundary', async () => {
    const body = { action: 'approve', nested: { value: true } };
    await expect(
      readJsonObjectRequest({ json: async () => body }, 'surface request')
    ).resolves.toEqual({
      ok: true,
      body,
    });
  });
});

describe('foundation JSONL reader', () => {
  let original: FoundationIo;
  const files = new Map<string, string>();
  let capturedReadOptions: FoundationReadOptions | undefined;

  beforeEach(() => {
    original = getFoundationIo();
    registerFoundationIo({
      loadJson: () => {
        throw new Error('not used');
      },
      loadJsonIfPresent: () => null,
      appendFile: () => undefined,
      exists: (filePath) => files.has(filePath),
      readFile: (filePath, options) => {
        capturedReadOptions = options;
        return files.get(filePath) || '';
      },
      stat: () => ({ mtimeMs: 0, size: 0 }),
      writeFile: () => undefined,
    });
  });

  afterEach(() => {
    files.clear();
    registerFoundationIo(original);
  });

  it('reads non-empty JSON lines and ignores blank lines', () => {
    files.set('events.jsonl', '{"id":1}\n\n {"id":2}\n');

    expect(readJsonLines<{ id: number }>('events.jsonl')).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it('forwards governed read options to the whole JSONL file', () => {
    files.set('events.jsonl', '{"id":1}\n');

    expect(
      readJsonLines<{ id: number }>('events.jsonl', {
        readOptions: { maxSizeMB: 5, label: 'bounded event store' },
      })
    ).toEqual([{ id: 1 }]);
    expect(capturedReadOptions).toEqual({ maxSizeMB: 5, label: 'bounded event store' });
  });

  it('can skip malformed or rejected records while preserving one-based line numbers', () => {
    files.set('events.jsonl', '{"id":1}\nnot-json\n{"id":3}\n');
    const seenLines: number[] = [];

    const records = readJsonLines<{ id: number }>('events.jsonl', {
      onMalformed: 'skip',
      map: (value, lineNumber) => {
        seenLines.push(lineNumber);
        const id = (value as { id?: unknown }).id;
        if (id !== 1 && id !== 3) throw new Error('domain record rejected');
        return { id: Number(id) };
      },
    });

    expect(records).toEqual([{ id: 1 }, { id: 3 }]);
    expect(seenLines).toEqual([1, 3]);
  });

  it('throws on malformed JSON by default', () => {
    files.set('events.jsonl', '{"id":1}\nnot-json\n');

    expect(() => readJsonLines('events.jsonl')).toThrow();
  });

  it('treats dangerous JSON keys as malformed rows', () => {
    files.set('events.jsonl', '{"id":1}\n{"nested":{"constructor":{}}}\n{"id":3}\n');

    expect(
      readJsonLines<{ id: number }>('events.jsonl', {
        onMalformed: 'skip',
      })
    ).toEqual([{ id: 1 }, { id: 3 }]);
  });

  it('lets domain readers translate malformed lines into stable errors', () => {
    files.set('events.jsonl', '{"id":1}\nnot-json\n');
    const errors: string[] = [];

    const records = readJsonLines<{ id: number }>('events.jsonl', {
      onMalformed: (error, lineNumber, rawLine) => {
        errors.push(`${lineNumber}:${rawLine}:${String(error).slice(0, 12)}`);
      },
    });

    expect(records).toEqual([{ id: 1 }]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^2:not-json:/);
  });

  it('passes the original raw line to domain mappers', () => {
    files.set('events.jsonl', '{"id":1}\n  {"id":2}  \n');
    const rawLines: string[] = [];

    expect(
      readJsonLines<{ id: number }>('events.jsonl', {
        map: (value, _lineNumber, rawLine) => {
          rawLines.push(rawLine);
          return value as { id: number };
        },
      })
    ).toEqual([{ id: 1 }, { id: 2 }]);
    expect(rawLines).toEqual(['{"id":1}', '  {"id":2}  ']);
  });
});

describe('readJsonlFile guarded whole-file read', () => {
  let original: FoundationIo;
  const files = new Map<string, string>();
  const stats = new Map<string, { isFile: () => boolean; mtimeMs: number; size: number }>();

  beforeEach(() => {
    original = getFoundationIo();
    registerFoundationIo({
      loadJson: () => {
        throw new Error('not used');
      },
      loadJsonIfPresent: () => null,
      appendFile: () => undefined,
      exists: (filePath) => files.has(filePath),
      readFile: (filePath) => files.get(filePath) || '',
      stat: (filePath) => stats.get(filePath) ?? { isFile: () => true, mtimeMs: 0, size: 0 },
      writeFile: () => undefined,
    });
  });

  afterEach(() => {
    files.clear();
    stats.clear();
    registerFoundationIo(original);
  });

  it('reads an existing regular JSONL file', () => {
    files.set('events.jsonl', '{"id":1}\n{"id":2}\n');

    expect(readJsonlFile<{ id: number }>('events.jsonl')).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it('reads a missing file as empty and honors missing: throw', () => {
    expect(readJsonlFile('absent.jsonl')).toEqual([]);
    expect(() => readJsonlFile('absent.jsonl', { missing: 'throw' })).toThrow(
      'JSONL file not found'
    );
  });

  it('throws on non-regular paths unless nonRegular: empty', () => {
    files.set('events.jsonl', '{"id":1}\n');
    stats.set('events.jsonl', { isFile: () => false, mtimeMs: 0, size: 0 });

    expect(() => readJsonlFile('events.jsonl')).toThrow('must be a regular file');
    expect(readJsonlFile('events.jsonl', { nonRegular: 'empty' })).toEqual([]);
  });

  it('forwards onMalformed and map to the line parser', () => {
    files.set('events.jsonl', '{"id":1}\nnot-json\n{"id":3}\n');

    expect(
      readJsonlFile<{ id: number }>('events.jsonl', {
        onMalformed: 'skip',
        map: (value) => ({ id: Number((value as { id: number }).id) }),
      })
    ).toEqual([{ id: 1 }, { id: 3 }]);
  });
});

describe('stdout JSONL scavengers', () => {
  it('parses object lines out of interleaved log noise', () => {
    const stdout = 'loader warning\n{"id":1}\nmiddle of log\n{"id":2}\n';

    expect(parseJsonLinesFromText<{ id: number }>(stdout, { onMalformed: 'skip' })).toEqual([
      { id: 1 },
      { id: 2 },
    ]);
  });

  it('attempts every line when the marker is empty', () => {
    const stdout = '{"a":1}\n[1,2]\nnot-json\n';

    expect(parseJsonLinesFromText(stdout, { marker: '', onMalformed: 'skip' })).toEqual([
      { a: 1 },
      [1, 2],
    ]);
  });

  it('slices embedded JSON after a log prefix, running to end of line', () => {
    const stdout = 'log-prefix {"id":1}\n';

    expect(parseJsonLinesFromText<{ id: number }>(stdout, { onMalformed: 'skip' })).toEqual([
      { id: 1 },
    ]);
  });

  it('throws on malformed candidate lines by default', () => {
    expect(() => parseJsonLinesFromText('{bad json\n')).toThrow('JSONL entry 1');
  });

  it('drops records whose mapper returns undefined', () => {
    const stdout = '{"id":1}\n{"id":2}\n';

    expect(
      parseJsonLinesFromText<{ id: number }>(stdout, {
        map: (value) => {
          const id = (value as { id: number }).id;
          return id === 1 ? undefined : { id };
        },
      })
    ).toEqual([{ id: 2 }]);
  });

  it('returns the last parseable line, skipping malformed candidates', () => {
    const stdout = '{"id":1}\nlog\n{"id":2}\n{truncated\nnoise\n';

    expect(parseLastJsonLineFromText<{ id: number }>(stdout)).toEqual({ id: 2 });
  });

  it('keeps the backward scan going when the mapper rejects a line', () => {
    const stdout = '{"id":1}\n{"id":2}\n';

    expect(
      parseLastJsonLineFromText<{ id: number }>(stdout, {
        map: (value) =>
          (value as { id: number }).id === 2 ? undefined : (value as { id: number }),
      })
    ).toEqual({ id: 1 });
  });

  it('honors a custom marker and returns null when nothing parses', () => {
    expect(parseLastJsonLineFromText('error\n{"text":"hello"}\n', { marker: '{"text"' })).toEqual({
      text: 'hello',
    });
    expect(parseLastJsonLineFromText('only logs\n')).toBeNull();
  });
});
