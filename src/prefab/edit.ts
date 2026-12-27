/**
 * prefab/edit.ts — change one property in a Unity asset and touch nothing else.
 *
 * WHY THE EDIT IS BYTE-LEVEL. The alternative — parse to a model, write the model back — loses every key
 * the parser did not think of, and turns a one-value change into a whole-file diff that no reviewer can
 * read and that Unity's own merge tool cannot resolve. So the parse is used only to LOCATE the value, and
 * the write replaces exactly the lines that value occupied. A prefab edited here differs from the
 * original in one line, which is also the proof that nothing else moved.
 *
 * ASSETS ARE NAMED, NOT HEXED. `asset=Hero_SkeletonData.asset` is how a person thinks about a
 * wiring change; `guid: 3d9f…` is how the file stores it. The name is resolved by searching the project,
 * and AMBIGUITY IS REFUSED: two files with that name are two different wirings, and picking one would
 * produce a change that looks applied and points somewhere nobody chose.
 *
 * THE fileID AND type ARE PRESERVED, NOT INVENTED. A reference is three fields, and only the guid names
 * the file; `fileID` selects which object INSIDE it (a font's material is a different id from the font)
 * and `type` is Unity's source flag. Swapping only the guid keeps a working reference working. They are
 * derived from the extension only when there was no reference there before — and the result says which
 * rule was used, because that is the part a reader would otherwise have to diff Unity's behaviour to learn.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { at, entry, parseRef, parseUnityYaml, type YDocument, type YValue } from './yaml.js';
import { findAssetByName, relToRoot, resolveGuids, type AssetRef } from './refs.js';
import { buildUnifiedDiff } from '../tools/lib.js';
import { gateWrite } from '../entangle/index.js';
import { ensureToolRuntime } from '../tool-wiring.js';
import { declaredType, wrongType } from './types.js';
import { log } from '../log.js';

// Imports a tool module directly, so it wires the tool runtime itself rather than depending on whoever
// happened to load the registry first. Idempotent.
ensureToolRuntime();

const GAME_OBJECT = 1;
const TRANSFORMS = new Set([4, 224]);

/** What a new reference looks like when there was nothing there to copy. Unity's own main-object ids. */
const MAIN_OBJECT: Record<string, { fileId: string; type: number }> = {
  '.cs': { fileId: '11500000', type: 3 },
  '.asset': { fileId: '11400000', type: 2 },
  '.prefab': { fileId: '100100000', type: 3 },
  '.unity': { fileId: '102900000', type: 3 },
  '.mat': { fileId: '2100000', type: 2 },
  '.anim': { fileId: '7400000', type: 2 },
  '.controller': { fileId: '9100000', type: 2 },
  '.png': { fileId: '2800000', type: 3 },
  '.jpg': { fileId: '2800000', type: 3 },
  '.ttf': { fileId: '12800000', type: 3 },
  '.otf': { fileId: '12800000', type: 3 },
  '.shader': { fileId: '4800000', type: 3 },
  '.wav': { fileId: '8300000', type: 3 },
  '.ogg': { fileId: '8300000', type: 3 },
};

export interface EditRequest {
  /** Absolute path to the `.prefab`, `.unity` or `.asset`. */
  file: string;
  root: string;
  /** `Progress/Slot0`, or a unique GameObject name. Omit for a single-document `.asset`. */
  object?: string;
  /** A component class name (`SkeletonGraphic`, `RectTransform`) or `#<fileID>` from an inspect. */
  component?: string;
  /** `m_SkeletonDataAsset`, `freeze`, `m_Pivot.x`. */
  property: string;
  /** The new scalar, as it should read in the file. */
  value?: string;
  /**
   * SHOW THE DIFF AND WRITE NOTHING.
   *
   * Asked for twice in one report — *"No dry-run/preview. You commit blind"* — and the reason it is
   * cheap is that this function already computes the whole file before writing it. The preview is the
   * real edit, stopped one line short of `writeFileSync`, so what it shows cannot drift from what a
   * write would do: there is no second code path to keep honest.
   */
  dryRun?: boolean;
  /** An asset FILE NAME to point this property at. Mutually exclusive with `value`. */
  asset?: string;
  /** `Panel/CloseButton/Button`: a component, or a GameObject, in this same file. */
  to?: string;
}

export type EditResult =
  | { ok: true; diff: string; rule: string; target: string; dryRun?: boolean }
  | { ok: false; error: string };

const extOf = (p: string): string => {
  const b = basename(p);
  const dot = b.lastIndexOf('.');
  return dot <= 0 ? '' : b.slice(dot).toLowerCase();
};

interface Located {
  doc: YDocument;
  label: string;
}

/** Every GameObject in the file with its hierarchy path — the address an operator can name. */
function objectPaths(docs: YDocument[]): Map<string, YDocument[]> {
  const byId = new Map(docs.map((d) => [d.fileId, d]));
  const transformOf = new Map<string, YDocument>();
  const goOfTransform = new Map<string, string>();
  for (const doc of docs) {
    if (!TRANSFORMS.has(doc.classId)) continue;
    const go = parseRef(entry(doc.body, 'm_GameObject')?.raw ?? '')?.fileId;
    if (!go) continue;
    transformOf.set(go, doc);
    goOfTransform.set(doc.fileId, go);
  }
  const pathOf = new Map<string, string>();
  const resolve = (goId: string, guard: Set<string>): string => {
    const cached = pathOf.get(goId);
    if (cached !== undefined) return cached;
    if (guard.has(goId)) return '';
    guard.add(goId);
    const doc = byId.get(goId);
    const name = doc ? entry(doc.body, 'm_Name')?.raw ?? '' : '';
    const father = parseRef(entry(transformOf.get(goId)?.body ?? [], 'm_Father')?.raw ?? '')?.fileId ?? '0';
    const parentGo = father !== '0' ? goOfTransform.get(father) : undefined;
    const full = parentGo ? `${resolve(parentGo, guard)}/${name}` : name;
    pathOf.set(goId, full);
    return full;
  };
  const out = new Map<string, YDocument[]>();
  for (const doc of docs) {
    if (doc.classId !== GAME_OBJECT || doc.stripped) continue;
    const path = resolve(doc.fileId, new Set());
    const list = out.get(path) ?? [];
    list.push(doc);
    out.set(path, list);
  }
  return out;
}

const componentIdsOf = (go: YDocument): string[] => {
  const comps = entry(go.body, 'm_Component');
  if (!comps) return [];
  return comps.children
    .map((c) => parseRef(entry(c.value.children, 'component')?.raw ?? c.value.raw)?.fileId)
    .filter((id): id is string => Boolean(id) && id !== '0');
};

/**
 * The document a request names.
 *
 * A `.asset` usually has one document and needs no object or component at all; a prefab needs both, and
 * both may be ambiguous. Every ambiguity is answered with the candidates rather than a choice: the whole
 * point of naming a component by class is that the operator sees what they hit.
 */
async function locate(req: EditRequest, docs: YDocument[]): Promise<Located | { error: string }> {
  const byId = new Map(docs.map((d) => [d.fileId, d]));

  if (req.component?.startsWith('#')) {
    const doc = byId.get(req.component.slice(1));
    return doc ? { doc, label: `${doc.typeName} ${req.component}` } : { error: `no document with fileID ${req.component.slice(1)}` };
  }

  const real = docs.filter((d) => !d.stripped);
  if (!req.object) {
    const candidates = real.filter((d) => d.classId !== GAME_OBJECT && !TRANSFORMS.has(d.classId));
    if (!req.component && candidates.length === 1) return { doc: candidates[0], label: candidates[0].typeName };
    if (!req.component) {
      return { error: `this file has ${candidates.length} documents — name the component: ${candidates.map((d) => d.typeName).slice(0, 8).join(', ')}` };
    }
  }

  let pool: YDocument[] = [];
  let where = '';
  if (req.object) {
    const paths = objectPaths(real);
    let hits = paths.get(req.object) ?? [];
    if (hits.length === 0) {
      // A bare name is accepted when it is unique — an operator reading a tree should not have to type
      // the whole path, but two objects called "Icon" must not silently resolve to the first one.
      const byName = [...paths.entries()].filter(([p]) => p === req.object || p.endsWith(`/${req.object}`));
      if (byName.length === 0) {
        const known = [...paths.keys()].filter(Boolean);
        /**
         * AN EMPTY LIST IS NOT AN ANSWER, AND HERE IT HAD A SPECIFIC CAUSE.
         *
         * A prefab variant can be a SINGLE `!u!1001 PrefabInstance` document and nothing else: it
         * declares no GameObjects of its own, and every node a reader sees in the tree belongs to the
         * prefab it instances. `objectPaths` therefore returns nothing, and the refusal used to end
         * with "Known paths include:" and stop — an empty list, from which no next move follows.
         *
         * Measured: a model tried three hierarchy paths against
         * `ToastTournamentCancelled.prefab` (one document, class 1001), burned four calls, got zero
         * writes, and its report could only guess at why. The file cannot be edited by object path
         * BY CONSTRUCTION — the objects are in the nested prefab, and only the overrides live here —
         * and saying that is the whole difference between a dead end and a next step.
         */
        if (known.length === 0) {
          const instance = real.find((d) => d.classId === 1001);
          if (instance) {
            const source = parseRef(entry(instance.body, 'm_SourcePrefab')?.raw ?? '')?.guid;
            // `m_Modifications` is NESTED under `m_Modification`, not a top-level key — read at the
            // top level it is always absent, and the refusal then confidently reported "0 override(s)"
            // about a file the inspector had just said carried 23. A number that is wrong is worse
            // than no number: it is the one part of the message a reader would act on.
            const mod = entry(instance.body, 'm_Modification');
            const overrides = (entry(mod?.children ?? [], 'm_Modifications')?.children ?? []).length;
            return {
              error: `this file declares NO GameObjects of its own — it is a single PrefabInstance`
                + `${source ? ` of the prefab with guid ${source}` : ''}, carrying ${overrides} override(s). `
                + 'The objects you saw in the tree belong to the prefab it instances, so no object path '
                + 'in this file can resolve. Edit the SOURCE prefab to change an object, or change an '
                + 'override here by naming the property alone (no object=).',
            };
          }
          return { error: `no GameObject at "${req.object}", and this file declares none at all.` };
        }
        return { error: `no GameObject at "${req.object}". Known paths include: ${known.slice(0, 10).join(', ')}` };
      }
      if (byName.length > 1) {
        return { error: `"${req.object}" matches ${byName.length} objects: ${byName.map(([p]) => p).slice(0, 8).join(', ')} — give the full path` };
      }
      hits = byName[0][1];
      where = byName[0][0];
    } else where = req.object;
    if (hits.length > 1) {
      // AN ERROR MUST NOT ASK FOR A VALUE IT WITHHOLDS. This said "use #<fileID>" and stopped, so the
      // only way forward was to go and run prefab_inspect for numbers this function was holding at
      // the time it refused. Exactly the dead end the ambiguous-ASSET message had, reported as
      // *"tells you the syntax but not HOW to get the fileID"*. The ids go in the message.
      return { error: `"${req.object}" names ${hits.length} GameObjects in this file. Say which by `
        + `passing one of these as object=:\n  ${hits.map((d) => `#${d.fileId}`).join('\n  ')}` };
    }
    pool = componentIdsOf(hits[0]).map((id) => byId.get(id)).filter((d): d is YDocument => Boolean(d));
  } else {
    pool = real.filter((d) => d.classId !== GAME_OBJECT);
  }

  if (!req.component) {
    return { error: `name the component. On ${where || 'this file'}: ${pool.map((d) => d.typeName).join(', ')}` };
  }

  // A MonoBehaviour answers to its SCRIPT's name, which is the only name a person sees in the Inspector.
  const scriptGuids = new Map<string, string>();
  for (const doc of pool) {
    const g = parseRef(entry(doc.body, 'm_Script')?.raw ?? '')?.guid;
    if (g) scriptGuids.set(doc.fileId, g);
  }
  const resolved = scriptGuids.size ? await resolveGuids(req.root, scriptGuids.values()) : new Map<string, AssetRef>();
  const nameOf = (doc: YDocument): string => {
    const g = scriptGuids.get(doc.fileId);
    const script = g ? resolved.get(g) : undefined;
    return script ? script.name.replace(/\.cs$/, '') : doc.typeName;
  };

  const wanted = req.component.toLowerCase();
  const matches = pool.filter((d) => nameOf(d).toLowerCase() === wanted || d.typeName.toLowerCase() === wanted);
  if (matches.length === 0) {
    return { error: `no component "${req.component}" on ${where || 'this file'} — it has: ${pool.map(nameOf).join(', ')}` };
  }
  if (matches.length > 1) {
    return { error: `${matches.length} components named "${req.component}" on ${where || 'this file'} — use #<fileID>: ${matches.map((d) => `#${d.fileId}`).join(', ')}` };
  }
  return { doc: matches[0], label: `${nameOf(matches[0])} on ${where || basename(req.file)}` };
}

/** The replacement text for a reference property, and the rule that produced it. */
async function refText(req: EditRequest, existing: YValue | null): Promise<{ text: string; rule: string } | { error: string }> {
  const found = await findAssetByName(req.root, req.asset!);
  if (found.matches.length === 0) {
    return { error: req.asset!.includes('/')
      ? `no asset at "${req.asset}" — that path does not exist under the project, or it has no .meta beside it`
      : `no asset named "${req.asset}" under ${relToRoot(req.root, req.root)}` };
  }
  if (found.matches.length > 1) {
    // "Its full name" used to mean the basename this already tried. Say PATH, because a path now
    // resolves — see findAssetByName. A guid works too, for a caller holding one from prefab_inspect.
    return { error: `"${req.asset}" matches ${found.matches.length} files. Pass one of these PATHS `
      + `exactly (or the asset's 32-character guid):\n  ${found.matches.map((m) => m.path).join('\n  ')}` };
  }
  const target = found.matches[0];
  if (join(req.root, target.path) === req.file) {
    return { error: `"${req.asset}" is the file being edited, so this would point at the prefab as a whole. For something inside it pass to=<hierarchy path>/<component>` };
  }
  const old = existing ? parseRef(existing.raw) : null;

  if (old?.guid && old.type !== undefined) {
    const oldRef = (await resolveGuids(req.root, [old.guid])).get(old.guid);
    /**
     * THE CLASS MUST MATCH, not merely the extension.
     *
     * Both a TMP font and a game-config ScriptableObject are `.asset` files, so an extension check
     * accepted `asset=GameConfig.asset` into `m_fontAsset` and reported success — the exact
     * mis-wiring this tool exists to fix, produced by the tool. Unity would then read that field as null
     * and the text would silently render with no font.
     *
     * A field typed as a base class is the case this refuses wrongly, so the refusal names the way
     * through: `value=` writes a literal reference for an operator who knows what they are doing.
     */
    if (oldRef && oldRef.type !== target.type) {
      return {
        error: `${req.property} currently holds a ${oldRef.type} (${oldRef.name}) and "${target.name}" is a ${target.type}`
          + ` — Unity would read that field as null. If the field really accepts it, write the reference yourself with`
          + ` value={fileID: ${old.fileId}, guid: ${target.guid}, type: ${old.type}}`,
      };
    }
    // Same kind of asset: the existing fileID and type are already correct for it, and inventing new ones
    // is how a working reference becomes a broken one.
    if (oldRef && extOf(oldRef.path) === extOf(target.path)) {
      return {
        text: `{fileID: ${old.fileId}, guid: ${target.guid}, type: ${old.type}}`,
        rule: `kept fileID ${old.fileId} and type ${old.type} from the reference already there`,
      };
    }
  }
  const main = MAIN_OBJECT[extOf(target.path)];
  if (!main) return { error: `${target.name}: no known main-object id for a ${extOf(target.path) || 'file with no extension'} — set it with value= if you know the reference` };
  return {
    text: `{fileID: ${main.fileId}, guid: ${target.guid}, type: ${main.type}}`,
    rule: `new reference to a ${extOf(target.path)} main object (fileID ${main.fileId}, type ${main.type})`,
  };
}

/** A reference inside the file: only an id, so what it points at is checked against the script's own field. */
async function localText(req: EditRequest, owner: YDocument, existing: YValue, docs: YDocument[]): Promise<{ text: string; rule: string } | { error: string }> {
  if (!parseRef(existing.raw)) return { error: `${req.property} holds ${existing.raw || 'nothing'}, which is not a reference` };
  const paths = objectPaths(docs);
  const asObject = paths.get(req.to!) ?? [];
  let id: string;
  let type: string;
  if (asObject.length > 1) return { error: `"${req.to}" names ${asObject.length} GameObjects in this file — use value={fileID: <id>} with the one you mean: ${asObject.map((d) => d.fileId).join(', ')}` };
  if (asObject.length === 1) [id, type] = [asObject[0].fileId, 'GameObject'];
  else {
    const cut = req.to!.lastIndexOf('/');
    if (cut < 1) return { error: `no GameObject at "${req.to}". Pass to=<hierarchy path>/<component>. Paths: ${[...paths.keys()].slice(0, 10).join(', ')}` };
    const hit = await locate({ ...req, object: req.to!.slice(0, cut), component: req.to!.slice(cut + 1) }, docs);
    if ('error' in hit) return { error: hit.error };
    [id, type] = [hit.doc.fileId, hit.label.split(' ')[0]];
  }
  const guid = parseRef(entry(owner.body, 'm_Script')?.raw ?? '')?.guid;
  const script = guid ? (await resolveGuids(req.root, [guid])).get(guid) : undefined;
  if (script?.path && existsSync(join(req.root, script.path))) {
    const wrong = wrongType(declaredType(readFileSync(join(req.root, script.path), 'utf-8'), req.property), type);
    if (wrong) return { error: `${req.to} is ${type}. ${wrong}` };
  }
  return { text: `{fileID: ${id}}`, rule: `reference to ${type} in this file` };
}

/**
 * Set one property. Nothing structural: no components added, no objects created, no hierarchy moved.
 *
 * The value's own line span is what gets replaced, so a reference that Unity had wrapped across two lines
 * collapses to one — which is a form Unity writes itself and reads back identically.
 */
export async function setPrefabProperty(req: EditRequest): Promise<EditResult> {
  if (!existsSync(req.file)) return { ok: false, error: `file not found: ${req.file}` };
  const given = [req.value, req.asset, req.to].filter((v) => v !== undefined).length;
  if (given > 1) return { ok: false, error: 'pass value=, asset= or to=, not both — each is a different way to fill the field' };
  if (given === 0) return { ok: false, error: 'nothing to set: pass value=<scalar>, asset=<file name> or to=<object in this file>' };

  const before = readFileSync(req.file, 'utf-8');
  const file = parseUnityYaml(req.file, before);
  const located = await locate(req, file.documents);
  if ('error' in located) return { ok: false, error: located.error };

  let value = at(located.doc.body, req.property);
  /**
   * A VECTOR FIELD IS ONE FLOW MAP, and `m_Pivot.x` addresses inside it.
   *
   * `m_Pivot: {x: 0.5, y: 0.5}` is the single most common thing anyone edits in a prefab, and it has no
   * child nodes to find — the whole vector is one value. So the leaf is rewritten inside that text and the
   * flow map is replaced as a unit, which is also how Unity writes it back.
   */
  let flowField = '';
  if (!value && req.property.includes('.')) {
    const cut = req.property.lastIndexOf('.');
    const parent = at(located.doc.body, req.property.slice(0, cut));
    const leaf = req.property.slice(cut + 1);
    if (parent?.kind === 'flow' && new RegExp(`[{,]\\s*${leaf}\\s*:`).test(parent.raw)) {
      if (req.value === undefined) {
        return { ok: false, error: `"${req.property}" is a field inside ${req.property.slice(0, cut)} — a reference cannot go there; pass value=` };
      }
      const rewrittenFlow = parent.raw.replace(
        new RegExp(`([{,]\\s*${leaf}\\s*:\\s*)([^,}]*)`),
        (_m, head: string) => `${head}${req.value}`,
      );
      if (rewrittenFlow === parent.raw) {
        return { ok: false, error: `could not place ${leaf} inside ${parent.raw}` };
      }
      value = { ...parent, raw: parent.raw };
      const lines0 = before.split('\n');
      const head0 = lines0[parent.line - 1].slice(0, parent.column);
      // Same rule as the scalar path below: carry the line's own ending across the rewrite.
      const eol0 = lines0[parent.endLine - 1].endsWith('\r') ? '\r' : '';
      const after0 = [...lines0.slice(0, parent.line - 1), `${head0}${rewrittenFlow}${eol0}`, ...lines0.slice(parent.endLine)].join('\n');
      const stop0 = await gateWrite(req.file, after0);
      if (stop0) return { ok: false, error: stop0 };
      if (req.dryRun) return { ok: true, dryRun: true, diff: buildUnifiedDiff(relToRoot(req.root, req.file), before, after0), target: located.label, rule: 'field inside a flow map' };
      writeFileSync(req.file, after0, 'utf-8');
      log('INFO', 'prefab_property_set', {
        file: relToRoot(req.root, req.file), target: located.label, property: req.property, rule: 'field inside a flow map',
      });
      return {
        ok: true,
        diff: buildUnifiedDiff(relToRoot(req.root, req.file), before, after0),
        rule: `rewrote ${leaf} inside ${req.property.slice(0, cut)}`,
        target: located.label,
      };
    }
    void flowField;
  }
  if (!value) {
    const keys = located.doc.body.map((e) => e.key);
    return {
      ok: false,
      error: `${located.label} has no property "${req.property}". It has: ${keys.slice(0, 24).join(', ')}${keys.length > 24 ? `, +${keys.length - 24} more` : ''}`,
    };
  }
  /**
   * A CONTAINER IS REFUSED WITH WHAT IS ACTUALLY ADDRESSABLE IN IT, per kind.
   *
   * The old message said `name a leaf inside it (e.g. <property>.x)` for a map AND for a list, and
   * `.x` is the FLOW-MAP form — the one that works on `m_Pivot`. Pointed at a list it is advice that
   * cannot succeed: reported verbatim, a reader tried `_scriptableObjectInstallers[1]` and then
   * `_scriptableObjectInstallers.x`, had both refused, and was left guessing "the actual leaf naming
   * convention for a list element", which does not exist. A refusal that suggests a syntax the tool
   * does not implement costs more than one that says plainly what it cannot do.
   */
  if (value.kind === 'map') {
    const keys = value.children.map((c) => c.key).filter(Boolean);
    return {
      ok: false,
      error: `"${req.property}" is a map, not a single value — name one of its keys: `
        + `${keys.slice(0, 16).map((k) => `${req.property}.${k}`).join(', ')}`
        + `${keys.length > 16 ? `, +${keys.length - 16} more` : ''}`,
    };
  }
  if (value.kind === 'seq') {
    const items = value.children.map((c) => (c.value.raw || '(nested)').trim());
    return {
      ok: false,
      error: `"${req.property}" is a LIST of ${items.length} item(s), and this tool writes single `
        + `values — it has no index syntax and cannot add or remove entries. Its items are: `
        + `${items.slice(0, 8).join(' · ')}${items.length > 8 ? ` · +${items.length - 8} more` : ''}. `
        + `To change the list itself, edit the YAML with str_replace after reading the lines `
        + `prefab_inspect reports for it.`,
    };
  }

  /**
   * A FLOW MAP IS NOT A SCALAR, AND WRITING ONE OVER THE OTHER CORRUPTS THE ASSET SILENTLY.
   *
   * `kind === 'map'` above catches the BLOCK form. The flow form — `{r: 1, g: 1, b: 1, a: 1}`, which
   * is how Unity writes every colour, vector and rect — is `kind: 'flow'`, and it fell through to the
   * scalar path and was overwritten wholesale. Found in a real working tree after a model tested the
   * tool on `HiddenInputField.prefab`:
   *
   *     -  m_Color: {r: 1, g: 1, b: 1, a: 1}
   *     +  m_Color: 0.5, 0.5, 0.5, 1
   *
   * That is not a Color any more; Unity cannot read it. The tool reported success, printed a clean
   * one-line diff, and the model's own report described the edit as having worked. Nothing anywhere
   * said otherwise — which is the whole problem, because a corrupted prefab surfaces as a broken
   * scene days later with no trail back to this.
   *
   * A value that is ITSELF a flow map is allowed through: replacing `{r: 1, g: 1}` with
   * `{r: 0.5, g: 0.5}` is a legitimate whole-map rewrite. Anything else names the fields instead —
   * which is the syntax the dotted path already supports and this message now points at.
   */
  if (req.value !== undefined && value.kind === 'flow' && /^\{/.test(value.raw.trim())) {
    // ASSET WRITES ARE EXEMPT, AND THE GATE CAUGHT ME OVER-REACHING. A reference is `{fileID: …,
    // guid: …, type: 2}` — itself a flow map, built by `refText` rather than typed by the caller —
    // so the first version of this guard refused every reference swap the tool exists to make. The
    // rule is about a SCALAR being written over a map, which is `req.value`, and nothing else.
    const written = (req.value ?? '').trim();
    if (!/^\{.*\}$/.test(written)) {
      const fields = [...value.raw.matchAll(/([A-Za-z_][\w]*)\s*:/g)].map((m) => m[1]);
      return {
        ok: false,
        error: `"${req.property}" is ${value.raw.trim()} — a map written inline, not a single value. `
          + `Writing "${written}" over it would leave the asset unreadable by Unity.\n`
          + (fields.length
            ? `Set one field: ${fields.slice(0, 8).map((f) => `${req.property}.${f}`).join(', ')}`
            : 'Set one field with the dotted form')
          + `, or pass the whole map in braces, e.g. value={${fields.slice(0, 2).map((f) => `${f}: 0`).join(', ')}${fields.length > 2 ? ', …' : ''}}.`,
      };
    }
  }

  let replacement: string;
  let rule: string;
  if (req.asset !== undefined || req.to !== undefined) {
    const built = req.to !== undefined ? await localText(req, located.doc, value, file.documents) : await refText(req, value);
    if ('error' in built) return { ok: false, error: built.error };
    replacement = built.text;
    rule = built.rule;
  } else {
    replacement = req.value!;
    rule = 'scalar written as given';
  }

  const lines = before.split('\n');
  const first = value.line - 1;
  const head = lines[first].slice(0, value.column);
  // The old value carried this line's ending; the new one has to carry it too, or a single edit turns
  // one line of a CRLF file into LF and the diff shows a change nobody asked for.
  const eol = lines[value.endLine - 1].endsWith('\r') ? '\r' : '';
  const rewritten = [...lines.slice(0, first), `${head}${replacement}${eol}`, ...lines.slice(value.endLine)];
  const after = rewritten.join('\n');
  if (after === before) return { ok: false, error: `${req.property} already reads ${replacement} — nothing to change` };

  // The same gate write_file and str_replace answer to. A prefab declares no code surface, so this is a
  // no-op today; going around it would be the kind of second door that stops being a no-op quietly.
  const stop = await gateWrite(req.file, after);
  if (stop) return { ok: false, error: stop };

  if (req.dryRun) return { ok: true, dryRun: true, diff: buildUnifiedDiff(relToRoot(req.root, req.file), before, after), target: located.label, rule };
  writeFileSync(req.file, after, 'utf-8');
  log('INFO', 'prefab_property_set', {
    file: relToRoot(req.root, req.file), target: located.label, property: req.property, rule,
  });
  return {
    ok: true,
    diff: buildUnifiedDiff(relToRoot(req.root, req.file), before, after),
    rule,
    target: located.label,
  };
}

/** Where the project root is, for a file the caller only knows by path. */
export function projectRootFor(abs: string): string {
  let dir = abs;
  // To the top of the disk: a limit of ten levels lost the project for a deeply nested prefab.
  for (;;) {
    const up = join(dir, '..');
    if (existsSync(join(dir, 'Assets')) && existsSync(join(dir, 'ProjectSettings'))) return dir;
    if (up === dir) break;
    dir = up;
  }
  return '';
}
