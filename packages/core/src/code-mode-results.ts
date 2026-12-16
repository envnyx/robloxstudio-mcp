// Result shapes that `studio.<tool>(...)` returns in Code Mode, for the
// script, upload, Creator Store search and testing tools. `getToolDocs` renders
// them into the Returns section of a tool's documentation, so the model can read
// result fields without guessing. They are hints only: nothing validates a result
// against them, and a failed call returns an error value (hasattr(r, "error"))
// instead.
//
// Sources: studio-plugin/src/modules/handlers/ScriptHandlers.ts,
// studio-plugin/src/modules/ScriptSearch.ts and ScriptReplace.ts, and the
// server projections in packages/core/src/tools/index.ts (getScriptSource,
// searchAssets, getAssetDetails, uploadAsset) and opencloud-client.ts.
// Testing tools: studio-plugin/src/modules/LuauExec.ts,
// handlers/EvalRuntimeHandlers.ts, handlers/InputHandlers.ts and
// RuntimeLogBuffer.ts, character-navigation.ts, and in tools/index.ts executeLuau, _evalRuntime,
// soloPlaytest, multiplayerPlaytest, getRuntimeLogs, getRequestStatus and
// _toolJobPending.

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

// A Luau value as Studio returns it: tables as JSON text, anything else through tostring.
const luauValue = (what: string): Schema => str(`${what}. Tables come back as JSON text (json.decode it), other values as tostring text`);

const printOutput = list(str('One print or warn line; warn lines start with "[warn] "'));

const roles = list(str('Connected role, such as edit, server or client-1'));

// Calls that outlast the response budget answer with this instead of a result.
const pending = obj({
  requestId: str('Pass as request_id to get_request_status to collect the result'),
  state: constant('pending'),
  outcome: constant('pending'),
  tool: str(),
  action: str(),
  elapsedMs: num(),
  joinedRunningCall: constant(true),
  next: str(),
}, ['requestId', 'state', 'outcome', 'tool', 'action', 'elapsedMs', 'next']);

const evalRuntime: Schema = {
  anyOf: [
    obj({
      bridge: constant('ok'),
      ok: constant(true),
      result: luauValue('What the code returned; absent when it returned nothing'),
      output: printOutput,
    }, ['bridge', 'ok']),
    obj({
      code_result: luauValue('With code and wait_until: what code returned'),
      code_output: printOutput,
      satisfied: constant(true),
      value: luauValue('The truthy value wait_until reached'),
      polls: num(),
      elapsed_ms: num(),
    }, ['satisfied', 'value', 'polls', 'elapsed_ms']),
    pending,
  ],
};

const logEntry = obj({
  ts: num('Wall-clock seconds, comparable across peers'),
  level: { enum: ['OUT', 'WARN', 'ERR', 'INFO'] },
  message: str(),
  data: { type: 'object', additionalProperties: true },
}, ['ts', 'level', 'message']);

const peerError = obj({ peerId: str(), role: str(), error: str() });

const instanceLogs = obj({
  instanceId: str(),
  entries: list(logEntry),
  totalDropped: num('Entries the ring buffer dropped before they were read'),
  nextCursor: str('Pass as cursor on the next read to get only newer entries'),
  peerErrors: list(peerError),
}, ['instanceId', 'entries', 'totalDropped', 'nextCursor']);

const inputResult = (fields: Record<string, Schema>, required: string[]): Schema => obj({
  success: constant(true),
  ...fields,
  deliveryConfirmed: constant(false),
  warning: str('Set when the window stopped rendering, so the input may have been dropped'),
}, ['success', ...required]);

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
  execute_luau: obj({
    success: constant(true),
    returnValue: luauValue('What the code returned; absent when it returned nothing'),
    output: printOutput,
    message: str(),
  }, ['success', 'output', 'message']),
  eval_server_runtime: evalRuntime,
  eval_client_runtime: evalRuntime,
  solo_playtest: {
    anyOf: [
      obj({ success: constant(true), action: constant('status'), running: bool(), roles }),
      obj({
        success: constant(true),
        action: constant('start'),
        mode: { enum: ['play', 'run'] },
        message: str(),
        roles,
        targets: { description: 'Runtime peers that answered' },
        elapsedMs: num(),
      }, ['success', 'action', 'mode', 'message']),
      obj({ success: constant(true), action: constant('stop'), message: str() }),
      pending,
    ],
  },
  multiplayer_playtest: {
    anyOf: [
      obj({
        success: constant(true),
        action: constant('status'),
        phase: str(),
        multiplayerGroupId: str('Pass as multiplayer_group_id to get_runtime_logs'),
        roles,
        playerCount: num(),
        unresponsiveClients: list(str()),
        hint: str(),
        testWindows: num(),
        unansweredTestWindows: num(),
        testWindowHint: str(),
      }, ['success', 'action', 'roles']),
      obj({
        success: constant(true),
        action: { enum: ['start', 'add_players', 'leave_client', 'end'] },
        message: str(),
        multiplayerGroupId: str(),
        roles,
        targets: { description: 'start only: runtime peers that answered' },
        playerCount: num(),
        elapsedMs: num(),
        teardownConfirmed: bool('end only'),
        closedTestWindows: num('end only'),
        remainingTestWindows: num('end only'),
      }, ['success', 'action', 'message']),
      pending,
    ],
  },
  get_runtime_logs: {
    anyOf: [
      instanceLogs,
      obj({
        multiplayerGroupId: str(),
        instances: list(obj({
          instanceId: str(),
          entries: list(logEntry),
          totalDropped: num(),
          nextCursor: str(),
          peerErrors: list(peerError),
          error: str('Set when no peer of this Instance could be read'),
        }, ['instanceId', 'nextCursor'])),
        nextCursorByInstance: { type: 'object', additionalProperties: { type: 'string' }, description: 'Pass as cursor_by_instance on the next read' },
      }),
    ],
  },
  get_request_status: {
    anyOf: [
      pending,
      obj({
        requestId: str(),
        state: constant('settled'),
        outcome: constant('result'),
        tool: str(),
        action: str(),
        elapsedMs: num(),
        result: { description: 'What the original tool call would have returned' },
      }),
      obj({
        requestId: str(),
        state: { enum: ['pending', 'timed_out', 'aborted', 'disconnected', 'settled', 'unknown'] },
        outcome: { enum: ['pending', 'not_executed', 'unknown', 'success', 'error'] },
        stage: str(),
        response: { description: 'The Studio response, once settled' },
        message: str(),
      }, ['requestId', 'state', 'outcome']),
    ],
  },
  simulate_mouse_input: inputResult({
    action: { enum: ['click', 'mouseDown', 'mouseUp', 'move', 'scroll'] },
    x: num(),
    y: num(),
    wheel: num(),
  }, ['action', 'x', 'y']),
  simulate_keyboard_input: {
    anyOf: [
      obj({ success: constant(true), text: str() }),
      inputResult({ keyCode: str(), action: { enum: ['press', 'release', 'tap'] } }, ['keyCode', 'action']),
    ],
  },
  character_navigation: {
    anyOf: [
      obj({
        success: constant(true),
        reached: bool('True when the character ended within tolerance of the goal, measured flat'),
        reason: { enum: ['arrived', 'timeout', 'stuck', 'died'] },
        target: str('Full name of the instance walked to; absent for a position'),
        goal: list(num('[x, y, z]')),
        start: list(num('[x, y, z]')),
        final: list(num('[x, y, z]')),
        horizontal_distance: num('Flat studs left to the goal'),
        vertical_offset: num('Final Y minus goal Y'),
        path_status: str('Success, a PathStatus name, skipped, or error: ...'),
        straight_line: bool('True when no path was used'),
        waypoints: num(),
        walk_speed: num('WalkSpeed after the walk'),
        speed_used: num(),
        elapsed_s: num(),
      }, ['success', 'reached', 'reason', 'goal', 'start', 'final', 'horizontal_distance', 'path_status', 'elapsed_s']),
      obj({ success: constant(false), error: str(), bridge: str() }, ['success', 'error']),
    ],
  },
};
