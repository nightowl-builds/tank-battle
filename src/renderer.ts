import { DEFENCES, KIT, RULES, WEAPONS } from './rules.ts';
import { TANK_SHAPES, SHELL_RADIUS, WALL_RADIUS, muzzlePosition, sweepTank } from './geometry.ts';
import { firstWall } from './queries.ts';
import type { Game } from './engine.ts';
import type {
  Beam,
  Bullet,
  GameMap,
  LaserCharge,
  Mine,
  Point,
  PowerupType,
  Tank,
  TankPose,
  Powerup,
} from './types.ts';

/** Border and icon colour of each pickup's box. */
const POWER_COLORS: Record<PowerupType, string> = {
  shield: '#2d9cdb',
  rapid: '#d9a406',
  scatter: '#27ae60',
  laser: '#eb3b5a',
  homing: '#d35400',
  frag: '#16a085',
  mine: '#34495e',
  aegis: '#d99a00',
  camo: '#5f7a32',
  magnet: '#6c4ad0',
  rail: '#1f4fff',
};
/** The rim of every shell, and the whole of one whose shooter is unknown. */
const SHELL_EDGE = '#17181c';

function canvasContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas 2D is required to render the game.');
  return context;
}

/** Build UI icon markup from the game's trusted palette and class names. */
export function tankIcon(color: string, className = ''): string {
  return `<svg class="${className}" viewBox="0 0 32 36" aria-hidden="true"><rect x="3" y="10" width="6" height="24" rx="2" fill="#232a45"/><rect x="23" y="10" width="6" height="24" rx="2" fill="#232a45"/><rect x="9" y="13" width="14" height="18" rx="3" fill="${color}" stroke="#232a45" stroke-width="1.4"/><rect x="14" y="2" width="4" height="18" rx="1" fill="${color}" stroke="#232a45" stroke-width="1.2"/><circle cx="16" cy="21" r="5" fill="${color}" stroke="#232a45" stroke-width="1.4"/></svg>`;
}

export interface Look {
  /** Size of a tank beside this game's own. */
  tankScale: number;
  /** Half the thickness of a wall, in world pixels. */
  wallRadius: number;
  wallCap: 'round' | 'square';
}

export const OWN_LOOK: Look = { tankScale: 1, wallRadius: WALL_RADIUS, wallCap: 'round' };

/** Canvas presentation of Game state; drawing does not advance or mutate the simulation. */
export class Renderer {
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D;
  readonly reducedMotion: boolean;
  readonly observer: ResizeObserver;
  width = 0;
  height = 0;
  dpr = 1;
  cachedMap: GameMap | null = null;
  floor = document.createElement('canvas');
  /** Video layout: no labels, tracks, or shell trails, and the maze fills the canvas. */
  broadcast = false;
  /** Video layout: the name that follows each tank, indexed by tank id. */
  tankLabels: readonly string[] | null = null;
  /**
   * Video layout: tanks, by id, whose name goes under them instead of over them. Where two tanks can
   * sit on top of each other, one name over and one under keeps both readable.
   */
  labelsBelow: readonly boolean[] | null = null;
  /**
   * Video layout: how much bigger than usual the names are.
   */
  labelScale = 1;
  /** Video layout: with no `labelsBelow` given, put a name under its tank when it would cover another. */
  labelsAvoid = false;
  /**
   * Live stream: by tank id, the colour of the team flag drawn before the name, so teammates who are
   * different programs (and so different colours) read as one side. Null, or a null entry, draws none.
   */
  labelBadges: readonly (string | null)[] | null = null;
  /** Video layout: follow this point at this zoom instead of showing the whole maze. */
  camera: { x: number; y: number; zoom: number } | null = null;
  /** Floor pixels per world pixel; the video layout bakes walls at the drawn size to stay sharp. */
  floorDetail = 1;
  /** Video layout: shells to ring and follow, each with the path it has flown so far. */
  marks: readonly { x: number; y: number; color: string; path: readonly Point[] }[] = [];
  /** Video layout: lines drawn over the maze, such as the route a program meant to take. */
  paths: readonly {
    points: readonly Point[];
    color: string;
    width: number;
    dash?: readonly number[];
    alpha?: number;
  }[] = [];
  /**
   * Video layout: a maze being cleared away or going up between two rounds: for a point of
   * the maze, how big whatever stands there still is and how far it has been pushed; `tank` is whose tank it is.
   * Null, as everywhere else, draws everything as it is.
   */
  sweep: ((at: Readonly<Point>, tank?: number) => { share: number; dx: number; dy: number }) | null =
    null;
  /**
   * Video layout: tank size and wall thickness for a recording converted from another game, so what
   * is drawn matches what its shells bounced off and hit. This game's own look unless set.
   */
  look: Look = OWN_LOOK;
  private bakedLook: Look = OWN_LOOK;
  /**
   * Show where a held laser would go if it fired this instant: a dashed line from the muzzle along
   * the ricochet path the engine would trace. Firing replaces it with the solid beam. Presentation
   * only; nothing here is visible to the bots.
   */
  laserSight = true;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvasContext(canvas);
    this.reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(canvas);
    this.resize();
  }
  /** Where the map was last drawn on the canvas: its top-left corner and pixels per map pixel. */
  private view = { ox: 0, oy: 0, scale: 0 };
  /** Screen pixels per map pixel as the field was last drawn (0 before anything is drawn): for turning a
   *  mouse's movement into a distance on the map. */
  get pixelScale(): number {
    return this.view.scale;
  }
  /** Drawn over everything else, in map coordinates: a page's own marks (the stream's mouse aim). */
  overlay: ((ctx: CanvasRenderingContext2D, game: Game) => void) | null = null;
  /** Match the CSS size with a capped device-pixel backing store and invalidate the map cache. */
  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const [wide, high] = [Math.round(rect.width * dpr), Math.round(rect.height * dpr)];
    this.width = rect.width;
    this.height = rect.height;
    // Setting a canvas's size clears it, even to the size it has: without this check a frame could come out blank.
    if (this.cachedMap && this.dpr === dpr && this.canvas.width === wide && this.canvas.height === high)
      return;
    this.dpr = dpr;
    this.canvas.width = wide;
    this.canvas.height = high;
    this.cachedMap = null;
  }
  /** Draw current state; time is animation time in seconds, independent of simulated match time. */
  draw(game: Game, time: number) {
    if (!this.width || !this.height) return;
    const ctx = this.ctx,
      { map } = game;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);
    ctx.fillStyle = '#e9e7e1';
    ctx.fillRect(0, 0, this.width, this.height);
    const pad = this.broadcast ? 5 : this.width < 450 ? 19 : 27;
    let scale = Math.min((this.width - pad * 2) / map.width, (this.height - pad * 2) / map.height);
    let ox = (this.width - map.width * scale) / 2,
      oy = (this.height - map.height * scale) / 2;
    if (this.camera) {
      scale *= this.camera.zoom;
      const halfWidth = this.width / 2 / scale,
        halfHeight = this.height / 2 / scale;
      const keepInside = (value: number, half: number, size: number) =>
        half * 2 >= size ? size / 2 : Math.max(half, Math.min(size - half, value));
      ox = this.width / 2 - keepInside(this.camera.x, halfWidth, map.width) * scale;
      oy = this.height / 2 - keepInside(this.camera.y, halfHeight, map.height) * scale;
    }
    this.view = { ox, oy, scale };
    ctx.save();
    const shake = this.reducedMotion ? 0 : game.shake;
    // Presentation randomness never consumes the simulation's seeded random stream.
    ctx.translate(ox + (Math.random() - 0.5) * shake, oy + (Math.random() - 0.5) * shake);
    ctx.scale(scale, scale);
    const detail = this.broadcast ? Math.ceil(scale * this.dpr) : 1;
    if (this.cachedMap !== map || this.floorDetail !== detail || this.bakedLook !== this.look)
      this.cacheMap(map, detail);
    if (this.sweep) this.drawSweptWalls(map);
    else ctx.drawImage(this.floor, -8, -8, map.width + 16, map.height + 16);
    for (const track of this.broadcast ? [] : game.tracks) {
      ctx.save();
      ctx.translate(track.x, track.y);
      ctx.rotate(track.angle);
      ctx.globalAlpha = Math.min(0.16, track.life / 50);
      ctx.fillStyle = '#4c5a80';
      ctx.fillRect(-2, -12, 3, 5);
      ctx.fillRect(-2, 7, 3, 5);
      ctx.restore();
    }
    for (const tank of game.tanks.filter((t) => !t.alive)) {
      const left = this.sweep?.(tank);
      if (left && left.share <= 0) continue;
      ctx.save();
      ctx.translate(tank.x + (left?.dx ?? 0), tank.y + (left?.dy ?? 0));
      if (left) ctx.scale(left.share, left.share);
      ctx.rotate(tank.angle);
      ctx.scale(this.look.tankScale, this.look.tankScale);
      ctx.fillStyle = '#232a4522';
      ctx.beginPath();
      ctx.ellipse(0, 0, 22, 17, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#232a4566';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(-6, -5);
      ctx.lineTo(6, 5);
      ctx.moveTo(6, -5);
      ctx.lineTo(-6, 5);
      ctx.stroke();
      ctx.restore();
    }
    // Someone playing is shown a camouflaged enemy just as a program is: the stale picture of it.
    const human = this.broadcast || game.humanId === null ? null : game.tanks[game.humanId];
    const shown = game.tanks
      .filter((tank) => tank.alive)
      .map((tank): Tank =>
        human && tank.team !== human.team && tank.camo?.seen
          ? { ...tank.camo.seen, camo: { left: tank.camo.left } }
          : tank,
      );
    // Names lie on the floor, under everything in play: no shell, mine or pickup is ever hidden by one.
    const given = this.labelsBelow;
    if (!given && this.labelsAvoid) this.labelsBelow = this.namesApart(shown);
    for (const tank of shown) this.standing(tank, () => this.drawTankLabel(tank, game), tank.id);
    this.labelsBelow = given;
    for (const p of game.powerups) this.standing(p, () => this.drawPowerup(p, time));
    for (const mine of game.mines) this.standing(mine, () => this.drawMine(mine, time, game));
    for (const shell of game.bullets) {
      // A shell is drawn in its shooter's colour, so who fired it reads without following it back.
      const color = game.tanks[shell.owner]?.color ?? SHELL_EDGE;
      for (let i = 0; i < (this.broadcast ? 0 : shell.trail.length); i++) {
        const point = shell.trail[i];
        ctx.globalAlpha = (i / shell.trail.length) * 0.45;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(point.x, point.y, (2.5 * i) / shell.trail.length, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      this.standing(shell, () => this.drawShell(shell, color));
    }
    // A sight runs to the walls: with those coming down or not up yet there is none.
    for (const tank of this.sweep ? [] : shown) {
      // A charging laser's line is part of the game, so it shows whatever laserSight is set to.
      if (tank.charging) this.drawLaserCharge(tank, tank.charging, game);
      else if (this.laserSight && tank.power === 'laser') this.drawLaserSight(tank, time, game);
      else if (this.laserSight && tank.power === 'rail')
        this.drawRailLine(tank, this.railPath(tank, game), game, time, null);
    }
    // An audience sees the tank itself, and faintly the picture its enemies are still shown.
    for (const tank of shown) if (tank.camo?.seen) this.drawPicture(tank.camo.seen);
    for (const tank of shown) this.standing(tank, () => this.drawTank(tank, time, game), tank.id);
    for (const beam of game.beams) this.drawBeam(beam);
    for (const p of game.particles) {
      ctx.globalAlpha = Math.max(0, p.life / p.maxLife);
      ctx.fillStyle = p.color;
      ctx.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size);
    }
    ctx.globalAlpha = 1;
    for (const path of this.paths) this.drawPath(path);
    for (const mark of this.marks) this.drawMark(mark);
    this.overlay?.(ctx, game);
    ctx.restore();
    ctx.textAlign = 'left';
    if (
      !this.broadcast &&
      game.humanId !== null &&
      !game.tanks[game.humanId].alive &&
      game.state === 'playing'
    ) {
      ctx.fillStyle = '#f4f6e8e8';
      ctx.fillRect(this.width / 2 - 100, this.height - 26, 200, 20);
      ctx.fillStyle = '#61734e';
      ctx.font = '8px Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.fillText('YOU’RE OUT · WATCH THE TROUBLE', this.width / 2, this.height - 13);
    }
  }
  /** Bake static floor/walls once per map object; round replacement changes that identity. */
  cacheMap(map: GameMap, detail = 1) {
    const floor = document.createElement('canvas');
    floor.width = (map.width + 16) * detail;
    floor.height = (map.height + 16) * detail;
    const ctx = canvasContext(floor);
    ctx.scale(detail, detail);
    ctx.translate(8, 8);
    ctx.fillStyle = '#e9e7e1';
    ctx.fillRect(0, 0, map.width, map.height);
    ctx.lineCap = this.look.wallCap;
    ctx.lineJoin = 'round';
    const walls = (color: string, width: number, yOffset: number) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      for (const wall of map.walls) {
        ctx.moveTo(wall.x1, wall.y1 + yOffset);
        ctx.lineTo(wall.x2, wall.y2 + yOffset);
      }
      ctx.stroke();
    };
    walls('#2d3038', this.look.wallRadius * 2, 0);
    this.floor = floor;
    this.floorDetail = detail;
    this.cachedMap = map;
    this.bakedLook = this.look;
  }
  /** Draws whatever stands at a point, as big and as far off as `sweep` leaves it. */
  private standing(at: Readonly<Point>, draw: () => void, tank?: number) {
    const left = this.sweep?.(at, tank);
    if (!left) return draw();
    if (left.share <= 0) return;
    const { ctx } = this;
    ctx.save();
    ctx.translate(at.x + left.dx, at.y + left.dy);
    ctx.scale(left.share, left.share);
    ctx.translate(-at.x, -at.y);
    draw();
    ctx.restore();
  }
  /** The walls in short pieces, each as thick, as long and as far off as `sweep` leaves it. */
  private drawSweptWalls(map: GameMap) {
    const { ctx, sweep } = this;
    if (!sweep) return;
    const thick = this.look.wallRadius * 2;
    ctx.save();
    ctx.strokeStyle = '#2d3038';
    ctx.lineCap = this.look.wallCap;
    const whole = new Path2D();
    for (const wall of map.walls) {
      const count = Math.max(1, Math.round(Math.hypot(wall.x2 - wall.x1, wall.y2 - wall.y1) / 16));
      const half = { x: (wall.x2 - wall.x1) / count / 2, y: (wall.y2 - wall.y1) / count / 2 };
      for (let piece = 0; piece < count; piece++) {
        const x = wall.x1 + half.x * (piece * 2 + 1);
        const y = wall.y1 + half.y * (piece * 2 + 1);
        const { share, dx, dy } = sweep({ x, y });
        if (share <= 0) continue;
        if (share === 1 && !dx && !dy) {
          whole.moveTo(x - half.x, y - half.y);
          whole.lineTo(x + half.x, y + half.y);
          continue;
        }
        ctx.lineWidth = thick * share;
        ctx.beginPath();
        ctx.moveTo(x + dx - half.x * share, y + dy - half.y * share);
        ctx.lineTo(x + dx + half.x * share, y + dy + half.y * share);
        ctx.stroke();
      }
    }
    ctx.lineWidth = thick;
    ctx.stroke(whole);
    ctx.restore();
  }
  drawTank(tank: Tank, time: number, game: Game) {
    const ctx = this.ctx;
    const human = tank.id === game.humanId && !this.broadcast;
    if (human) {
      ctx.strokeStyle = `${tank.color}40`;
      ctx.lineWidth = 1.2;
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      ctx.arc(tank.x, tank.y, 25, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (tank.shield) {
      ctx.strokeStyle = '#73aeb7';
      ctx.lineWidth = 2;
      ctx.fillStyle = '#c4e4df22';
      ctx.beginPath();
      ctx.arc(tank.x, tank.y, 23 + Math.sin(time * 4) * 1.3, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    if (tank.aegis !== undefined) {
      // A golden halo; its bright part is the time left, running down from the top.
      const share = Math.max(0, Math.min(1, tank.aegis / DEFENCES.aegis.time));
      ctx.save();
      ctx.fillStyle = '#f5c54233';
      ctx.strokeStyle = '#f5c54266';
      ctx.lineWidth = 3.2;
      ctx.beginPath();
      ctx.arc(tank.x, tank.y, 26.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = '#e8a90c';
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(tank.x, tank.y, 26.5, -Math.PI / 2, -Math.PI / 2 + share * Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
    if (tank.magnet !== undefined) {
      // The field as far as it reaches; the bright part of its edge is the time left.
      const share = Math.max(0, Math.min(1, tank.magnet / DEFENCES.magnet.time));
      const reach = DEFENCES.magnet.reach;
      ctx.save();
      ctx.fillStyle = `${POWER_COLORS.magnet}14`;
      ctx.strokeStyle = `${POWER_COLORS.magnet}44`;
      ctx.lineWidth = 1.6;
      ctx.setLineDash([6, 5]);
      ctx.lineDashOffset = this.reducedMotion ? 0 : -time * 22;
      ctx.beginPath();
      ctx.arc(tank.x, tank.y, reach, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.strokeStyle = POWER_COLORS.magnet;
      ctx.lineWidth = 2.4;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(tank.x, tank.y, reach, -Math.PI / 2, -Math.PI / 2 + share * Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
    if (tank.camo) {
      // A turning dashed ring marks a tank under camouflage, which is itself drawn half there.
      ctx.save();
      ctx.strokeStyle = POWER_COLORS.camo;
      ctx.lineWidth = 1.8;
      ctx.setLineDash([4, 4]);
      ctx.lineDashOffset = this.reducedMotion ? 0 : -time * 14;
      ctx.beginPath();
      ctx.arc(tank.x, tank.y, 24.5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
    ctx.save();
    ctx.translate(tank.x, tank.y);
    ctx.rotate(tank.angle);
    ctx.scale(this.look.tankScale, this.look.tankScale);
    if (tank.camo) ctx.globalAlpha = 0.45;
    ctx.fillStyle = '#232a45';
    for (const shape of TANK_SHAPES.slice(0, 2))
      this.roundRect(shape.x, shape.y, shape.w, shape.h, shape.r);
    ctx.fillStyle = '#6d7897';
    for (const [phase, y] of [
      [tank.leftTread, -13],
      [tank.rightTread, 8],
    ]) {
      for (let x = -12 + (((phase % 5) + 5) % 5); x < 14; x += 5) ctx.fillRect(x, y, 1.5, 5);
    }
    const hull = TANK_SHAPES[2],
      barrel = TANK_SHAPES[3];
    ctx.fillStyle = tank.color;
    this.roundRect(hull.x, hull.y, hull.w, hull.h, hull.r);
    ctx.strokeStyle = '#232a45';
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.fillStyle = '#ffffff30';
    this.roundRect(-10, -7, 21, 3, 1);
    ctx.fillStyle = '#232a45';
    this.roundRect(barrel.x, barrel.y, barrel.w, barrel.h, barrel.r);
    ctx.fillStyle = tank.color;
    ctx.fillRect(4, -2, 17, 4);
    ctx.fillStyle = tank.color;
    ctx.beginPath();
    ctx.arc(-1, 0, 7.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#232a45';
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.restore();
    if (tank.power) {
      ctx.save();
      ctx.translate(tank.x, tank.y - 28);
      ctx.scale(0.6, 0.6);
      this.drawPowerBox(tank.power);
      ctx.restore();
    }
    if (tank.kit) {
      // What the tank carries, small at its side; the ring round it is the time before it goes on.
      const share = Math.max(0, Math.min(1, tank.kit.left / KIT.hold));
      const x = tank.x + 25,
        y = tank.y - 17;
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(0.55, 0.55);
      this.drawPowerBox(tank.kit.type);
      ctx.restore();
      ctx.save();
      ctx.strokeStyle = POWER_COLORS[tank.kit.type];
      ctx.lineWidth = 2;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(x, y, 10.5, -Math.PI / 2, -Math.PI / 2 + share * Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
    if (this.broadcast) return;
    ctx.font = `${human ? 'bold ' : ''}10px "Microsoft YaHei", sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillStyle = human ? tank.color : '#2a3355';
    ctx.fillText(human ? 'YOU' : tank.name, tank.x, tank.y + 30);
    if (human && game.state === 'playing') {
      if (game.infiniteAmmo) {
        ctx.font = 'bold 14px Consolas, monospace';
        ctx.fillText('∞', tank.x, tank.y + 43);
      } else {
        for (let i = 0; i < RULES.maxAmmo; i++) {
          ctx.fillStyle = `${tank.color}${i < tank.ammo ? '99' : '20'}`;
          ctx.fillRect(tank.x - (RULES.maxAmmo * 4 - 2) / 2 + i * 4, tank.y + 35, 2, 2);
        }
      }
    }
  }
  /** Where its enemies take a camouflaged tank to be: the picture they are shown, drawn faintly. */
  drawPicture(seen: Readonly<TankPose> & { color: string }) {
    const ctx = this.ctx;
    ctx.save();
    ctx.translate(seen.x, seen.y);
    ctx.rotate(seen.angle);
    ctx.scale(this.look.tankScale, this.look.tankScale);
    ctx.globalAlpha = 0.28;
    ctx.fillStyle = seen.color;
    ctx.strokeStyle = '#232a45';
    ctx.lineWidth = 1.2;
    ctx.setLineDash([3, 3]);
    for (const shape of TANK_SHAPES) {
      ctx.beginPath();
      ctx.roundRect(shape.x, shape.y, shape.w, shape.h, shape.r);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
    ctx.save();
    ctx.globalAlpha = 0.6;
    ctx.fillStyle = '#232a45';
    ctx.font = 'bold 14px "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('?', seen.x, seen.y - 27);
    ctx.restore();
  }
  /**
   * Which names go under their tanks so that no two lie on top of each other: two against two, teammates
   * carry the same name and often drive side by side.
   */
  namesApart(tanks: readonly Tank[]): boolean[] {
    const ctx = this.ctx;
    ctx.save();
    ctx.font = `bold ${15 * this.labelScale}px "Microsoft YaHei", sans-serif`;
    const below: boolean[] = [];
    const placed: { x: number; y: number; half: number }[] = [];
    for (const tank of [...tanks].sort((a, b) => a.id - b.id)) {
      const text = this.tankLabels?.[tank.id];
      if (!text) continue;
      const half = ctx.measureText(text).width / 2 + 5 * this.labelScale;
      const clash = placed.some(
        (other) =>
          Math.abs(other.x - tank.x) < other.half + half &&
          Math.abs(other.y - tank.y) < 26 * this.labelScale,
      );
      below[tank.id] = clash;
      if (!clash) placed.push({ x: tank.x, y: tank.y, half });
    }
    ctx.restore();
    return below;
  }
  /** Keep the name upright above its tank, and on the map when the tank is at an edge. */
  drawTankLabel(tank: Tank, game: Game) {
    const text = this.tankLabels?.[tank.id];
    if (!text) return;
    const ctx = this.ctx;
    ctx.save();
    const size = this.labelScale;
    ctx.font = `bold ${15 * size}px "Microsoft YaHei", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const badge = this.labelBadges?.[tank.id] ?? null;
    const flag = badge ? 13 * size : 0;
    const textWidth = ctx.measureText(text).width;
    const half = (textWidth + flag) / 2 + 5 * size;
    const x = Math.max(half, Math.min(game.map.width - half, tank.x));
    // A smaller tank carries its name closer to it.
    const reach = 22 * this.look.tankScale;
    const above = tank.y - (tank.power ? 46 : 10 + reach) - 2 * (size - 1) * 10;
    const below = tank.y + 12 + reach + 2 * (size - 1) * 10;
    const wanted = this.labelsBelow?.[tank.id] ? below : above;
    const edge = 12 * size;
    const y = wanted < edge ? below : wanted > game.map.height - edge ? above : wanted;
    // Faint on purpose: a see-through floor-coloured plate softens walls behind the letters without
    // hiding them, and the letters themselves are half see-through so the maze reads through them.
    ctx.fillStyle = '#e9e7e133';
    ctx.beginPath();
    ctx.roundRect(x - half, y - 10 * size, half * 2, 20 * size, 4);
    ctx.fill();
    if (badge) {
      // The flag is solid, unlike the faint name: it is what tells the sides apart at a glance.
      ctx.fillStyle = badge;
      ctx.beginPath();
      ctx.roundRect(x - half + 5 * size, y - 5 * size, 10 * size, 10 * size, 2.5 * size);
      ctx.fill();
    }
    ctx.fillStyle = '#2d303866';
    ctx.fillText(text, x + flag / 2, y);
    ctx.restore();
  }
  roundRect(x: number, y: number, w: number, h: number, r: number) {
    this.ctx.beginPath();
    this.ctx.roundRect(x, y, w, h, r);
    this.ctx.fill();
  }
  drawPowerup(p: Powerup, time: number) {
    const ctx = this.ctx;
    if (p.life < 3 && Math.sin(time * 12) < 0) return;
    ctx.save();
    ctx.translate(p.x, p.y + (this.reducedMotion ? 0 : Math.sin(time * 3) * 2));
    this.drawPowerBox(p.type);
    ctx.restore();
  }
  drawPowerBox(type: PowerupType) {
    Renderer.paintPowerBox(this.ctx, type);
  }
  /** A pickup's box and icon, centred on the current origin and about 24 world pixels wide. */
  static paintPowerBox(ctx: CanvasRenderingContext2D, type: PowerupType) {
    const color = POWER_COLORS[type];
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(-12, -12, 24, 24, 5);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.strokeStyle = color;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    if (type === 'shield') {
      ctx.moveTo(0, -8);
      ctx.lineTo(7, -5);
      ctx.lineTo(7, 1);
      ctx.quadraticCurveTo(6, 6, 0, 9);
      ctx.quadraticCurveTo(-6, 6, -7, 1);
      ctx.lineTo(-7, -5);
      ctx.closePath();
      ctx.fill();
    } else if (type === 'rapid') {
      for (const x of [-6, 0]) {
        ctx.moveTo(x, -6);
        ctx.lineTo(x + 6, 0);
        ctx.lineTo(x, 6);
      }
      ctx.stroke();
    } else if (type === 'scatter') {
      for (const y of [-7, 0, 7]) {
        ctx.moveTo(-7, 0);
        ctx.lineTo(7, y);
      }
      ctx.stroke();
    } else if (type === 'laser') {
      ctx.moveTo(-8, 7);
      ctx.lineTo(7, -8);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(-6, 5, 3.4, 0, Math.PI * 2);
      ctx.fill();
    } else if (type === 'homing') {
      ctx.moveTo(8, 0);
      ctx.lineTo(0, -5);
      ctx.lineTo(-7, -5);
      ctx.lineTo(-4, 0);
      ctx.lineTo(-7, 5);
      ctx.lineTo(0, 5);
      ctx.closePath();
      ctx.fill();
    } else if (type === 'frag') {
      ctx.arc(0, 0, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        ctx.moveTo(Math.cos(a) * 6, Math.sin(a) * 6);
        ctx.lineTo(Math.cos(a) * 9, Math.sin(a) * 9);
      }
      ctx.stroke();
    } else if (type === 'mine') {
      ctx.arc(0, 1, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(0, -5);
      ctx.lineTo(0, -8);
      ctx.moveTo(-6, -3);
      ctx.lineTo(-8, -5);
      ctx.moveTo(6, -3);
      ctx.lineTo(8, -5);
      ctx.stroke();
      ctx.fillStyle = '#eb3b5a';
      ctx.beginPath();
      ctx.arc(0, 1, 2, 0, Math.PI * 2);
      ctx.fill();
    } else if (type === 'aegis') {
      // The shield's own outline with a cross on it: the shield that does not wear out.
      ctx.moveTo(0, -8);
      ctx.lineTo(7, -5);
      ctx.lineTo(7, 1);
      ctx.quadraticCurveTo(6, 6, 0, 9);
      ctx.quadraticCurveTo(-6, 6, -7, 1);
      ctx.lineTo(-7, -5);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(0, -4.5);
      ctx.lineTo(0, 5);
      ctx.moveTo(-3.8, -0.8);
      ctx.lineTo(3.8, -0.8);
      ctx.stroke();
    } else if (type === 'magnet') {
      // A horseshoe magnet, open end up, with its two tips left white.
      ctx.lineCap = 'butt';
      ctx.lineWidth = 4.6;
      ctx.moveTo(-5, -7);
      ctx.lineTo(-5, 1);
      ctx.arc(0, 1, 5, Math.PI, 0, true);
      ctx.lineTo(5, -7);
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(-7.3, -7.6, 4.6, 2.8);
      ctx.fillRect(2.7, -7.6, 4.6, 2.8);
      ctx.lineWidth = 1;
      ctx.strokeRect(-7.3, -7.6, 4.6, 2.8);
      ctx.strokeRect(2.7, -7.6, 4.6, 2.8);
    } else if (type === 'rail') {
      // A thick bolt going straight through a wall.
      ctx.lineCap = 'butt';
      ctx.lineWidth = 4.6;
      ctx.moveTo(-9, 0);
      ctx.lineTo(4, 0);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(9.5, 0);
      ctx.lineTo(3.5, -5.2);
      ctx.lineTo(3.5, 5.2);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = '#2d3038';
      ctx.lineCap = 'round';
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.moveTo(-3, -9);
      ctx.lineTo(-3, -4);
      ctx.moveTo(-3, 4);
      ctx.lineTo(-3, 9);
      ctx.stroke();
    } else {
      // Camouflage: an eye struck through.
      ctx.lineWidth = 2;
      ctx.moveTo(-8, 0);
      ctx.quadraticCurveTo(0, -8.5, 8, 0);
      ctx.quadraticCurveTo(0, 8.5, -8, 0);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, 0, 2.3, 0, Math.PI * 2);
      ctx.fill();
      for (const [stroke, width] of [
        ['#ffffff', 5],
        [color, 2.4],
      ] as const) {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = width;
        ctx.beginPath();
        ctx.moveTo(-7, 7);
        ctx.lineTo(7, -7);
        ctx.stroke();
      }
    }
  }
  /** A line over the maze, with a dark edge so a light colour still shows on the pale floor. */
  drawPath(path: Renderer['paths'][number]) {
    if (path.points.length < 2) return;
    const ctx = this.ctx;
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.setLineDash(path.dash ? [...path.dash] : []);
    ctx.beginPath();
    path.points.forEach((point, index) =>
      index === 0 ? ctx.moveTo(point.x, point.y) : ctx.lineTo(point.x, point.y),
    );
    ctx.globalAlpha = (path.alpha ?? 1) * 0.5;
    ctx.strokeStyle = '#1b2130';
    ctx.lineWidth = path.width + 2;
    ctx.stroke();
    ctx.globalAlpha = path.alpha ?? 1;
    ctx.strokeStyle = path.color;
    ctx.lineWidth = path.width;
    ctx.stroke();
    ctx.restore();
  }
  /** A ring around a followed shell, in its shooter's colour, and the path it has flown so far. */
  drawMark(mark: { x: number; y: number; color: string; path: readonly Point[] }) {
    const ctx = this.ctx;
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    if (mark.path.length > 0) {
      ctx.beginPath();
      mark.path.forEach((point, index) =>
        index === 0 ? ctx.moveTo(point.x, point.y) : ctx.lineTo(point.x, point.y),
      );
      ctx.lineTo(mark.x, mark.y);
      ctx.globalAlpha = 0.45;
      ctx.strokeStyle = '#1b2130';
      ctx.lineWidth = 4;
      ctx.stroke();
      ctx.globalAlpha = 0.85;
      ctx.strokeStyle = mark.color;
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.arc(mark.x, mark.y, 13, 0, Math.PI * 2);
    // A dark rim keeps a light colour, such as white, visible on the pale floor.
    ctx.strokeStyle = '#1b2130';
    ctx.lineWidth = 6;
    ctx.stroke();
    ctx.strokeStyle = mark.color;
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.restore();
  }
  /**
   * A shell in its shooter's colour. The dark rim keeps a light colour, such as white, visible on
   * the pale floor; the rim's outer edge is the shell's real size. Kinds differ by shape, not colour.
   */
  drawShell(shell: Bullet, color: string) {
    const ctx = this.ctx;
    ctx.fillStyle = color;
    ctx.strokeStyle = SHELL_EDGE;
    if (shell.kind === 'homing') {
      ctx.save();
      ctx.translate(shell.x, shell.y);
      ctx.rotate(Math.atan2(shell.vy, shell.vx));
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.moveTo(7, 0);
      ctx.lineTo(-5, -3.5);
      ctx.lineTo(-3, 0);
      ctx.lineTo(-5, 3.5);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
      return;
    }
    const radius =
      shell.kind === 'frag' ? 5 : shell.kind === 'shard' ? SHELL_RADIUS * 0.7 : SHELL_RADIUS;
    const rim = shell.kind === 'shard' ? 0.6 : 0.9;
    ctx.lineWidth = rim;
    ctx.beginPath();
    ctx.arc(shell.x, shell.y, radius - rim / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    if (shell.kind === 'frag') {
      ctx.fillStyle = SHELL_EDGE;
      ctx.beginPath();
      ctx.arc(shell.x, shell.y, 2, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  drawMine(mine: Mine, time: number, game: Game) {
    const ctx = this.ctx,
      armed = mine.armIn <= 0;
    ctx.save();
    ctx.globalAlpha = armed ? 1 : 0.5;
    ctx.fillStyle = POWER_COLORS.mine;
    ctx.strokeStyle = game.tanks[mine.owner]?.color ?? '#ffffff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(mine.x, mine.y, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    if (armed && Math.sin(time * 8) > 0) {
      ctx.fillStyle = '#eb3b5a';
      ctx.beginPath();
      ctx.arc(mine.x, mine.y, 3, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
  /**
   * The path a held laser would take if it fired this instant, traced exactly as Game.fireLaser
   * traces it: off walls up to the weapon's bounce limit, ending at the first tank in the way.
   * Null when the muzzle is pushed into a wall, where the engine refuses to fire.
   */
  laserPath(tank: Tank, game: Game): { points: Point[]; hitsTank: boolean } | null {
    const { map } = game;
    const from = muzzlePosition(tank);
    if (firstWall(map, tank.x, tank.y, from.x - tank.x, from.y - tank.y)) return null;
    const points: Point[] = [{ x: from.x, y: from.y }];
    let { x, y } = from;
    let vx = Math.cos(tank.angle),
      vy = Math.sin(tank.angle),
      remaining: number = WEAPONS.laser.range,
      hitsTank = false;
    for (let bounce = 0; bounce <= WEAPONS.laser.bounces; bounce++) {
      const dx = vx * remaining,
        dy = vy * remaining;
      const wall = firstWall(map, x, y, dx, dy);
      let first = wall ? wall.t : 1;
      for (const other of game.tanks) {
        // The beam cannot hit its own shooter before the first ricochet.
        if (!other.alive || (other.id === tank.id && bounce === 0)) continue;
        const t = sweepTank(x, y, dx, dy, other);
        if (t !== null && t < first) {
          first = t;
          hitsTank = true;
        }
      }
      points.push({ x: x + dx * first, y: y + dy * first });
      if (hitsTank || !wall) break;
      x += dx * wall.t + wall.nx * 0.03;
      y += dy * wall.t + wall.ny * 0.03;
      const normal = vx * wall.nx + vy * wall.ny;
      vx -= 2 * normal * wall.nx;
      vy -= 2 * normal * wall.ny;
      remaining *= 1 - wall.t;
    }
    return { points, hitsTank };
  }
  /** Dashed where the laser would go; drawBeam's solid line takes over once it actually fires. */
  drawLaserSight(tank: Tank, time: number, game: Game) {
    const path = this.laserPath(tank, game);
    if (!path) return;
    const ctx = this.ctx,
      { points } = path,
      end = points[points.length - 1];
    const line = () => {
      ctx.beginPath();
      points.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      ctx.stroke();
    };
    ctx.save();
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'round';
    ctx.globalAlpha = 0.9;
    ctx.setLineDash([9, 7]);
    // The dashes drift away from the muzzle, so the direction of the shot reads at a glance.
    ctx.lineDashOffset = this.reducedMotion ? 0 : -((time * 42) % 16);
    // The beam's own two colours, thinner and broken: the fired beam reads as this line made solid.
    ctx.strokeStyle = POWER_COLORS.laser;
    ctx.lineWidth = 3;
    line();
    ctx.strokeStyle = tank.color;
    ctx.lineWidth = 1.1;
    line();
    ctx.setLineDash([]);
    ctx.fillStyle = POWER_COLORS.laser;
    ctx.strokeStyle = POWER_COLORS.laser;
    ctx.beginPath();
    ctx.arc(end.x, end.y, 3, 0, Math.PI * 2);
    ctx.fill();
    if (path.hitsTank) {
      // A ring where the beam would land on a tank: who is in the line of fire right now.
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(end.x, end.y, 8, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }
  /**
   * A laser winding up. The sight's dashes stop drifting and sit on the path fixed when the trigger
   * was pulled, growing thicker and brighter with a glow at the muzzle until the beam replaces them.
   * The line is cut short at the first tank standing on it now: who is hit unless they move.
   */
  drawLaserCharge(tank: Tank, charging: LaserCharge, game: Game) {
    if (charging.weapon === 'rail') {
      const progress = 1 - Math.max(0, Math.min(1, charging.left / WEAPONS.rail.windup));
      this.drawRailLine(tank, charging.path, game, 0, progress);
      return;
    }
    const points: Point[] = [charging.path[0]];
    let hitsTank = false;
    for (let leg = 1; leg < charging.path.length && !hitsTank; leg++) {
      const from = charging.path[leg - 1],
        to = charging.path[leg];
      const dx = to.x - from.x,
        dy = to.y - from.y;
      let first = 1;
      for (const other of game.tanks) {
        // As when it fires, the beam cannot hit its own shooter before the first ricochet.
        if (!other.alive || (other.id === tank.id && leg === 1)) continue;
        const t = sweepTank(from.x, from.y, dx, dy, other);
        if (t !== null && t < first) {
          first = t;
          hitsTank = true;
        }
      }
      points.push({ x: from.x + dx * first, y: from.y + dy * first });
    }
    const progress = 1 - Math.max(0, Math.min(1, charging.left / WEAPONS.laser.windup));
    const ctx = this.ctx,
      muzzle = points[0],
      end = points[points.length - 1];
    const line = () => {
      ctx.beginPath();
      points.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      ctx.stroke();
    };
    ctx.save();
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'round';
    ctx.setLineDash([9, 7]);
    ctx.strokeStyle = POWER_COLORS.laser;
    ctx.lineWidth = 3 + 2 * progress;
    line();
    ctx.strokeStyle = tank.color;
    ctx.lineWidth = 1.1 + 0.9 * progress;
    line();
    ctx.setLineDash([]);
    ctx.fillStyle = POWER_COLORS.laser;
    ctx.strokeStyle = POWER_COLORS.laser;
    ctx.beginPath();
    ctx.arc(end.x, end.y, 3, 0, Math.PI * 2);
    ctx.fill();
    if (hitsTank) {
      ctx.lineWidth = 2 + progress;
      ctx.beginPath();
      ctx.arc(end.x, end.y, 8, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.globalAlpha = 0.45 + 0.4 * progress;
    ctx.beginPath();
    ctx.arc(muzzle.x, muzzle.y, 4 + 5 * progress, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(muzzle.x, muzzle.y, 1.5 + 2 * progress, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  /** Where a held railgun would fire this instant: from the muzzle straight to the edge of the map. */
  railPath(tank: Tank, game: Game): Point[] {
    const from = muzzlePosition(tank);
    const vx = Math.cos(tank.angle),
      vy = Math.sin(tank.angle);
    const reach = (at: number, speed: number, size: number) =>
      speed > 0 ? (size - at) / speed : speed < 0 ? -at / speed : Infinity;
    const length = Math.max(
      0,
      Math.min(reach(from.x, vx, game.map.width), reach(from.y, vy, game.map.height)),
    );
    return [from, { x: from.x + vx * length, y: from.y + vy * length }];
  }
  /**
   * A railgun's line, through every wall, as wide as its beam will be. While the gun is only held
   * (`progress` null) the band is faint and its dashes drift away from the muzzle; while it winds
   * up they sit still and the band fills in. Every tank standing in the band now is ringed: who is
   * hit unless they move.
   */
  drawRailLine(
    tank: Tank,
    path: readonly Point[],
    game: Game,
    time: number,
    progress: number | null,
  ) {
    const [from, to] = path;
    const dx = to.x - from.x,
      dy = to.y - from.y;
    const ctx = this.ctx;
    const line = () => {
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(to.x, to.y);
      ctx.stroke();
    };
    ctx.save();
    ctx.lineCap = 'butt';
    ctx.strokeStyle = POWER_COLORS.rail;
    ctx.globalAlpha = progress === null ? 0.1 : 0.16 + 0.3 * progress;
    ctx.lineWidth = WEAPONS.rail.radius * 2;
    line();
    ctx.globalAlpha = progress === null ? 0.65 : 0.95;
    ctx.setLineDash([12, 8]);
    ctx.lineDashOffset = progress === null && !this.reducedMotion ? -((time * 42) % 20) : 0;
    ctx.lineWidth = progress === null ? 2.2 : 3 + 3 * progress;
    line();
    ctx.strokeStyle = tank.color;
    ctx.lineWidth = progress === null ? 0.9 : 1.1 + 1.2 * progress;
    line();
    ctx.setLineDash([]);
    ctx.strokeStyle = POWER_COLORS.rail;
    ctx.fillStyle = POWER_COLORS.rail;
    ctx.globalAlpha = 1;
    ctx.lineWidth = 2 + (progress ?? 0);
    for (const other of game.tanks) {
      if (!other.alive || other.id === tank.id) continue;
      if (sweepTank(from.x, from.y, dx, dy, other, WEAPONS.rail.radius) === null) continue;
      ctx.beginPath();
      ctx.arc(other.x, other.y, 28, 0, Math.PI * 2);
      ctx.stroke();
    }
    if (progress !== null) {
      ctx.globalAlpha = 0.45 + 0.4 * progress;
      ctx.beginPath();
      ctx.arc(from.x, from.y, 5 + 7 * progress, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(from.x, from.y, 2 + 3 * progress, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
  drawBeam(beam: Beam) {
    const ctx = this.ctx;
    const line = () => {
      ctx.beginPath();
      beam.points.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      ctx.stroke();
    };
    ctx.save();
    ctx.globalAlpha = Math.min(1, beam.life / 0.25);
    if (beam.width) {
      // A railgun's beam at its true width, white-hot down the middle.
      ctx.lineCap = 'butt';
      ctx.strokeStyle = POWER_COLORS.rail;
      ctx.lineWidth = beam.width;
      line();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = beam.width * 0.5;
      line();
      ctx.strokeStyle = beam.color;
      ctx.lineWidth = beam.width * 0.16;
      line();
      ctx.restore();
      return;
    }
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = POWER_COLORS.laser;
    ctx.lineWidth = 4;
    line();
    ctx.strokeStyle = beam.color;
    ctx.lineWidth = 1.5;
    line();
    ctx.restore();
  }
}
