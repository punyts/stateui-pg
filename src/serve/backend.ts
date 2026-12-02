import { createRequire } from 'node:module';
import * as components from '@punyts/stateui-components';
import { startEdge } from '@punyts/statenet/edge';
import type { AgentBrowsers, EdgeBackend, EdgeOptions, EdgeSearch, EdgeStores, RunningEdge } from '@punyts/statenet/edge';
import { readStateUiLibrary } from '@punyts/statenet/stateui';
import { BrowserPreview, SharedChromium } from '@punyts/stateui-mcp';
import type { StateUiLibrary } from '@punyts/statenet/stateui';
import { aggregateStorage, assertMigrated, localClaims, patientNode, PgAuthorityKeys, PgDirectory, PgNamespaceWorkspaces, PgOwnershipStore, PgOwnerStore } from '@punyts/statenet-pg';
import type { Database } from '@punyts/statenet-pg';
import {
    Accounts,
    Admin,
    AdminList,
    AgentTokens,
    Beta,
    Budgets,
    Chats,
    Connections,
    Credits,
    databaseExclusive,
    DeviceLinks,
    Feedback,
    Grants,
    OrgDomains,
    OrgPolicies,
    Orgs,
    OrgSaml,
    OrgScim,
    OrgSso,
    OwnerKeys,
    PgPreferences,
    SamlSignIn,
    ScimDirectory,
    Sessions,
    ShareAnswers,
    SignInRules,
    Stamps
} from '@punyts/statenet-pg/edge';
import { CatalogEmbeddings, EmbeddingIndex, listenToPartChanges, RecordSimilarity, workspaceSaves } from '../index.js';
import type { Embedder } from '../index.js';
import { EMBEDDING_SOURCES, Search } from '../search/Search.js';
import { SIMILAR_PROCEDURE, similarProcedure, similarTool } from '../search/similar.js';
import { magneticStores } from './edgeStores.js';
import { ALL_MIGRATIONS } from './storage/db.js';
import { pgWorkspaceStorage } from './storage/workspace/workspaceStorage.js';

const requireJson = createRequire(import.meta.url);
let library: StateUiLibrary | undefined;

/** `@punyts/stateui-components` as the server builds apps with it, read once per process */
export function componentLibrary(): StateUiLibrary {
    library ??= readStateUiLibrary(components, (file) => requireJson(`@punyts/stateui-components/${file}`));
    return library;
}

/** The agent's headless browsers: one Chromium for the server, a context per workspace signed in as its agent, closed when idle */
export function chromiumAgentBrowsers(): AgentBrowsers {
    const chromium = new SharedChromium();
    return {
        browser: (workspaceId, hub, pageUrl, signIn) =>
            new BrowserPreview(hub, pageUrl, {
                pages: chromium.source(workspaceId, async (context) => {
                    await context.addCookies([{ ...signIn(), httpOnly: true, sameSite: 'Strict' }]);
                })
            }),
        close: () => chromium.close()
    };
}

export interface PgEdgeBackendOptions {
    /**
     * Makes the vectors of semantic search (apps and parts, the agent's recall of earlier chats), such as
     * `localEmbedder()`; without one there is no semantic search and nothing is queued to embed
     */
    readonly embedder?: Embedder;
    /** How often the embedding worker looks for work; default 2 s */
    readonly embedEveryMs?: number;
    readonly report?: (message: string, fields: Record<string, unknown>) => void;
    /** The agent's headless browsers (stateui-mcp's Chromium); absent, the agent has no preview tools */
    readonly agentBrowsers?: AgentBrowsers;
}

/**
 * The browser edge's backend over one Postgres database: statenet-pg's stores and node storage, StateUI's workspace
 * tables, search over the embeddings when there is an embedder, and the component library
 */
export interface PgEdgeBackend extends EdgeBackend {
    /** The embedding index and record similarity of the search the server made; absent before or without one */
    readonly embeddings: { readonly index: EmbeddingIndex; readonly similarity: RecordSimilarity } | undefined;
}

export function pgEdgeBackend(db: Database, options: PgEdgeBackendOptions = {}): PgEdgeBackend {
    const { embedder } = options;
    const embed = embedder !== undefined;
    let embeddings: PgEdgeBackend['embeddings'];
    return {
        get embeddings() {
            return embeddings;
        },
        assertReady: () => assertMigrated(db, ALL_MIGRATIONS),
        stores: (context): EdgeStores => {
            const orgs = new Orgs(db);
            const policies = new OrgPolicies(db, context.models, context.removeState);
            const domains = new OrgDomains(db, orgs, context.resolveTxt);
            const scimDirectory = new ScimDirectory(db, domains);
            const { betaOrg } = context.budgets;
            return {
                ...magneticStores(db),
                accounts: new Accounts(db),
                sessions: new Sessions(db),
                deviceLinks: new DeviceLinks(db),
                agentTokens: new AgentTokens(db),
                admins: new AdminList(db, context.admins),
                admin: new Admin(db),
                feedback: new Feedback(db),
                ...(betaOrg !== undefined && context.secretKey !== undefined && { beta: new Beta(db, betaOrg, () => context.budgets.allowanceUsers, context.secretKey) }),
                credits: new Credits(db),
                budgets: new Budgets(db, context.budgets),
                chats: new Chats(db, { embed }),
                keys: new OwnerKeys(db, context.box),
                stamps: new Stamps(db),
                grants: new Grants(db),
                shareAnswers: new ShareAnswers(db),
                preferences: new PgPreferences(db),
                connections: new Connections(db, context.box, context.connectionGuard),
                orgs,
                domains,
                policies,
                sso: new OrgSso(db, orgs, context.box),
                saml: new OrgSaml(db, orgs),
                samlSignIn: new SamlSignIn(db, context.origin),
                scim: new OrgScim(db, orgs),
                scimDirectory,
                signInRules: new SignInRules(db, domains, policies, scimDirectory)
            };
        },
        exclusive: databaseExclusive(db),
        owners: new PgOwnerStore(db),
        node: {
            authorityKeys: (box) => new PgAuthorityKeys(db, box),
            directory: new PgDirectory(db),
            ownership: () => new PgOwnershipStore(db),
            namespaces: new PgNamespaceWorkspaces(db),
            aggregateStorage: (announceAs) => aggregateStorage(db, workspaceSaves({ embedParts: embed, embedRecords: embed, announceAs })),
            localClaims: (node) => localClaims(db, node),
            patientNode: (node) => patientNode(node),
            partChanges: (source, listener, onResync) => listenToPartChanges(db, source, listener, { onResync })
        },
        workspaceStorage: (workspaceId, storage) => pgWorkspaceStorage(db, workspaceId, storage),
        ...(embedder !== undefined && {
            search: (access, owners): EdgeSearch => {
                const index = new EmbeddingIndex(db, embedder, EMBEDDING_SOURCES, { ...(options.report !== undefined && { report: options.report }) });
                const search = new Search(db, index, access);
                /** The records of an app's data binding by meaning: logic's `similar` call and the agent's `data_similar` */
                const similarity = new RecordSimilarity(index, owners);
                embeddings = { index, similarity };
                index.start(options.embedEveryMs);
                return {
                    apps: (userId, query) => search.apps(userId, query),
                    tools: (userId, workspaceId, parts) => [...search.tools(userId, workspaceId), similarTool(similarity, userId, workspaceId, parts)],
                    procedures: (workspaceId, parts) => ({ [SIMILAR_PROCEDURE]: similarProcedure(similarity, workspaceId, parts) }),
                    catalogMeanings: new CatalogEmbeddings(db, embedder),
                    stop: () => index.stop()
                };
            }
        }),
        components: componentLibrary(),
        ...(options.agentBrowsers !== undefined && { agentBrowsers: options.agentBrowsers })
    };
}

export interface PgEdgeOptions extends Omit<EdgeOptions, 'backend'>, Omit<PgEdgeBackendOptions, 'report' | 'agentBrowsers'> {
    /** The database, migrated (`migrate(db, ALL_MIGRATIONS)`); the server does not close it */
    readonly database: Database;
}

export interface RunningPgEdge extends RunningEdge {
    /** The database the server was given */
    readonly database: Database;
    /** The embedding index of search; absent without an embedder */
    readonly index: EmbeddingIndex | undefined;
    /** The records of a data binding by meaning; absent without an embedder */
    readonly similarity: RecordSimilarity | undefined;
}

/** Starts the browser edge over a Postgres database (`pgEdgeBackend`) */
export async function startPgEdge(options: PgEdgeOptions): Promise<RunningPgEdge> {
    const { database, embedder, embedEveryMs, ...edge } = options;
    // The agent's own Chromium only when it has one and no test gives it a browser
    const agentBrowsers = options.agentBrowser === true && options.browser === undefined ? chromiumAgentBrowsers() : undefined;
    const backend = pgEdgeBackend(database, {
        ...(embedder !== undefined && { embedder }),
        ...(embedEveryMs !== undefined && { embedEveryMs }),
        ...(agentBrowsers !== undefined && { agentBrowsers }),
        report: (message, fields) => options.report.info(message, fields)
    });
    try {
        return { ...(await startEdge({ ...edge, backend })), database, index: backend.embeddings?.index, similarity: backend.embeddings?.similarity };
    } catch (error) {
        // A start that failed leaves no browser or embedding worker running
        await backend.embeddings?.index.stop().catch(() => undefined);
        await agentBrowsers?.close().catch(() => undefined);
        throw error;
    }
}
