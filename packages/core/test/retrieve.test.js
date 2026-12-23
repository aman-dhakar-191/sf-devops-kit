import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runBackupSmoke } from '../../../tools/backup-smoke.mjs';

test('a backup through the real Salesforce libraries writes the files the org sends', async () => {
  await runBackupSmoke(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
});
