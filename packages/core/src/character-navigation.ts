// character_navigation: walk the local player's character in a live playtest
// client to a point or an instance. It runs as Luau in the client VM through
// the same /api/eval-runtime bridge as eval_client_runtime, so it needs no
// plugin handler of its own and works with any plugin that has that bridge.
//
// The walk uses public engine APIs only: PathfindingService:CreatePath /
// ComputeAsync for the route and Humanoid:MoveTo for each waypoint. Roblox's
// MoveTo gives up after 8 seconds, so the loop re-issues it while the
// character is still making progress.

export const CHARACTER_NAVIGATION_DEFAULT_TIMEOUT_S = 20;
export const CHARACTER_NAVIGATION_MAX_TIMEOUT_S = 60;
export const CHARACTER_NAVIGATION_DEFAULT_TOLERANCE = 3;
const MIN_SPEED = 0;
const MAX_SPEED = 1000;
const MAX_TOLERANCE = 100;

export interface CharacterNavigationOptions {
  position?: unknown;
  instance_path?: unknown;
  speed?: unknown;
  pathfinding?: unknown;
  timeout_s?: unknown;
  tolerance?: unknown;
}

export interface CharacterNavigationPlan {
  luau: string;
  timeoutS: number;
}

// Mirrors parseInstancePath in studio-plugin/src/modules/Utils.ts: dotted
// segments plus game["quoted name"] brackets, with an optional leading "game".
export function parseInstancePathSegments(path: string): string[] | undefined {
  if (path === '' || path === 'game') return [];
  let i = 0;
  if (path.startsWith('game.')) i = 5;
  else if (path.startsWith('game[')) i = 4;
  const parts: string[] = [];
  let current = '';
  while (i < path.length) {
    const ch = path[i];
    if (ch === '.') {
      if (current !== '') {
        parts.push(current);
        current = '';
      }
      i += 1;
    } else if (ch === '[' && (path[i + 1] === '"' || path[i + 1] === "'")) {
      if (current !== '') {
        parts.push(current);
        current = '';
      }
      const quote = path[i + 1];
      let j = i + 2;
      let raw = '';
      while (j < path.length && path[j] !== quote) {
        if (path[j] === '\\') {
          if (j + 1 >= path.length) return undefined;
          raw += path[j + 1];
          j += 2;
        } else {
          raw += path[j];
          j += 1;
        }
      }
      if (j >= path.length || path[j + 1] !== ']') return undefined;
      parts.push(raw);
      i = j + 2;
    } else {
      current += ch;
      i += 1;
    }
  }
  if (current !== '') parts.push(current);
  return parts;
}

// A Luau string literal that holds any text: every byte outside a safe set is
// written as a decimal escape, so no quote, newline or bracket can end it.
export function luauStringLiteral(value: string): string {
  let out = '"';
  for (const byte of Buffer.from(value, 'utf8')) {
    const safe = (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x5a)
      || (byte >= 0x61 && byte <= 0x7a) || byte === 0x20 || byte === 0x5f || byte === 0x2d;
    out += safe ? String.fromCharCode(byte) : `\\${byte}`;
  }
  return `${out}"`;
}

function finiteNumber(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`character_navigation ${name} must be a finite number`);
  }
  return value;
}

function luauNumber(value: number): string {
  // String(n) never yields exponent forms Luau can't read for the ranges used here,
  // but toPrecision keeps very small or large coordinates readable too.
  return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(15)));
}

function parsePosition(value: unknown): [number, number, number] {
  if (Array.isArray(value)) {
    if (value.length !== 3) throw new Error('character_navigation position must be [x, y, z] or {x, y, z}');
    return [finiteNumber(value[0], 'position[0]'), finiteNumber(value[1], 'position[1]'), finiteNumber(value[2], 'position[2]')];
  }
  if (value && typeof value === 'object') {
    const p = value as Record<string, unknown>;
    return [finiteNumber(p.x, 'position.x'), finiteNumber(p.y, 'position.y'), finiteNumber(p.z, 'position.z')];
  }
  throw new Error('character_navigation position must be [x, y, z] or {x, y, z}');
}

export function buildCharacterNavigation(options: CharacterNavigationOptions): CharacterNavigationPlan {
  const hasPosition = options.position !== undefined && options.position !== null;
  const hasPath = options.instance_path !== undefined && options.instance_path !== null;
  if (hasPosition === hasPath) {
    throw new Error('character_navigation needs exactly one of position or instance_path');
  }

  let goalLuau = 'nil';
  let segmentsLuau = 'nil';
  if (hasPosition) {
    const [x, y, z] = parsePosition(options.position);
    goalLuau = `Vector3.new(${luauNumber(x)}, ${luauNumber(y)}, ${luauNumber(z)})`;
  } else {
    if (typeof options.instance_path !== 'string' || options.instance_path.trim() === '') {
      throw new Error('character_navigation instance_path must be a non-empty string');
    }
    const segments = parseInstancePathSegments(options.instance_path);
    if (!segments || segments.length === 0) {
      throw new Error(`character_navigation instance_path is not a valid instance path: ${options.instance_path}`);
    }
    segmentsLuau = `{ ${segments.map(luauStringLiteral).join(', ')} }`;
  }

  let speedLuau = 'nil';
  if (options.speed !== undefined && options.speed !== null) {
    const speed = finiteNumber(options.speed, 'speed');
    if (speed <= MIN_SPEED || speed > MAX_SPEED) {
      throw new Error(`character_navigation speed must be above ${MIN_SPEED} and at most ${MAX_SPEED} studs per second`);
    }
    speedLuau = luauNumber(speed);
  }

  if (options.pathfinding !== undefined && typeof options.pathfinding !== 'boolean') {
    throw new Error('character_navigation pathfinding must be a boolean');
  }
  const usePath = options.pathfinding !== false;

  const timeoutS = options.timeout_s === undefined ? CHARACTER_NAVIGATION_DEFAULT_TIMEOUT_S : finiteNumber(options.timeout_s, 'timeout_s');
  if (timeoutS <= 0 || timeoutS > CHARACTER_NAVIGATION_MAX_TIMEOUT_S) {
    throw new Error(`character_navigation timeout_s must be above 0 and at most ${CHARACTER_NAVIGATION_MAX_TIMEOUT_S}`);
  }

  const tolerance = options.tolerance === undefined ? CHARACTER_NAVIGATION_DEFAULT_TOLERANCE : finiteNumber(options.tolerance, 'tolerance');
  if (tolerance <= 0 || tolerance > MAX_TOLERANCE) {
    throw new Error(`character_navigation tolerance must be above 0 and at most ${MAX_TOLERANCE} studs`);
  }

  const luau = `local SEGMENTS = ${segmentsLuau}
local GOAL = ${goalLuau}
local SPEED = ${speedLuau}
local USE_PATH = ${usePath ? 'true' : 'false'}
local TIMEOUT = ${luauNumber(timeoutS)}
local TOLERANCE = ${luauNumber(tolerance)}

local Players = game:GetService("Players")
local player = Players.LocalPlayer
if not player then
	error("character_navigation needs a playtest client with a LocalPlayer", 0)
end
local character = player.Character
local humanoid = character and character:FindFirstChildOfClass("Humanoid")
local root = humanoid and humanoid.RootPart
if not humanoid or not root then
	error("The local player has no character with a Humanoid and root part yet", 0)
end
if humanoid.Health <= 0 then
	error("The local player's character is dead", 0)
end
if root.Anchored then
	error("The character's " .. root.Name .. " is anchored, so it cannot walk. The game may be holding the player on a menu or start screen.", 0)
end

local function vec(v)
	return { math.round(v.X * 100) / 100, math.round(v.Y * 100) / 100, math.round(v.Z * 100) / 100 }
end
local function flatDistance(a, b)
	return Vector3.new(a.X - b.X, 0, a.Z - b.Z).Magnitude
end

local targetName = nil
if SEGMENTS then
	local current = nil
	for i, segment in SEGMENTS do
		if i == 1 then
			local ok, service = pcall(game.GetService, game, segment)
			current = (ok and service) or game:FindFirstChild(segment)
		else
			current = current:FindFirstChild(segment)
		end
		if not current then
			error("instance_path not found in the playtest client: nothing named \\"" .. segment .. "\\" at segment " .. i, 0)
		end
	end
	if current:IsA("BasePart") then
		GOAL = current.Position
	elseif current:IsA("Model") then
		GOAL = current:GetPivot().Position
	elseif current:IsA("Attachment") then
		GOAL = current.WorldPosition
	else
		error("instance_path must name a BasePart, Model or Attachment, not a " .. current.ClassName, 0)
	end
	targetName = current:GetFullName()
end

local startPosition = root.Position
local waypoints = nil
local pathStatus = "skipped"
if USE_PATH then
	local path = game:GetService("PathfindingService"):CreatePath({ AgentCanJump = true })
	local ok, err = pcall(function()
		path:ComputeAsync(root.Position, GOAL)
	end)
	if not ok then
		pathStatus = "error: " .. tostring(err)
	elseif path.Status == Enum.PathStatus.Success then
		waypoints = path:GetWaypoints()
		pathStatus = "Success"
	else
		pathStatus = path.Status.Name
	end
end
local straightLine = waypoints == nil
if straightLine then
	waypoints = { { Position = GOAL, Action = Enum.PathWaypointAction.Walk } }
end

local previousSpeed = humanoid.WalkSpeed
if SPEED then
	humanoid.WalkSpeed = SPEED
end

local started = os.clock()
local deadline = started + TIMEOUT
local reason = "arrived"
local count = #waypoints
for index, waypoint in waypoints do
	local isLast = index == count
	-- The first pathfinding waypoint is where the character already stands.
	if index == 1 and not isLast and flatDistance(root.Position, waypoint.Position) <= 2 then
		continue
	end
	if waypoint.Action == Enum.PathWaypointAction.Jump then
		humanoid.Jump = true
	end
	humanoid:MoveTo(waypoint.Position)
	local issuedAt = os.clock()
	local progressFrom = root.Position
	local progressAt = os.clock()
	while true do
		if flatDistance(root.Position, waypoint.Position) <= (if isLast then TOLERANCE else 2) then
			break
		end
		local now = os.clock()
		if now >= deadline then
			reason = "timeout"
			break
		end
		if humanoid.Health <= 0 or not humanoid.Parent or not root.Parent then
			reason = "died"
			break
		end
		if (root.Position - progressFrom).Magnitude > 0.5 then
			progressFrom = root.Position
			progressAt = now
		elseif now - progressAt > 3 then
			reason = "stuck"
			break
		end
		if now - issuedAt > 6 then
			humanoid:MoveTo(waypoint.Position)
			issuedAt = now
		end
		task.wait(0.05)
	end
	if reason ~= "arrived" then
		break
	end
end

if reason ~= "arrived" and humanoid.Parent and root.Parent then
	humanoid:MoveTo(root.Position)
end
if SPEED and humanoid.Parent then
	humanoid.WalkSpeed = previousSpeed
end

local finalPosition = if root.Parent then root.Position else startPosition
return {
	reached = reason == "arrived",
	reason = reason,
	target = targetName,
	goal = vec(GOAL),
	start = vec(startPosition),
	final = vec(finalPosition),
	horizontal_distance = math.round(flatDistance(finalPosition, GOAL) * 100) / 100,
	vertical_offset = math.round((finalPosition.Y - GOAL.Y) * 100) / 100,
	path_status = pathStatus,
	straight_line = straightLine,
	waypoints = count,
	walk_speed = humanoid.WalkSpeed,
	speed_used = SPEED or previousSpeed,
	elapsed_s = math.round((os.clock() - started) * 100) / 100,
}`;
  return { luau, timeoutS };
}
