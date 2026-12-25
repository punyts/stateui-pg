/**
 * Renames component properties in every stored node tree, so a default a theme sets once reaches every component that
 * shares the name (docs/design/theme-presentation.md, "Names made one"). A node is an object with a `component`; its
 * renamed keys keep their place, a link (`<-name`) is renamed and keeps its path, and its `suggested` is renamed too. A
 * presentation's `components` defaults are renamed by the same table. Part state, the parts' read model and the released
 * bodies are rewritten; a release whose content changed takes the hash of its new content, and every place that named
 * the old hash (a stamp, a link) names the new one. Records (`data`) are left as they are
 */
import { partContent, partHash } from '@punyts/statenet/stateui';
import { PgStateStore } from '@punyts/statenet-pg';

const literal = (map) => (value) => (Object.hasOwn(map, String(value)) && typeof value !== 'object' ? map[String(value)] : value);
const bordered = ['variant', literal({ true: 'outline', false: 'ghost' })];

/** Per component, each old property: its new name and how a literal value becomes the new one */
export const RENAMES = {
    nav: { appearance: ['indicator'] },
    tabs: { appearance: ['indicator'] },
    toolbar: { align: ['justify'] },
    panel: { bordered },
    accordion: { bordered },
    slideView: { bordered },
    sheet: { gridlines: ['rules', literal({ true: 'grid', false: 'none' })] },
    spinner: { look: ['shape'] },
    segmented: { iconOnly: ['iconPosition', literal({ true: 'only', false: 'start' })] },
    editableText: { level: ['textRole'] },
    paintField: { width: ['canvasWidth'], height: ['canvasHeight'] },
    link: { plain: ['underline', literal({ true: 'hover', false: 'always' })] },
    descriptionList: { orientation: ['titlePosition', literal({ horizontal: 'left', vertical: 'top' })] },
    radioField: { appearance: ['appearance', literal({ list: 'plain' })] }
};

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The properties of one component renamed, keys in their places; the same object when nothing changed */
function renamed(component, properties) {
    const rules = RENAMES[component];
    if (rules === undefined) return properties;
    let changed = false;
    const out = {};
    for (const [key, value] of Object.entries(properties)) {
        const link = key.startsWith('<-');
        const rule = rules[link ? key.slice(2) : key];
        if (rule === undefined) {
            out[key] = value;
            continue;
        }
        const [name, map] = rule;
        const next = link || map === undefined ? value : map(value);
        const nextKey = link ? `<-${name}` : name;
        if (nextKey !== key || next !== value) changed = true;
        out[nextKey] = next;
    }
    return changed ? out : properties;
}

/** A value with every node's and every presentation's properties renamed; the same value when nothing changed */
export function renameProperties(value) {
    if (Array.isArray(value)) {
        const items = value.map(renameProperties);
        return items.some((item, index) => item !== value[index]) ? items : value;
    }
    if (!isObject(value)) return value;
    let changed = false;
    const out = {};
    for (const [key, child] of Object.entries(value)) {
        out[key] = renameProperties(child);
        if (out[key] !== child) changed = true;
    }
    let result = changed ? out : value;
    if (typeof result['component'] === 'string') {
        result = renamed(result['component'], result);
        if (isObject(result['suggested'])) {
            const suggested = renamed(result['component'], result['suggested']);
            if (suggested !== result['suggested']) result = { ...result, suggested };
        }
    }
    // A presentation's defaults per component (a theme's `presentation`, a facet part, its `narrow`)
    if (isObject(result['components']) && (isObject(result['shared']) || isObject(result['narrow']) || isObject(result['tokens']))) {
        const components = {};
        let moved = false;
        for (const [component, defaults] of Object.entries(result['components'])) {
            components[component] = isObject(defaults) ? renamed(component, defaults) : defaults;
            if (components[component] !== defaults) moved = true;
        }
        if (moved) result = { ...result, components };
    }
    return result;
}

/** A value with each old hash the map holds replaced by the new one */
function rehashed(value, hashes) {
    if (hashes.size === 0) return value;
    if (typeof value === 'string') return hashes.get(value) ?? value;
    if (Array.isArray(value)) {
        const items = value.map((item) => rehashed(item, hashes));
        return items.some((item, index) => item !== value[index]) ? items : value;
    }
    if (!isObject(value)) return value;
    let changed = false;
    const out = {};
    for (const [key, child] of Object.entries(value)) {
        out[key] = rehashed(child, hashes);
        if (out[key] !== child) changed = true;
    }
    return changed ? out : value;
}

/** A part body with its `@version` stamp naming the hash of its content, when the stamp named it before the rename */
function restamped(kind, before, after) {
    const stamp = after['@version'];
    if (!isObject(stamp) || typeof stamp['hash'] !== 'string') return after;
    const base = typeof stamp['base'] === 'string' ? stamp['base'] : undefined;
    if (partHash(kind, partContent(before), base) !== stamp['hash']) return after;
    const hash = partHash(kind, partContent(after), base);
    return hash === stamp['hash'] ? after : { ...after, '@version': { ...stamp, hash } };
}

export async function up(client) {
    // Releases first, so the parts and the state name their new hashes
    const hashes = new Map();
    const releases = (await client.query('SELECT workspace_id, kind, id, version, hash, base, body FROM part_release ORDER BY released_at')).rows;
    for (const row of releases) {
        const base = row.base ?? undefined;
        const body = rehashed(renameProperties(row.body), hashes);
        if (body === row.body) continue;
        const hash = partHash(row.kind, partContent(body), base);
        if (hash !== row.hash) hashes.set(row.hash, hash);
        await client.query('UPDATE part_release SET body = $5, hash = $6 WHERE workspace_id = $1 AND kind = $2 AND id = $3 AND version = $4', [row.workspace_id, row.kind, row.id, row.version, JSON.stringify(body), hash]);
    }

    // The parts' read model
    const parts = (await client.query('SELECT workspace_id, kind, id, body FROM part')).rows;
    for (const row of parts) {
        const body = restamped(row.kind, row.body, rehashed(renameProperties(row.body), hashes));
        if (body === row.body) continue;
        await client.query('UPDATE part SET body = $4 WHERE workspace_id = $1 AND kind = $2 AND id = $3', [row.workspace_id, row.kind, row.id, JSON.stringify(body)]);
    }

    // The state: each top-level key of a namespace is a row; a changed one is written through the store, which moves the
    // namespace's revision and logs the change, so a client that holds the old state reads the new one
    const store = new PgStateStore();
    const addresses = (await client.query("SELECT DISTINCT workspace_id, address FROM state_node WHERE kind = 'value' AND parent = '' AND path <> 'data'")).rows;
    for (const { workspace_id: workspaceId, address } of addresses) {
        const rows = (await client.query("SELECT path, value FROM state_node WHERE address = $1 AND parent = '' AND kind = 'value' AND path <> 'data' ORDER BY position", [address])).rows;
        const before = Object.fromEntries(rows.map((row) => [row.path, row.value]));
        const header = before['@part'];
        let after = {};
        let changed = false;
        for (const [path, value] of Object.entries(before)) {
            after[path] = rehashed(renameProperties(value), hashes);
            if (after[path] !== value) changed = true;
        }
        if (!changed) continue;
        if (isObject(header) && typeof header['kind'] === 'string' && header['kind'] !== 'data') {
            const { '@part': _before, ...beforeBody } = before;
            const { '@part': _after, ...afterBody } = after;
            const stamped = restamped(header['kind'], beforeBody, afterBody);
            after = { '@part': header, ...stamped };
        }
        for (const [path, value] of Object.entries(after)) {
            if (value === before[path] || !isObject(value)) continue;
            await store.write(client, { workspaceId, address }, path, value, { actor: 'migration' });
        }
    }
}
