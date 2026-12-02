import { STATEUI_PG_MIGRATIONS } from '../../index.js';
import { STATENET_EDGE_MIGRATIONS, STATENET_PG_MIGRATIONS } from '@punyts/statenet-pg';
import type { MigrationSet } from '@punyts/statenet-pg';

/** Every migration set the browser edge's database needs, in the order they apply */
export const ALL_MIGRATIONS: readonly MigrationSet[] = [STATENET_PG_MIGRATIONS, STATENET_EDGE_MIGRATIONS, STATEUI_PG_MIGRATIONS];

/**
 * The tables the aggregate's role reads besides people's state: which workspace an address is in, the grant keys it
 * gives the relays, and the migrations it checks at start
 */
export const AGGREGATE_READS: readonly string[] = ['statenet_namespace', 'owner_key', 'schema_migration'];
