import {
  buildCharacterNavigation,
  CHARACTER_NAVIGATION_DEFAULT_TIMEOUT_S,
  luauStringLiteral,
  parseInstancePathSegments,
} from '../character-navigation.js';
import { BridgeService } from '../bridge-service.js';
import { RobloxStudioTools } from '../tools/index.js';
import { StudioHttpClient } from '../tools/studio-client.js';
import { StudioInstanceManager } from '../studio-instance-manager.js';

describe('character_navigation Luau builder', () => {
  test('parses dotted and bracketed instance paths like the plugin', () => {
    expect(parseInstancePathSegments('game.Workspace.Goal')).toEqual(['Workspace', 'Goal']);
    expect(parseInstancePathSegments('Workspace.Goal')).toEqual(['Workspace', 'Goal']);
    expect(parseInstancePathSegments('game.Workspace["Goal Pad"].Spot')).toEqual(['Workspace', 'Goal Pad', 'Spot']);
    expect(parseInstancePathSegments("game['Workspace']['a.b']")).toEqual(['Workspace', 'a.b']);
    expect(parseInstancePathSegments('game.Workspace["quo\\"te"]')).toEqual(['Workspace', 'quo"te']);
    expect(parseInstancePathSegments('game')).toEqual([]);
    expect(parseInstancePathSegments('game.Workspace["open')).toBeUndefined();
  });

  test('writes any text as a Luau string literal that cannot be broken out of', () => {
    expect(luauStringLiteral('Goal Pad')).toBe('"Goal Pad"');
    const literal = luauStringLiteral('a"]\n..os.exit()--é');
    expect(literal).toBe('"a\\34\\93\\10\\46\\46os\\46exit\\40\\41--\\195\\169"');
    expect(literal.slice(1, -1)).not.toMatch(/["\n\]]/);
  });

  test('embeds a position goal, speed, timeout and tolerance', () => {
    const plan = buildCharacterNavigation({ position: [1.5, 3, -20], speed: 24, timeout_s: 12, tolerance: 2 });
    expect(plan.timeoutS).toBe(12);
    expect(plan.luau).toContain('local SEGMENTS = nil');
    expect(plan.luau).toContain('local GOAL = Vector3.new(1.5, 3, -20)');
    expect(plan.luau).toContain('local SPEED = 24');
    expect(plan.luau).toContain('local USE_PATH = true');
    expect(plan.luau).toContain('local TIMEOUT = 12');
    expect(plan.luau).toContain('local TOLERANCE = 2');
    expect(plan.luau).toContain('humanoid:MoveTo(waypoint.Position)');
    expect(plan.luau).toContain('root.Anchored');
  });

  test('accepts {x, y, z} and defaults the optional settings', () => {
    const plan = buildCharacterNavigation({ position: { x: 0, y: 3, z: 0 }, pathfinding: false });
    expect(plan.timeoutS).toBe(CHARACTER_NAVIGATION_DEFAULT_TIMEOUT_S);
    expect(plan.luau).toContain('local GOAL = Vector3.new(0, 3, 0)');
    expect(plan.luau).toContain('local SPEED = nil');
    expect(plan.luau).toContain('local USE_PATH = false');
  });

  test('embeds instance path segments as literals', () => {
    const plan = buildCharacterNavigation({ instance_path: 'game.Workspace["Goal Pad"]' });
    expect(plan.luau).toContain('local SEGMENTS = { "Workspace", "Goal Pad" }');
    expect(plan.luau).toContain('local GOAL = nil');
  });

  test.each([
    [{}, 'exactly one of position or instance_path'],
    [{ position: [0, 0, 0], instance_path: 'game.Workspace.A' }, 'exactly one of position or instance_path'],
    [{ position: [0, 0] }, 'position must be [x, y, z]'],
    [{ position: [0, Number.NaN, 0] }, 'position[1] must be a finite number'],
    [{ position: { x: 0, y: 1 } }, 'position.z must be a finite number'],
    [{ instance_path: '' }, 'instance_path must be a non-empty string'],
    [{ instance_path: 'game' }, 'not a valid instance path'],
    [{ position: [0, 0, 0], speed: 0 }, 'speed must be above 0'],
    [{ position: [0, 0, 0], speed: 5000 }, 'at most 1000'],
    [{ position: [0, 0, 0], pathfinding: 'yes' }, 'pathfinding must be a boolean'],
    [{ position: [0, 0, 0], timeout_s: 61 }, 'timeout_s must be above 0 and at most 60'],
    [{ position: [0, 0, 0], tolerance: -1 }, 'tolerance must be above 0'],
  ])('rejects %j', (options, message) => {
    expect(() => buildCharacterNavigation(options)).toThrow(message);
  });
});

describe('character_navigation tool', () => {
  let tools: RobloxStudioTools | undefined;
  beforeEach(() => {
    jest.spyOn(StudioInstanceManager.prototype, 'pendingLaunches').mockResolvedValue([]);
  });
  afterEach(async () => {
    if (tools) await (tools as unknown as { managedConnectionAssociations: Promise<void> }).managedConnectionAssociations;
    tools = undefined;
    jest.restoreAllMocks();
  });

  function setup(reply: Record<string, unknown>) {
    const bridge = new BridgeService();
    for (const role of ['edit', 'server', 'client-1']) {
      const peerId = `peer:instance:solo:${role}`;
      const result = bridge.registerPeer({
        peerId, transportPeerId: peerId, instanceId: 'instance:solo', role,
        placeId: 1, placeName: 'Place', dataModelName: 'Place', isRunning: role !== 'edit',
      });
      if (!result.ok) throw new Error(result.error.message);
    }
    const request = jest.spyOn(StudioHttpClient.prototype, 'request').mockResolvedValue(reply);
    tools = new RobloxStudioTools(bridge);
    return { request, tools };
  }

  test('runs the walk on the playtest client with a request timeout past its deadline', async () => {
    const walk = { reached: true, reason: 'arrived', goal: [0, 3, 0], start: [0, 3, 40], final: [0.4, 3, 1.2], horizontal_distance: 1.26, path_status: 'Success', elapsed_s: 2.1 };
    const { request, tools: instance } = setup({ bridge: 'ok', ok: true, result: JSON.stringify(walk), output: [] });
    const result = await instance.characterNavigation({ position: [0, 3, 0], timeout_s: 10 });
    const [endpoint, data, peer, timeoutMs] = request.mock.calls[0];
    expect(endpoint).toBe('/api/eval-runtime');
    expect((data as { code: string }).code).toContain('local GOAL = Vector3.new(0, 3, 0)');
    expect(peer).toBe('peer:instance:solo:client-1');
    expect(timeoutMs).toBeGreaterThan(10_000);
    expect(JSON.parse(result.content[0].text)).toEqual({ success: true, ...walk });
  });

  test('reports a failed walk without throwing', async () => {
    const { tools: instance } = setup({ bridge: 'ok', ok: false, error: "The character's HumanoidRootPart is anchored, so it cannot walk.", output: [] });
    const result = await instance.characterNavigation({ instance_path: 'game.Workspace.Goal' });
    expect(JSON.parse(result.content[0].text)).toEqual({
      success: false, bridge: 'ok', error: "The character's HumanoidRootPart is anchored, so it cannot walk.",
    });
  });

  test('rejects a non-client target and bad input before calling Studio', async () => {
    const { request, tools: instance } = setup({ ok: true });
    await expect(instance.characterNavigation({ position: [0, 3, 0] }, 'server')).rejects.toThrow('target=client-N');
    await expect(instance.characterNavigation({ position: [0, 3] })).rejects.toThrow('position must be [x, y, z]');
    expect(request).not.toHaveBeenCalled();
  });
});
