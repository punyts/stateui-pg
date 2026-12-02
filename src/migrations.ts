import { fileURLToPath } from 'node:url';
import type { MigrationSet } from '@punyts/statenet-pg';

/** The workspace tables: parts, files and the rest of the storage of the StateUI workspace services (`@punyts/statenet/stateui`) */
export const STATEUI_PG_MIGRATIONS: MigrationSet = { owner: 'stateui-pg', dir: fileURLToPath(new URL('../migrations', import.meta.url)) };
