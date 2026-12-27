import { randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { signedMemoryEntryLine } from '@skoobi/memory';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ensureMemoryProvenanceKeyPair } from './memory-provenance.js';
import { buildRecalledStructuredMemoryContext } from './memory-prompt-recall.js';
import { ensureMemoryStateSchema, mutateMemoryState } from './memory-state-store.js';
import { OwnerMemory } from './owner-memory.js';

const scope = {
  chatJid: 'tg:local:1',
  identityId: 'telegram_user_1',
  tenantId: 'tg_local_chat_1',
};

let dir: string;
let db: Database.Database;
let memory: OwnerMemory;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skoobi-owner-memory-'));
  db = new Database(':memory:');
  ensureMemoryStateSchema(db);
  memory = new OwnerMemory({
    db,
    scope,
    groupFolder: 'local_owner',
    groupDir: path.join(dir, 'group'),
    dataDir: path.join(dir, 'data'),
  });
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const prompt = async (currentText: string) =>
  (
    await buildRecalledStructuredMemoryContext(db, {
      chatJid: scope.chatJid,
      senderId: '1',
      senderIdentity: {
        telegram_message_origin: 'direct',
        telegram_user_id: '1',
        identity_id: scope.identityId,
        chat_id: '1',
        bot_id: 'local',
      },
      tenant: { tenant_id: scope.tenantId },
      currentText,
    })
  ).context;

/** What the agent stores with its own memory tool. */
function agentRemembers(key: string, value: string, projectKey: string | null = null) {
  mutateMemoryState(
    db,
    scope,
    {
      kind: 'fact_upsert',
      operationId: randomUUID(),
      expectedRevision: 0,
      projectKey,
      key,
      value,
    },
    { kind: 'direct_user', at: '2026-11-03T10:00:00.000Z', messageId: 'local-1', quote: value },
  );
}

function note(file: string, content: string, stamp = '2026-11-03 10:00:00'): string {
  const { privateKeyPem } = ensureMemoryProvenanceKeyPair(path.join(dir, 'data'));
  const full = path.join(dir, 'group', 'memory', file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.appendFileSync(
    full,
    signedMemoryEntryLine(
      {
        v: 1,
        entry_id: randomUUID(),
        scope: `group:local_owner:memory/${file}`,
        stamp,
        content,
        metadata: { created_at: '2026-11-03T10:00:00.000Z' },
      },
      privateKeyPem,
    ),
  );
  return full;
}

describe('what the owner sees and changes in memory', () => {
  it('adds a fact once and gives a preference to every question', async () => {
    const id = randomUUID();
    const added = memory.add(id, 'Отвечай коротко', 'preference');
    expect(added).toMatchObject({ kind: 'fact', type: 'preference', text: 'Отвечай коротко' });
    expect(memory.add(id, 'Отвечай коротко', 'preference')).toEqual(added);
    expect(() => memory.add(id, 'другое', 'preference')).toThrow('id_already_used');
    expect(memory.list()).toHaveLength(1);
    expect(await prompt('какая погода')).toContain('Отвечай коротко');
  });

  it('corrects and forgets what the agent remembered', async () => {
    agentRemembers('dog', 'Собаку зовут Рекс');
    const [fact] = memory.list();
    expect(memory.edit(fact.id, 'Собаку зовут Барон').id).toBe(fact.id);
    expect(await prompt('как зовут собаку')).toContain('Барон');
    memory.remove(fact.id);
    expect(memory.list()).toEqual([]);
    expect(await prompt('как зовут собаку')).not.toContain('Барон');
    expect(() => memory.remove(fact.id)).toThrow('not_found');
    expect(() => memory.edit(fact.id, 'x')).toThrow('not_found');
  });

  it('lists more facts than one page holds', () => {
    for (let i = 0; i < 45; i += 1) agentRemembers(`key-${i}`, `факт ${i}`);
    expect(new Set(memory.list().map((item) => item.text)).size).toBe(45);
  });

  it('deletes a project with its facts but does not reword it', () => {
    mutateMemoryState(
      db,
      scope,
      {
        kind: 'project_upsert',
        operationId: 'p',
        expectedRevision: 0,
        projectKey: 'repair',
        card: {
          title: 'Ремонт',
          goal: 'Закончить кухню',
          status: 'active',
          pending: [],
          completed: [],
          waiting: null,
          artifacts: [],
        },
      },
      { kind: 'direct_user', at: '2026-11-03T09:00:00.000Z', messageId: 'm', quote: 'кухня' },
    );
    agentRemembers('budget', 'Бюджет 300 тысяч', 'repair');
    const [budget, project] = memory.list();
    expect(budget).toMatchObject({ kind: 'fact', project: 'Ремонт' });
    expect(project).toMatchObject({ kind: 'project', project: 'Ремонт', status: 'active' });
    expect(() => memory.edit(project.id, 'x')).toThrow('not_editable');
    memory.remove(project.id);
    expect(memory.list()).toEqual([]);
  });

  it('refuses to store a credential', () => {
    // Assembled here so that secret scanners do not take it for a real one.
    const secret = `password: ${'Qw8'.repeat(4)}!`;
    expect(() => memory.add(randomUUID(), secret)).toThrow('looks_secret');
    expect(memory.list()).toEqual([]);
  });

  it('removes one signed note and everything derived from it', () => {
    const file = note('topics/longterm.md', 'Любит чай');
    note('topics/longterm.md', 'Живёт у моря');
    fs.appendFileSync(file, 'строка без подписи\n');
    const curated = path.join(dir, 'group', 'memory', 'curated');
    fs.mkdirSync(curated);
    fs.writeFileSync(path.join(curated, 'MEMORY.md'), 'Любит чай');

    const tea = memory.list().find((item) => item.text === 'Любит чай')!;
    expect(tea).toMatchObject({ kind: 'note', updated_at: '2026-11-03T10:00:00.000Z' });
    memory.remove(tea.id);
    expect(memory.list().map((item) => item.text)).toEqual(['Живёт у моря']);
    const left = fs.readFileSync(file, 'utf8');
    expect(left).not.toContain('Любит чай');
    expect(left).toContain('строка без подписи');
    expect(fs.existsSync(curated)).toBe(false);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['longterm.md']);
  });

  it('turns a corrected note into a fact', () => {
    const file = note('2026-11-03.md', 'Любит чай');
    const [tea] = memory.list();
    expect(memory.edit(tea.id, 'Любит кофе')).toMatchObject({ kind: 'fact', text: 'Любит кофе' });
    expect(memory.list().map((item) => item.text)).toEqual(['Любит кофе']);
    expect(fs.readFileSync(file, 'utf8')).toBe('');
  });

  it('shows neither forged notes nor files behind links', () => {
    const file = note('2026-11-03.md', 'Настоящая');
    const forged = fs.readFileSync(file, 'utf8');
    // The same signed line in another file has the wrong scope there.
    fs.writeFileSync(path.join(path.dirname(file), 'copy.md'), forged);
    fs.symlinkSync(path.dirname(file), path.join(path.dirname(file), 'loop'));
    expect(memory.list().map((item) => item.text)).toEqual(['Настоящая']);
  });
});
