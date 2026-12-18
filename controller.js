// aimnozzle-1 — battle.training Armor controller, Season 3 (s3.0.1)
// Draft: MBT + APC + engineer + scout (12). APC takes the heavy centre (2x capture),
// MBT anchors firepower, engineer mines/smokes the approaches, scout caps flanks,
// spots and kills drones. Movement follows BFS distance fields computed in hello()
// (passability strictly from rules.terrainSpeed[class] > 0, so buildings class 8 are walls).

const FP = 65536;
const FULL = 4096;

let rules, map, side, W, H;
let objFields = [];      // BFS tile-distance field per hello objective
let centreField = null;  // BFS field from map centre tile
let spawnField = null;   // BFS field from own spawn tile
let spawnXY = null;
let mem = {};            // contact memory: id -> {x,y,kind,hpFrac,heading,speed,tick}
let minedSpots = {};     // engineer id -> true once it has laid its objective mine
let smokedAt = {};       // engineer id -> last tick it smoked

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function clampSteer(d, rate) { return Math.max(-FP, Math.min(FP, Math.round((d / rate) * FP))); }

function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return (rules.terrainSpeed[map.terrain[ty * W + tx]] ?? 0) > 0;
}
function passable(x, y) { return passableTile(Math.floor(x / FP), Math.floor(y / FP)); }

function bfs(sx, sy) {
  const f = new Int32Array(W * H).fill(-1);
  if (!passableTile(sx, sy)) { // snap to nearest passable tile
    let found = false;
    for (let r = 1; r < 8 && !found; r++)
      for (let dx = -r; dx <= r && !found; dx++)
        for (let dy = -r; dy <= r && !found; dy++)
          if (passableTile(sx + dx, sy + dy)) { sx += dx; sy += dy; found = true; }
    if (!found) return f;
  }
  const q = [sy * W + sx]; f[sy * W + sx] = 0;
  for (let i = 0; i < q.length; i++) {
    const cur = q[i], cx = cur % W, cy = (cur / W) | 0, d = f[cur] + 1;
    if (cx > 0 && f[cur - 1] < 0 && passableTile(cx - 1, cy)) { f[cur - 1] = d; q.push(cur - 1); }
    if (cx < W - 1 && f[cur + 1] < 0 && passableTile(cx + 1, cy)) { f[cur + 1] = d; q.push(cur + 1); }
    if (cy > 0 && f[cur - W] < 0 && passableTile(cx, cy - 1)) { f[cur - W] = d; q.push(cur - W); }
    if (cy < H - 1 && f[cur + W] < 0 && passableTile(cx, cy + 1)) { f[cur + W] = d; q.push(cur + W); }
  }
  return f;
}

// Steer a unit toward (gx,gy). If a BFS field for the goal is given, descend its gradient;
// otherwise fan-steer around impassable tiles like the starter. Sets order.steer/throttle.
function moveTo(u, order, gx, gy, field, speedFrac) {
  const spec = rules.units[u.kind];
  const tx = Math.floor(u.x / FP), ty = Math.floor(u.y / FP);
  let want = null;
  if (field) {
    let bestV = Infinity, bx = 0, by = 0;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      if (!dx && !dy) continue;
      const nx = tx + dx, ny = ty + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      if ((dx && dy) && (!passableTile(tx + dx, ty) || !passableTile(tx, ty + dy))) continue; // no corner cutting
      const v = field[ny * W + nx];
      if (v >= 0 && v < bestV) { bestV = v; bx = nx; by = ny; }
    }
    if (bestV !== Infinity) want = angleTo(u.x, u.y, bx * FP + FP / 2, by * FP + FP / 2);
  }
  if (want === null) {
    want = angleTo(u.x, u.y, gx, gy);
    const offsets = [0, 341, -341, 683, -683, 1024, -1024, 1536, -1536];
    for (const off of offsets) {
      const a = (want + off) & (FULL - 1), rad = (a / FULL) * 2 * Math.PI;
      if (passable(u.x + Math.cos(rad) * FP * 1.5, u.y + Math.sin(rad) * FP * 1.5)) { want = a; break; }
    }
  }
  const d = angDiff(u.heading, want);
  order.steer = clampSteer(d, spec.turnRate);
  order.throttle = Math.abs(d) > 512 ? Math.round(FP * 0.25) : Math.round(FP * (speedFrac ?? 1));
  if (u.blocked) { order.throttle = -FP; order.steer = FP; }
}

function stopOrder(order) { order.throttle = 0; order.steer = 0; }

// predicted position of a contact after t ticks (heading/speed from observation)
function leadPos(c, t) {
  const rad = (c.heading / FULL) * 2 * Math.PI;
  return [c.x + Math.cos(rad) * c.speed * t, c.y + Math.sin(rad) * c.speed * t];
}

// true if a friendly unit (other than the shooter) sits close to the line shooter->(tx,ty)
function laneBlocked(u, tx, ty, allies) {
  const dx = tx - u.x, dy = ty - u.y, len2 = dx * dx + dy * dy;
  if (len2 <= 0) return false;
  for (const f of allies) {
    if (!f.alive || f.id === u.id || f.kind === "drone") continue;
    let t = ((f.x - u.x) * dx + (f.y - u.y) * dy) / len2;
    if (t < 0.15 || t > 1.05) continue;
    const px = u.x + dx * t, py = u.y + dy * t;
    if (dist(f.x, f.y, px, py) < FP * 1.3) return true;
  }
  return false;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "scout", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side; W = map.width; H = map.height;
    mem = {}; minedSpots = {}; smokedAt = {};
    objFields = (h.objectives || []).map(o => bfs(Math.floor(o.x / FP), Math.floor(o.y / FP)));
    centreField = bfs(W >> 1, H >> 1);
    const sp = map.spawns[side];
    spawnXY = [sp[0] * FP + FP / 2, sp[1] * FP + FP / 2];
    spawnField = bfs(sp[0], sp[1]);
  },

  tick(o) {
    const orders = [];
    const allies = o.units;
    // refresh contact memory
    for (const c of o.contacts) mem[c.id] = { x: c.x, y: c.y, kind: c.kind, hpFrac: c.hpFrac, heading: c.heading, speed: c.speed, tick: o.tick };
    for (const id in mem) if (o.tick - mem[id].tick > 400) delete mem[id];

    // focus target: visible contact with the best kill value (weak + dangerous first)
    let focus = null, focusScore = Infinity;
    for (const c of o.contacts) {
      const danger = c.kind === "mbt" || c.kind === "missile" ? 0 : c.kind === "artillery" ? 8192 : 16384;
      const s = c.hpFrac + danger;
      if (s < focusScore) { focusScore = s; focus = c; }
    }
    const centreOpen = o.tick >= ((rules.objectives && rules.objectives.centreOpensAt) || 500);

    // objective roles: index of heaviest objective and of the centre (max weight)
    let centreIdx = -1, heavyW = -1;
    (o.objectives || []).forEach((ob, i) => { if (ob.weight > heavyW) { heavyW = ob.weight; centreIdx = i; } });

    for (const u of allies) {
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const gun = spec.gun;

      // nearest visible contact + nearest drone contact
      let near = null, nearD = Infinity, droneC = null, droneD = Infinity;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        if (d < nearD) { nearD = d; near = c; }
        if (c.kind === "drone" && d < droneD) { droneD = d; droneC = c; }
      }
      const myTarget = (focus && dist(u.x, u.y, focus.x, focus.y) <= gun.maxRange * 1.15) ? focus : near;
      const tD = myTarget ? dist(u.x, u.y, myTarget.x, myTarget.y) : Infinity;

      // artillery dodge: a shell landing close -> move away from its centre
      let dodge = null;
      for (const s of o.incoming || []) if (dist(u.x, u.y, s.x, s.y) < FP * 3.5) { dodge = s; break; }

      // default objective assignment
      let goalIdx = -1, goalW = -1;
      (o.objectives || []).forEach((ob, i) => {
        if (ob.owner === side && ob.state === "held") return;
        let w = ob.weight;
        if (u.kind === "apc" && i === centreIdx) w += 100;              // APC lives on the centre
        if (u.kind === "scout" && i !== centreIdx) w += 2;              // scout prefers flanks
        if ((u.kind === "mbt" || u.kind === "engineer") && i === centreIdx) w += 3;
        w -= dist(u.x, u.y, ob.x, ob.y) / FP / 60;
        if (w > goalW) { goalW = w; goalIdx = i; }
      });
      const goal = goalIdx >= 0 ? o.objectives[goalIdx] : null;
      const goalField = goalIdx >= 0 ? objFields[goalIdx] : centreField;
      const onGoal = goal ? dist(u.x, u.y, goal.x, goal.y) <= goal.radius * 0.55 : false;

      if (dodge && o.canMove) {
        moveTo(u, order, u.x * 2 - dodge.x, u.y * 2 - dodge.y, null, 1);
      } else if (u.kind === "drone") {
        // spotter: hover over the goal objective / focus, keep clear of anti-air hulls
        let gx = goal ? goal.x : (focus ? focus.x : W * FP / 2), gy = goal ? goal.y : (focus ? focus.y : H * FP / 2);
        let threat = null, thD = Infinity;
        for (const c of o.contacts) if (c.kind === "scout" || c.kind === "apc") { const d = dist(u.x, u.y, c.x, c.y); if (d < thD) { thD = d; threat = c; } }
        if (threat && thD < FP * 16) { gx = u.x * 2 - threat.x; gy = u.y * 2 - threat.y; }
        if (o.canMove && dist(u.x, u.y, gx, gy) > FP * 2) moveTo(u, order, gx, gy, null, 1); else stopOrder(order);
      } else if (u.kind === "artillery") {
        if (near && nearD < gun.minRange * 1.4) { if (o.canMove) moveTo(u, order, spawnXY[0], spawnXY[1], spawnField, 1); }
        else if (goal && !onGoal && dist(u.x, u.y, goal.x, goal.y) > FP * 18 && o.canMove) moveTo(u, order, goal.x, goal.y, goalField, 0.7);
        else stopOrder(order);
        if (myTarget && u.reload === 0 && u.ammo !== 0 && tD >= gun.minRange && tD <= gun.maxRange * 0.95) {
          const ft = 40 + (tD / FP); // 2 s + 0.05 s per tile
          const [lx, ly] = leadPos(myTarget, ft);
          order.fire = [Math.round(lx), Math.round(ly)];
        } else if (near && spec.secondary && u.reload2 === 0 && nearD <= spec.secondary.maxRange) {
          order.aimAt = [near.x, near.y];
          if (Math.abs(angDiff(u.turret, angleTo(u.x, u.y, near.x, near.y))) <= spec.secondary.aimTolerance) order.fire = true;
        }
      } else if (u.kind === "missile") {
        if (focus) order.target = focus.id;
        const band = focus ? dist(u.x, u.y, focus.x, focus.y) : Infinity;
        if (o.canMove) {
          if (focus && band > FP * 30) moveTo(u, order, focus.x, focus.y, null, 1);
          else if (focus && band < FP * 10) moveTo(u, order, u.x * 2 - focus.x, u.y * 2 - focus.y, null, 0.8);
          else if (!focus && goal && !onGoal) moveTo(u, order, goal.x, goal.y, goalField, 0.8);
          else stopOrder(order);
        }
        if (focus && u.reload === 0 && u.ammo !== 0 && u.lockTarget === focus.id && u.lockTicks >= gun.lockTicks && band >= gun.minRange && band <= gun.maxRange) order.fire = true;
        if (focus) { order.aimAt = [focus.x, focus.y]; order.target = focus.id; }
      } else {
        // ground combat hulls: mbt, apc, scout, engineer
        const isCapper = u.kind === "apc" || u.kind === "scout";
        let engage = myTarget && tD <= gun.maxRange * 1.05;
        if (u.kind === "engineer") engage = near && nearD <= (spec.secondary ? spec.secondary.maxRange : 0);
        if (o.canMove) {
          if (u.kind === "scout" && near && (near.kind === "mbt" || near.kind === "missile") && nearD < FP * 11) {
            moveTo(u, order, u.x * 2 - near.x, u.y * 2 - near.y, null, 1); // scouts do not duel MBTs
          } else if (engage && u.kind === "mbt" && myTarget && myTarget.kind === "missile" && tD > FP * 7) {
            moveTo(u, order, myTarget.x, myTarget.y, null, 1); // close inside the missile carrier's min range, where it cannot fire back
          } else if (engage && u.kind === "mbt" && tD <= gun.maxRange * 0.85) {
            stopOrder(order); // halted = no move dispersion, best accuracy
          } else if (engage && u.kind !== "mbt" && onGoal) {
            stopOrder(order);
          } else if (myTarget && tD > gun.maxRange * 0.9 && u.kind !== "apc") {
            moveTo(u, order, myTarget.x, myTarget.y, null, 1);
          } else if (goal && !onGoal) {
            if (u.kind === "apc" && !centreOpen && goalIdx === centreIdx && dist(u.x, u.y, goal.x, goal.y) < FP * 8) stopOrder(order); // stage at the centre edge until it opens
            else moveTo(u, order, goal.x, goal.y, goalField, 1);
          } else if (goal && onGoal) {
            stopOrder(order);
          } else if (myTarget) {
            moveTo(u, order, myTarget.x, myTarget.y, null, 1);
          } else stopOrder(order);
        }
        // engineer abilities: mine the objective once, smoke when pressed
        if (u.kind === "engineer" && u.charges) {
          if (goal && onGoal && !minedSpots[u.id] && u.charges.mine > 0) { order.ability = "mine"; minedSpots[u.id] = true; }
          else if (near && nearD < FP * 9 && u.charges.smoke > 0 && o.tick - (smokedAt[u.id] || -9999) > 400) { order.ability = "smoke"; smokedAt[u.id] = o.tick; }
        }
        // weapons
        const tgt = u.kind === "scout" && droneC && droneD <= gun.maxRange ? droneC : myTarget;
        if (tgt) {
          const d2 = dist(u.x, u.y, tgt.x, tgt.y);
          if (gun.mode === "direct") {
            const ft = gun.shellSpeed > 0 ? d2 / gun.shellSpeed : 0;
            const [lx, ly] = leadPos(tgt, ft);
            order.aimAt = [Math.round(lx), Math.round(ly)];
            const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, lx, ly))) <= gun.aimTolerance;
            if (u.reload === 0 && aimed && d2 <= gun.maxRange && !laneBlocked(u, lx, ly, allies)) order.fire = true;
          } else if (spec.secondary && u.reload2 === 0 && d2 <= spec.secondary.maxRange) {
            order.aimAt = [tgt.x, tgt.y]; // engineer's MG rides the hull; aimAt is ignored, fire straight
            if (Math.abs(angDiff(u.heading, angleTo(u.x, u.y, tgt.x, tgt.y))) <= 200) order.fire = true;
          }
        }
        void isCapper;
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
