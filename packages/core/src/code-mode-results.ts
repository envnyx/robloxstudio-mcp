// Result shapes that `studio.<tool>()` resolves to in Code Mode, for the
// script, upload and Creator Store search tools. `search` renders them into
// the TypeScript signatures it returns, so the model can read result fields
// without guessing. They are hints only: nothing validates a result against
// them, and a failed call throws instead of resolving.
//
// Sources: studio-plugin/src/modules/handlers/ScriptHandlers.ts,
// studio-plugin/src/modules/ScriptSearch.ts and ScriptReplace.ts, and the
// server projections in packages/core/src/tools/index.ts (getScriptSource,
// searchAssets, getAssetDetails, uploadAsset) and opencloud-client.ts.

type Schema = Record<string, unknown>;

const str = (description?: string): Schema => ({ type: 'string', ...(description ? { description } : {}) });
const num = (description?: string): Schema => ({ type: 'number', ...(description ? { description } : {}) });
const bool = (description?: string): Schema => ({ type: 'boolean', ...(description ? { description } : {}) });
const constant = (value: unknown): Schema => ({ const: value });
const list = (items: Schema): Schema => ({ type: 'array', items });
const obj = (properties: Record<string, Schema>, required: string[] = Object.keys(properties)): Schema => ({
  type: 'object',
  properties,
  required,
});

const REVISION = str('Revision of the script after this call; pass as expected_revision on the next write');

const scriptWrite = (fields: Record<string, Schema>): Schema => obj({
  success: constant(true),
  instancePath: str(),
  ...fields,
  revision: REVISION,
  method: { enum: ['UpdateSourceAsync', 'direct'] },
  message: str(),
});

const grepMatch = obj({
  line: num(),
  column: num(),
  text: str(),
  before: list(str()),
  after: list(str()),
});

const replaceChange = obj({
  instancePath: str(),
  name: str(),
  className: str(),
  replacements: num(),
  revision: str('Revision before the change'),
  resultRevision: str('Revision after the change'),
  ambiguous: constant(true),
  diff: str('Dry run only'),
  diffTruncated: constant(true),
  status: { enum: ['applied', 'failed', 'not_attempted', 'restored', 'restore_failed'] },
}, ['instancePath', 'name', 'className', 'replacements', 'revision', 'resultRevision']);

const creatorStoreAsset = obj({
  asset: obj({
    id: num(),
    name: str(),
    description: str(),
    assetTypeId: num(),
    durationSeconds: num(),
    createTime: str(),
    updateTime: str(),
    categoryPath: str(),
  }, ['id', 'name']),
  creator: obj({ userId: num(), groupId: num(), name: str(), verified: bool() }, []),
  voting: obj({ upVotes: num(), downVotes: num(), voteCount: num(), upVotePercent: num() }, []),
  creatorStoreProduct: obj({ purchasable: bool() }, []),
}, []);

export const CODE_MODE_RESULT_SCHEMAS: Readonly<Record<string, Schema>> = {
  get_script_source: obj({
    path: str(),
    className: str(),
    lineCount: num('Lines in the whole script'),
    revision: str('Pass as expected_revision when writing this script'),
    startLine: num('Present when only part of the script was returned'),
    endLine: num(),
    enabled: constant(false),
    truncated: constant(true),
    note: str(),
    source: str('Script text, each line prefixed with its number and ": "'),
  }, ['path', 'className', 'lineCount', 'source']),
  set_script_source: scriptWrite({ oldSourceLength: num(), newSourceLength: num() }),
  edit_script_lines: {
    anyOf: [
      scriptWrite({ editCount: num() }),
      obj({
        success: constant(true),
        dryRun: constant(true),
        instancePath: str(),
        editCount: num(),
        revision: str('Current revision'),
        resultRevision: str('Revision the edit would produce'),
        diff: str(),
        diffTruncated: constant(true),
      }, ['success', 'dryRun', 'instancePath', 'editCount', 'revision', 'resultRevision', 'diff']),
    ],
  },
  insert_script_lines: scriptWrite({ insertedAfterLine: num(), linesInserted: num(), newLineCount: num() }),
  delete_script_lines: scriptWrite({
    deletedLines: obj({ startLine: num(), endLine: num() }),
    linesDeleted: num(),
    newLineCount: num(),
  }),
  grep_scripts: obj({
    results: list(obj({
      instancePath: str(),
      name: str(),
      className: str(),
      enabled: bool(),
      ambiguous: constant(true),
      matches: list(grepMatch),
    }, ['instancePath', 'name', 'className', 'matches'])),
    pattern: str(),
    totalMatches: { type: ['number', 'string'], description: 'A string like ">50" when maxResults was reached' },
    scriptsSearched: num(),
    scriptsMatched: num(),
    truncated: bool(),
  }),
  find_and_replace_in_scripts: obj({
    success: constant(true),
    dryRun: bool(),
    totalReplacements: num(),
    scriptsSearched: num(),
    scriptsMatched: num(),
    scriptsModified: num('On a dry run, the scripts an apply would modify'),
    scriptsFailed: num(),
    changes: list(replaceChange),
    revisions: { type: 'object', additionalProperties: { type: 'string' }, description: 'Dry run only; pass as expected_revisions to apply exactly this plan' },
    diffTruncated: constant(true),
  }, ['success', 'dryRun', 'totalReplacements', 'scriptsSearched', 'scriptsMatched', 'scriptsModified', 'scriptsFailed', 'changes']),
  upload_asset: obj({
    done: bool(),
    path: str('Open Cloud operation path'),
    response: obj({
      assetId: str(),
      displayName: str(),
      assetType: str(),
      revisionId: str(),
      imageId: str('Decal uploads with cookie auth: the image content ID'),
    }, ['assetId', 'displayName', 'assetType']),
    decalId: { type: ['string', 'null'], description: 'Decal uploads only' },
    imageId: { type: ['string', 'null'], description: 'Decal uploads only; use as the image content ID' },
  }, ['done']),
  search_assets: obj({
    assetType: str(),
    query: str(),
    searchedAs: str('Category actually searched, when it differs from assetType'),
    totalResults: num(),
    results: list(obj({ assetId: num(), name: str(), description: str(), duration: num('Audio only, seconds') }, ['assetId', 'name', 'description'])),
  }, ['assetType', 'query', 'totalResults', 'results']),
  get_asset_details: creatorStoreAsset,
};
