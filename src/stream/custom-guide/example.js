// 坦克大战：自己的坦克程序（示例）
//
// 在网页的选人页，“自己的程序”那一栏点“上传”，选这个文件，再把它拖上座位，就能和各家 AI 打。
// 怎么写、能看到什么、规则是什么：点“自己的程序”旁边的“怎么写？”。
//
// 这一份会：躲飞过来的子弹和蓄力中的激光、电磁炮；看得见敌人就转过去，算好打得中再开火；
// 看不见就沿着迷宫的路去找最近的敌人；带着神圣护盾、磁场、迷彩的话，子弹快打到时打开。
// 打得不算强，是个能跑的起点，改它或者整个换掉都行。

/** 场上和战绩表里显示的名字，最多 12 个字。 */
export const name = '示例坦克';

/** 一次计划管几帧（每秒 120 帧）。越短反应越快，但每次都要在 10 毫秒内算完。 */
const TICKS = 6;
/** 坦克转向有多快（弧度每秒）。网页上所有坦克都一样。 */
const TURN_RATE = 3.9;

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
/** 从角度 from 转到角度 to，最近要转多少（-π 到 π，正数是向右转）。 */
const angleTo = (from, to) => Math.atan2(Math.sin(to - from), Math.cos(to - from));
/** 点 p 到线段 a-b 的距离。 */
function distanceToSegment(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = dx * dx + dy * dy;
  const t = length ? clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / length, 0, 1) : 0;
  return Math.hypot(a.x + dx * t - p.x, a.y + dy * t - p.y);
}

/**
 * 这颗子弹接下来 seconds 秒里会不会打到 me（假设 me 不动）。碰墙照样反弹：自己打出去的子弹弹回来最要命。
 * 打得到就返回 { time: 几秒后, x, y, vx, vy: 那时子弹的位置和速度 }，打不到返回 null。
 * 只按格子的四面墙算反弹，墙头、墙角不精确，够躲子弹用。
 */
function bulletHits(world, bullet, me, seconds) {
  const size = world.rules.cellSize;
  const { cols, rows, cells } = world.map;
  const step = 1 / 120;
  const edge = 6; // 子弹中心离墙线这么近就算碰墙（墙半宽 3 + 子弹半径 2.7）
  let { x, y, vx, vy } = bullet;
  // 自己的子弹弹过墙才打得到自己。
  let harmless = bullet.owner === me.id && bullet.bounces === 0;
  for (let time = step; time <= seconds; time += step) {
    const col = clamp(Math.floor(x / size), 0, cols - 1);
    const row = clamp(Math.floor(y / size), 0, rows - 1);
    const [north, east, south, west] = cells[row * cols + col].walls;
    let nx = x + vx * step;
    let ny = y + vy * step;
    if (
      (vx > 0 && east && nx > (col + 1) * size - edge) ||
      (vx < 0 && west && nx < col * size + edge)
    ) {
      vx = -vx;
      nx = x;
      harmless = false;
    }
    if (
      (vy > 0 && south && ny > (row + 1) * size - edge) ||
      (vy < 0 && north && ny < row * size + edge)
    ) {
      vy = -vy;
      ny = y;
      harmless = false;
    }
    x = nx;
    y = ny;
    if (!harmless && Math.hypot(x - me.x, y - me.y) < 22) return { time, x, y, vx, vy };
  }
  return null;
}

export default class MyTank {
  constructor() {
    // 每局开始都会新建一次。这一局里要记住的东西放在 this 上。
    this.target = null;
  }

  /**
   * 每次上一段计划走完，游戏就来问一次：接下来怎么开。
   * observe() 拿到此刻的整个战场；返回一段计划（一段或几段操作，每段管几帧）。
   */
  decide({ observe }) {
    const world = observe();
    const me = world.self;

    // 正在给激光、电磁炮蓄力时车动不了，什么都不用做。
    if (me.charging) return { segments: [{ ticks: TICKS }] };

    const danger = this.findDanger(world);
    let steer = 0;
    let throttle = 0;
    let fire = false;

    if (danger) {
      // 躲：朝和危险方向垂直、离开它的那一边开。车头不对的话倒着开，省掉掉头的时间。
      let wanted = danger.away;
      let forward = true;
      if (Math.abs(angleTo(me.angle, wanted)) > Math.PI / 2) {
        wanted += Math.PI;
        forward = false;
      }
      const turn = angleTo(me.angle, wanted);
      steer = this.steerFor(turn);
      throttle = Math.abs(turn) < 0.9 ? (forward ? 1 : -1) : 0;
    } else {
      const visible = world.enemies
        .filter((enemy) => world.lineOfSight(me, enemy))
        .sort((a, b) => distance(a, me) - distance(b, me))[0];
      if (visible) {
        // 打：往它要走到的地方瞄（子弹飞过去要时间），隔着一段距离打。
        const lead = Math.min(0.6, distance(me, visible) / world.rules.shellSpeed);
        const aim = { x: visible.x + visible.vx * lead, y: visible.y + visible.vy * lead };
        const turn = angleTo(me.angle, Math.atan2(aim.y - me.y, aim.x - me.x));
        steer = this.steerFor(turn);
        const gap = distance(me, visible);
        throttle = Math.abs(turn) > 0.6 ? 0 : gap > 230 ? 0.8 : gap < 110 ? -0.6 : 0;
      } else {
        // 找：沿着迷宫里的路，去最近的敌人那里；路上近处有道具就先去捡。
        const goal = this.nearbyPowerup(world) ?? this.nearestEnemy(world);
        if (goal) {
          const next = this.nextWaypoint(world, goal);
          const turn = angleTo(me.angle, Math.atan2(next.y - me.y, next.x - me.x));
          steer = this.steerFor(turn);
          throttle = Math.abs(turn) < 0.35 ? 1 : Math.abs(turn) < 0.9 ? 0.4 : 0;
        }
      }
      // 只要现在这个方向打出去，第一个碰到的是敌人，就开火。
      fire = this.shotHitsEnemy(world);
    }

    // 卡在墙上了：倒车、打方向。
    if (me.stuck > 0.5) {
      throttle = -0.8;
      steer = 1;
    }

    // 身上带着神圣护盾、磁场或迷彩，子弹马上就到的时候打开。
    const use = Boolean(me.kit && danger && danger.time < 0.4);

    return {
      segments: [
        {
          ticks: TICKS,
          steer,
          throttle,
          fire: fire ? 'once' : undefined,
          use: use ? 'once' : undefined,
        },
      ],
    };
  }

  /** 要转 turn 弧度的话，这一段计划里方向盘打多少，正好转到不过头。 */
  steerFor(turn) {
    if (Math.abs(turn) < 0.02) return 0;
    return clamp(turn / (TURN_RATE * (TICKS / 120)), -1, 1);
  }

  /** 最要紧的危险：快打到自己的子弹，或者自己站在蓄力中的激光、电磁炮线上。没有就是 null。 */
  findDanger(world) {
    const me = world.self;
    let worst = null;
    for (const bullet of world.bullets) {
      const hit = bulletHits(world, bullet, me, 1.2);
      if (hit && (!worst || hit.time < worst.time)) {
        // 离开子弹那条线：往“自己在线的哪一边”那边垂直走。
        const side = (me.x - hit.x) * -hit.vy + (me.y - hit.y) * hit.vx;
        const away = Math.atan2(hit.vy, hit.vx) + (side >= 0 ? Math.PI / 2 : -Math.PI / 2);
        worst = { time: hit.time, away };
      }
    }
    for (const tank of world.tanks) {
      const charge = tank.charging;
      if (!charge || tank.id === me.id) continue;
      const path = charge.path;
      for (let i = 0; i + 1 < path.length; i++) {
        if (distanceToSegment(me, path[i], path[i + 1]) > (charge.radius ?? 3) + 14) continue;
        const along = Math.atan2(path[i + 1].y - path[i].y, path[i + 1].x - path[i].x);
        const side = (me.x - path[i].x) * -Math.sin(along) + (me.y - path[i].y) * Math.cos(along);
        const away = along + (side >= 0 ? Math.PI / 2 : -Math.PI / 2);
        if (!worst || charge.left < worst.time) worst = { time: charge.left, away };
        break;
      }
    }
    return worst;
  }

  /** 现在炮口这个方向开火，打中的第一辆车是不是敌人（不是自己、不是队友）。 */
  shotHitsEnemy(world) {
    const me = world.self;
    // 自己刚打出的破片弹离得太近时不开火：下一次开火会把它就地引爆。
    const ownFrag = world.bullets.find(
      (bullet) => bullet.owner === me.id && bullet.kind === 'frag' && distance(bullet, me) < 90,
    );
    if (ownFrag) return false;
    // 只打直线（0 次反弹）。改成 1 能打弹墙的球，但敌人一躲开，球弹回来常常打到自己。
    const hit = world.predictShot(me.angle, 0);
    if (!hit || hit.id === me.id) return false;
    const tank = world.tanks.find((each) => each.id === hit.id);
    return Boolean(tank && tank.team !== me.team && hit.distance < 500);
  }

  nearestEnemy(world) {
    const me = world.self;
    return [...world.enemies].sort((a, b) => distance(a, me) - distance(b, me))[0] ?? null;
  }

  /** 看得见、离得近（200 像素内）的道具。 */
  nearbyPowerup(world) {
    const me = world.self;
    return (
      world.powerups.find((item) => distance(item, me) < 200 && world.lineOfSight(me, item)) ?? null
    );
  }

  /** 去 goal 的路上，下一个该开到的格子中心。 */
  nextWaypoint(world, goal) {
    const me = world.self;
    const size = world.rules.cellSize;
    const route = world.findPath(world.cellAt(me.x, me.y), world.cellAt(goal.x, goal.y));
    if (route.length < 2) return goal;
    const centre = (id) => {
      const cell = world.map.cells[id];
      return { x: (cell.x + 0.5) * size, y: (cell.y + 0.5) * size };
    };
    // 已经快到下一格中心了，就直接看再下一格，拐弯更顺。
    const next = centre(route[1]);
    if (route.length > 2 && distance(next, me) < size * 0.35) return centre(route[2]);
    return next;
  }
}
