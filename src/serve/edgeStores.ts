import type { EdgeStores } from '@punyts/statenet/edge';
import type { Database } from '@punyts/statenet-pg';
import { AppMoves, OrgLifecycle, Permissions, PgEdgeDirectory, PgEditorViews, PgPendingRequests, PublishedPages, StateHeads } from '@punyts/statenet-pg/edge';
import { PgDatasetSettings, PgWorkspaceApps, STATEUI_APP_TABLES, STATEUI_WORKSPACE_EXPORTS, STATEUI_WORKSPACE_TABLES } from '../index.js';

/** The stores Magnetic's own pages and checks read through, besides the ones it builds with their own settings */
export type MagneticStores = Pick<
    EdgeStores,
    'permissions' | 'directory' | 'apps' | 'datasetSettings' | 'appMoves' | 'lifecycle' | 'heads' | 'pendingRequests' | 'pages' | 'editorViews'
>;

/** Magnetic's stores over its database: statenet-pg's, with StateUI's workspace tables from stateui-pg */
export function magneticStores(db: Database): MagneticStores {
    return {
        permissions: new Permissions(db),
        directory: new PgEdgeDirectory(db),
        apps: new PgWorkspaceApps(db),
        datasetSettings: new PgDatasetSettings(db),
        appMoves: new AppMoves(db, { appTables: STATEUI_APP_TABLES }),
        lifecycle: new OrgLifecycle(db, { workspaceTables: STATEUI_WORKSPACE_TABLES, workspaceExports: STATEUI_WORKSPACE_EXPORTS }),
        heads: new StateHeads(db),
        pendingRequests: new PgPendingRequests(db),
        pages: new PublishedPages(db),
        editorViews: new PgEditorViews(db)
    };
}
