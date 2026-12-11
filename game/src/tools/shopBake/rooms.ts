import * as THREE from 'three';
import {
  backWallGarland,
  box,
  checker,
  cyl,
  damask,
  garland,
  group,
  mat,
  marble,
  mesh,
  paint,
  pendant,
  planks,
  pressedTin,
  ROOM,
  sequence,
  shell,
  sprigs,
  stripes,
  tiles,
  turned,
  wreath,
} from './kit';
import * as O from './optical';
import * as P from './props';

const { C } = P;

/**
 * The shop interiors baked into the shop-window atlas, in atlas order (row
 * by row from the top left): sixteen shops, then the Academy Optical
 * clinic's four rooms (the atlas's fifth row, shown only behind the clinic
 * storefronts; see world/OpticalClinicsPlan.ts). Each recipe dresses the room box
 * (kit.ts `ROOM`) so its trade reads at a glance through a window at chase-
 * cam distance: a hero fixture on the back wall, a signature colour, goods
 * on the side walls, warm pendant lamps and Christmas greenery.
 *
 * Interior mapping projects the room onto its box faces, so heroes stand
 * against the back and side walls, and the floor in front holds only flat
 * things (rugs, tiles); anything standing mid-room would smear as the
 * viewer moves.
 */

/** What a recipe can use besides the kit: the game's own models, normalised. */
export interface RoomContext {
  /** A fresh copy of a game model (public/models/<id>.glb), scaled to `height` m, feet at y = 0. */
  model(id: string, height: number): THREE.Object3D;
}

/** One shop: its name (for the bake log) and the builder. */
export interface ShopRecipe {
  name: string;
  build(room: THREE.Group, ctx: RoomContext): void;
}

const { width: W, height: H, depth: D } = ROOM;
/** Back-wall face (z) and side-wall faces (x). */
const BACK = -D;
const LEFT = -W / 2;
const RIGHT = W / 2;

/** Places a fixture against the left (+1: right) wall, facing into the room, centred at depth z. */
function onSide(side: -1 | 1, z: number, object: THREE.Object3D): THREE.Object3D {
  object.position.set(side * W / 2, object.position.y, z);
  object.rotation.y = -side * Math.PI / 2;
  return object;
}

/** A rectangular rug on the floor (flat, so it holds up under interior mapping). */
function rug(width: number, depth: number, z: number, field: THREE.ColorRepresentation, border: THREE.ColorRepresentation): THREE.Group {
  const g = new THREE.Group();
  const texture = paint(256, 256, (c, w, h) => {
    c.fillStyle = `#${new THREE.Color(border).getHexString()}`;
    c.fillRect(0, 0, w, h);
    c.fillStyle = `#${new THREE.Color(field).getHexString()}`;
    c.fillRect(22, 22, w - 44, h - 44);
    c.strokeStyle = `#${new THREE.Color(border).getHexString()}`;
    c.lineWidth = 6;
    c.strokeRect(46, 46, w - 92, h - 92);
    c.beginPath();
    c.moveTo(w / 2, 70);
    c.lineTo(w - 70, h / 2);
    c.lineTo(w / 2, h - 70);
    c.lineTo(70, h / 2);
    c.closePath();
    c.stroke();
  });
  texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
  const m = mesh(new THREE.PlaneGeometry(width, depth), mat(0xffffff, { map: texture }), 0, 0.005, z);
  m.rotation.x = -Math.PI / 2;
  g.add(m);
  return g;
}

/** Two pendant lamps over the shop, the classic pair. */
function lamps(room: THREE.Group, shade: THREE.ColorRepresentation = C.green, z = -1.25, spread = 0.75, intensity = 3.2): void {
  room.add(pendant(-spread, z, 0.5, shade, intensity), pendant(spread, z, 0.5, shade, intensity));
}

/** Gifts from the game's model, stacked in a small pile at (x, z). */
function gifts(ctx: RoomContext, x: number, z: number, count = 3, size = 0.26): THREE.Group {
  const g = group(x, 0, z);
  const offsets = [[0, 0, 0], [0.24, 0, 0.06], [0.1, 1, 0.02], [-0.22, 0, 0.08], [0.34, 0, -0.12]];
  for (let k = 0; k < count; k++) {
    const [dx, level, dz] = offsets[k];
    const gift = ctx.model('gift', size * (1 - k * 0.12));
    gift.position.set(dx * size * 3, level * size * 0.85, dz * size * 3);
    gift.rotation.y = k * 0.7;
    g.add(gift);
  }
  return g;
}

export const SHOPS: ShopRecipe[] = [
  {
    // Toy shop: rocking horse and teddies, toy shelves, a nutcracker guard and a tree.
    name: 'toy shop',
    build(room, ctx) {
      room.add(shell({ wall: stripes([['#2f5a3a', 22], ['#3a6a46', 10], ['#e8d6a8', 4]]), floor: planks('#8a5a32', '#3a2414'), ceiling: pressedTin('#e8dcc0', '#b8a888'), wainscot: C.oxblood, trim: C.cream }));
      const toys: P.ShelfFiller = (g, x0, width, y, z, row) => {
        const random = sequence(row + 3);
        let x = x0 + 0.12;
        while (x < x0 + width - 0.1) {
          const pick = random();
          if (pick < 0.3) g.add(group(x, y, z, 0, P.teddy([0xa86e3a, 0xd8b078, 0x6a4a3a][row % 3], [C.red, C.green, C.navy][Math.floor(random() * 3)], 0.6)));
          else if (pick < 0.55) g.add(group(x, y, z, 0, P.toyDrum([C.red, C.navy, C.green][Math.floor(random() * 3)], 0.07)));
          else if (pick < 0.8) for (let k = 0; k < 3; k++) g.add(box(0.07, 0.07, 0.07, mat([C.red, C.mustard, C.navy, C.green][(k + row) % 4]), x - 0.05 + k * 0.05, y + (k === 1 ? 0.07 : 0), z));
          else {
            const soldier = ctx.model('nutcracker', 0.26);
            soldier.position.set(x, y, z);
            g.add(soldier);
          }
          x += 0.2;
        }
      };
      room.add(group(0, 0, BACK, 0, P.shelving(2.2, 2.3, 0.32, 4, C.walnut, toys)));
      room.add(onSide(-1, -1.3, P.shelving(1.5, 2.1, 0.3, 3, C.walnut, toys)));
      const horse = P.rockingHorse(C.cream);
      horse.position.set(0.85, 0, -1.25);
      horse.rotation.y = -Math.PI / 2 + 0.5;
      horse.scale.setScalar(1.15);
      room.add(horse);
      const guard = ctx.model('nutcracker', 1.15);
      guard.position.set(-0.95, 0, -0.35);
      guard.rotation.y = 0.5;
      room.add(guard);
      const tree = ctx.model('xmas-tree', 1.6);
      tree.position.set(1.08, 0, -2.0);
      room.add(tree);
      room.add(gifts(ctx, 0.55, -1.95, 4));
      room.add(rug(1.8, 1.2, -1.1, C.navy, C.mustard));
      room.add(backWallGarland());
      lamps(room, C.red);
    },
  },
  {
    // Bakery: glass case of cakes, bread racks behind, gingerbread houses.
    name: 'bakery',
    build(room) {
      room.add(shell({ wall: stripes([['#f1e4c8', 18], ['#e7c9a8', 18]]), floor: checker('#efe6d2', '#7e2424'), floorTile: 0.5, ceiling: pressedTin('#f4ead6', '#c8b898'), wainscot: 0xd8b078, trim: C.walnut }));
      const bread: P.ShelfFiller = (g, x0, width, y, z, row) => {
        for (let x = x0 + 0.16; x < x0 + width - 0.12; x += 0.3) {
          if (row % 2 === 0) for (const dz of [-0.05, 0.06]) g.add(group(x, y, z + dz, 0, P.loaf(0.26, row === 0 ? 0xa8642c : 0xc8843a)));
          else for (let k = 0; k < 3; k++) g.add(group(x - 0.08 + k * 0.08, y, z, 0, cyl(0.035, 0.045, 0.06, mat(0xc88a46))));
        }
      };
      room.add(group(0, 0, BACK, 0, P.shelving(2.6, 2.2, 0.34, 4, C.walnut, bread)));
      const cakes = (g: THREE.Group, y: number): void => {
        const icings = [0xf4d0d8, C.white, 0x9ad0a0, 0xf2d28a, 0x6a3a2a];
        for (let k = 0; k < 5; k++) g.add(group(-0.9 + k * 0.45, y, 0, 0, P.cake(icings[k], k === 4 ? 0x4a2a1a : 0xe8c890, k % 2 === 0 ? 2 : 1, 0.12)));
      };
      room.add(group(0, 0, -1.6, 0, P.glassCase(2.3, 1.05, 0.55, C.walnut, cakes)));
      room.add(group(-0.4, 1.05, -1.6, 0, P.gingerbreadHouse(0.28)), group(0.45, 1.05, -1.62, 0.3, P.gingerbreadHouse(0.22)));
      room.add(group(0.95, 1.05, -1.55, 0, P.cashRegister()));
      room.add(onSide(1, -0.9, P.shelving(1.2, 1.8, 0.3, 3, C.walnut, bread)));
      room.add(onSide(-1, -0.9, P.shelving(1.2, 1.8, 0.3, 3, C.walnut, bread)));
      room.add(wreath(0, 2.55, BACK + 0.36, 0.2));
      room.add(backWallGarland(H - 0.3, 2));
      lamps(room, C.cream);
    },
  },
  {
    // Candy shop: walls of sweet jars, giant candy canes and lollipops.
    name: 'candy shop',
    build(room) {
      room.add(shell({ wall: stripes([['#f4d6dc', 20], ['#f8ece8', 12], ['#c22a2a', 4]]), floor: checker('#f6efe4', '#2f5a3a'), floorTile: 0.4, ceiling: pressedTin('#f8eee4', '#d8b8b8'), wainscot: 0xa83a4a, trim: C.white }));
      const jars: P.ShelfFiller = (g, x0, width, y, z, row) => {
        const fills = [0xe24a5a, 0xf2c14e, 0x5aa86a, 0x6a8ad6, 0xf08a3a, 0xd86ab8, C.white];
        let k = row * 2;
        for (let x = x0 + 0.09; x < x0 + width - 0.07; x += 0.17) g.add(group(x, y, z, 0, P.jar(fills[k++ % fills.length], 0.24, 0.07, [C.red, C.green, C.mustard][k % 3])));
      };
      room.add(group(0, 0, BACK, 0, P.shelving(2.4, 2.4, 0.3, 5, C.white, jars, 0.35)));
      room.add(onSide(-1, -1.25, P.shelving(1.7, 2.2, 0.28, 4, C.white, jars, 0.35)));
      room.add(onSide(1, -1.25, P.shelving(1.7, 2.2, 0.28, 4, C.white, jars, 0.35)));
      room.add(group(0, 0, -1.55, 0, P.counter(1.6, 0.95, 0.5, 0xa83a4a, C.white)));
      for (const [x, h] of [[-0.6, 0.38], [-0.35, 0.3], [0.45, 0.42]]) room.add(group(x, 0.95, -1.5, 0, P.lollipop(['#f6f0e8', '#d02a3a'], 0.08, h)));
      room.add(group(0.05, 0.95, -1.55, 0, P.jar(0xe24a5a, 0.34, 0.11)));
      for (const [x, z, h] of [[-1.15, -0.25, 1.4], [1.15, -0.3, 1.3]] as [number, number, number][]) room.add(turned(group(x, 0, z, 0, P.candyCane(h, 0.05)), 0, x > 0 ? Math.PI : 0, 0));
      room.add(backWallGarland(H - 0.28, 3));
      lamps(room, 0xd85a7a);
    },
  },
  {
    // Butcher: white tile, hams on the rail, marble block counter, sausage swags.
    name: 'butcher',
    build(room) {
      room.add(shell({ wall: tiles('#f2efe8', '#a8b0b0'), wallTile: 0.6, floor: checker('#f0ece4', '#1a1a1e'), floorTile: 0.5, ceiling: pressedTin('#ecebe4', '#b8b8b0'), wainscot: null, trim: C.green }));
      // Green tile dado band.
      room.add(box(W, 0.12, 0.02, mat(C.green), 0, 1.15, BACK + 0.01));
      room.add(P.meatRail(2.6, 2.32, BACK + 0.35));
      const random = sequence(9);
      for (let x = -1.1; x <= 1.15; x += 0.32) {
        const h = P.ham(0.9 + random() * 0.25);
        h.position.set(x, 2.3, BACK + 0.35);
        h.rotation.y = random() * 2;
        room.add(h);
      }
      for (const [x, z] of [[-0.6, BACK + 0.12], [0.6, BACK + 0.12]]) {
        const s = P.sausages(1.0, 0.25);
        s.position.set(x, 1.55, z);
        room.add(s);
      }
      const block = new THREE.Group();
      block.add(box(1.9, 0.92, 0.6, mat(0xe8e2d4)));
      block.add(box(1.96, 0.06, 0.66, mat(0xffffff, { map: marble('#f2eee6', '#b8b4ac') }), 0, 0.92));
      block.add(box(1.94, 0.04, 0.02, mat(C.chrome), 0, 0.8, 0.31));
      room.add(group(0, 0, -1.45, 0, block));
      // Joints on the counter: a rib roast and a plucked bird.
      room.add(group(-0.5, 0.98, -1.45, 0, turned(mesh(new THREE.CapsuleGeometry(0.09, 0.18, 4, 10), mat(0x9a3a2a)), 0, 0, Math.PI / 2)));
      room.add(group(0.1, 0.98, -1.45, 0, mesh(new THREE.SphereGeometry(0.13, 12, 10), mat(0xe8c8a0), 0, 0.09, 0)));
      room.add(group(0.7, 0.98, -1.42, 0, P.cashRegister()));
      const glass = P.mirror(0.9, 1.0, C.green);
      glass.position.y = 1.7;
      room.add(onSide(1, -1.0, glass));
      room.add(wreath(-1.2, 1.75, BACK + 0.06, 0.22));
      room.add(backWallGarland(H - 0.25, 3));
      room.add(pendant(-0.7, -1.3, 0.55, C.white, 3.6), pendant(0.7, -1.3, 0.55, C.white, 3.6));
    },
  },
  {
    // Hardware: pegboard of tools, sleds and shovels, lanterns, nail barrels.
    name: 'hardware',
    build(room) {
      const peg = paint(128, 128, (c, w, h) => {
        c.fillStyle = '#b8935a';
        c.fillRect(0, 0, w, h);
        c.fillStyle = '#6a4a28';
        for (let x = 8; x < w; x += 16) for (let y = 8; y < h; y += 16) c.fillRect(x - 2, y - 2, 4, 4);
      });
      room.add(shell({ wall: peg, wallTile: 0.6, floor: planks('#6a4a2a', '#2a1a0e', 5), ceiling: planks('#8a6a4a', '#3a2a1a', 9), wainscot: C.green, trim: C.darkWood }));
      const kinds: ('saw' | 'hammer' | 'wrench' | 'axe')[] = ['saw', 'hammer', 'wrench', 'axe', 'hammer', 'saw', 'wrench'];
      const scaledTool = (kind: 'saw' | 'hammer' | 'wrench' | 'axe'): THREE.Group => {
        const t = P.tool(kind);
        t.scale.setScalar(1.4);
        return t;
      };
      kinds.forEach((kind, k) => room.add(group(-1.12 + k * 0.37, 2.55, BACK + 0.02, 0, scaledTool(kind))));
      for (let k = 0; k < 4; k++) room.add(group(0.1 + k * 0.32, 1.75, BACK + 0.02, 0, P.tool('shovel')));
      // A pyramid of paint tins (the hardware window's colour), a sled for the season and a coil of rope.
      const paints = [C.red, C.green, C.navy, C.mustard, C.cream, C.red, C.green, C.navy, C.mustard, C.red];
      let can = 0;
      for (let row = 0; row < 4; row++) {
        for (let k = 0; k < 4 - row; k++) room.add(group(-1.0 + k * 0.21 + row * 0.105, row * 0.17, BACK + 0.3, 0, P.tin(paints[can++], 0.16, 0.095)));
      }
      const s = P.sled(C.red);
      s.scale.setScalar(1.25);
      room.add(group(-0.05, 0, BACK + 0.1, 0, s));
      for (let k = 0; k < 4; k++) room.add(group(0.45, 0.04 + k * 0.05, BACK + 0.35, 0, turned(mesh(new THREE.TorusGeometry(0.15, 0.03, 6, 20), mat(0xc8a870)), Math.PI / 2)));
      const goods: P.ShelfFiller = (g, x0, width, y, z, row) => {
        for (let x = x0 + 0.1; x < x0 + width - 0.08; x += 0.2) {
          if (row === 1) g.add(group(x, y, z, 0, P.lantern(Math.round(x * 10) % 2 === 0)));
          else g.add(group(x, y, z, 0, P.tin([C.red, C.green, C.mustard, C.navy][Math.round(x * 13 + row) & 3], 0.16, 0.06)));
        }
      };
      room.add(onSide(-1, -1.25, P.shelving(1.6, 2.2, 0.3, 3, C.walnut, goods)));
      room.add(onSide(1, -1.0, P.counter(1.4, 0.92, 0.5, C.walnut, C.oak)));
      room.add(group(1.1, 0.92, -0.7, 0, P.lantern(true)), group(1.12, 0.92, -1.3, -Math.PI / 2, P.cashRegister()));
      for (const [x, z] of [[0.35, -1.75], [0.75, -2.0]]) room.add(group(x, 0, z, 0, P.barrel(0x8a8a90, 0.6)));
      room.add(backWallGarland(H - 0.28, 3));
      room.add(pendant(-0.7, -1.2, 0.5, C.green, 3.4), pendant(0.7, -1.2, 0.5, C.green, 3.4));
    },
  },
  {
    // Tailor and haberdasher: dress forms in suits, bolts of cloth, long mirror.
    name: 'tailor',
    build(room) {
      room.add(shell({ wall: damask('#3a4a6a', '#4a5a7e'), wallTile: 0.5, floor: planks('#5a3a24', '#2a1a10', 2), ceiling: pressedTin('#e8dcc0', '#b8a888'), wainscot: C.walnut, trim: C.brass }));
      const cloth: P.ShelfFiller = (g, x0, width, y, z, row) => {
        const colors = [0x3a3a44, 0x6a5a48, C.navy, 0x8a7a5a, C.oxblood, 0x4a5a4a, 0xa89a7a, 0x2a2a3a];
        let k = row * 3;
        for (let x = x0 + 0.05; x < x0 + width - 0.04; x += 0.075) g.add(group(x, y, z, 0, P.bolt(colors[k++ % colors.length], 0.36)));
      };
      room.add(group(-0.65, 0, BACK, 0, P.shelving(1.5, 2.4, 0.3, 4, C.walnut, cloth)));
      const glass = P.mirror(0.75, 1.9, C.brass, true);
      glass.position.set(0.75, 1.2, BACK + 0.02);
      room.add(glass);
      room.add(group(-0.45, 0, -1.3, 0.3, P.dressForm(0xc8b89a, 0x3a3a48)));
      room.add(group(0.55, 0, -1.55, -0.3, P.dressForm(0xc8b89a, 0x6a5240)));
      room.add(group(1.1, 0, -0.55, -0.6, P.dressForm(0xd8c8aa)));
      room.add(onSide(-1, -0.9, P.shelving(1.0, 2.0, 0.3, 3, C.walnut, cloth)));
      // Cutting table along the right wall with scissors and a tape.
      room.add(onSide(1, -1.6, P.counter(1.0, 0.9, 0.55, C.walnut, C.oak, false)));
      room.add(rug(1.6, 1.0, -1.2, C.oxblood, C.mustard));
      room.add(backWallGarland(H - 0.3, 3));
      lamps(room, C.mustard);
    },
  },
  {
    // Barber: two red chairs facing a mirror wall, barber pole, marble shelf.
    name: 'barber',
    build(room) {
      room.add(shell({ wall: tiles('#e8f0e8', '#9ab0a0', 6), wallTile: 0.5, floor: checker('#f2ede2', '#1c1c20'), floorTile: 0.36, ceiling: pressedTin('#f0ece0', '#c0b8a8'), wainscot: 0x2f6a5a, trim: C.white }));
      for (const x of [-0.65, 0.65]) {
        const m = P.mirror(1.05, 1.15, C.chrome);
        m.position.set(x, 1.75, BACK + 0.02);
        room.add(m);
      }
      const shelf = new THREE.Group();
      shelf.add(box(2.7, 0.06, 0.3, mat(0xffffff, { map: marble('#f2eee6', '#b8b4ac') }), 0, 1.0, 0.15));
      shelf.add(box(2.7, 1.0, 0.3, mat(0x2f6a5a)));
      const tonics = [0x4a9a6a, 0xc8642a, 0x6a8ad6, 0xe8c040, 0x9a3a4a];
      for (let k = 0; k < 10; k++) shelf.add(group(-1.2 + k * 0.27, 1.06, 0.12, 0, cyl(0.03, 0.035, 0.18 + (k % 3) * 0.04, mat(tonics[k % tonics.length], { opacity: 0.85 }))));
      room.add(group(0, 0, BACK, 0, shelf));
      for (const x of [-0.65, 0.65]) {
        const chair = P.barberChair(C.oxblood);
        chair.position.set(x, 0, -1.55);
        chair.rotation.y = Math.PI + (x < 0 ? 0.25 : -0.25);
        room.add(chair);
      }
      room.add(group(RIGHT - 0.1, 1.1, -0.6, 0, P.barberPole()));
      room.add(onSide(-1, -1.0, P.bench(1.3, C.oxblood)));
      room.add(group(LEFT + 0.03, 2.15, -1.0, Math.PI / 2, P.wallClock(0.17)));
      room.add(wreath(0, 2.55, BACK + 0.06, 0.2));
      room.add(backWallGarland(H - 0.25, 2));
      lamps(room, C.white, -1.4, 0.65, 3.4);
    },
  },
  {
    // Diner: long counter with red stools, coffee urns, pies under domes, checker floor.
    name: 'diner',
    build(room) {
      room.add(shell({ wall: tiles('#f4ecd8', '#c8b898', 3), wallTile: 0.45, floor: checker('#f2ece0', '#9a2a2a'), floorTile: 0.45, ceiling: pressedTin('#f4ead6', '#c8b898'), wainscot: C.red, trim: C.chrome }));
      // Back bar: urns, pie shelf, mirror strip.
      const bar = new THREE.Group();
      bar.add(box(2.9, 0.95, 0.4, mat(C.walnut)));
      bar.add(box(2.9, 0.05, 0.42, mat(C.chrome), 0, 0.95));
      bar.add(group(-1.0, 0.95, 0.15, 0, P.coffeeUrn(0.62)), group(-0.55, 0.95, 0.15, 0, P.coffeeUrn(0.5)));
      bar.add(box(2.8, 0.03, 0.25, mat(C.chrome), 0, 1.65, 0.12));
      for (let k = 0; k < 5; k++) bar.add(group(-0.1 + k * 0.3, 1.68, 0.12, 0, P.pie(0.1)));
      for (let k = 0; k < 3; k++) {
        bar.add(group(0.1 + k * 0.42, 0.95, 0.15, 0, P.cake([0xf4d0d8, C.white, 0x6a3a2a][k], 0xe8c890, 1, 0.11)));
        bar.add(group(0.1 + k * 0.42, 0.95, 0.15, 0, mesh(new THREE.SphereGeometry(0.17, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2), mat(C.glass, { opacity: 0.22 }))));
      }
      room.add(group(0, 0, BACK, 0, bar));
      const strip = P.mirror(2.7, 0.5, C.chrome);
      strip.position.set(0, 2.15, BACK + 0.02);
      room.add(strip);
      // Front counter with stools.
      room.add(group(0, 0, -1.25, 0, P.counter(2.6, 1.0, 0.5, C.red, C.white, false)));
      room.add(group(0, 0.55, -0.99, 0, box(2.6, 0.04, 0.02, mat(C.chrome))));
      for (let k = 0; k < 5; k++) room.add(group(-1.05 + k * 0.52, 0, -0.7, 0, P.stool(C.red, 0.75)));
      room.add(group(0.7, 1.0, -1.3, 0, P.pie(0.12)), group(-0.6, 1.0, -1.25, 0, P.cashRegister()));
      room.add(group(LEFT + 0.03, 2.2, -1.2, Math.PI / 2, P.wallClock(0.2)));
      room.add(backWallGarland(H - 0.24, 3));
      lamps(room, C.red, -1.25, 0.8, 3.4);
    },
  },
  {
    // Drugstore soda fountain: marble counter, arched mirrored back bar, Tiffany shade, sundaes.
    name: 'soda fountain',
    build(room) {
      room.add(shell({ wall: stripes([['#2f5a3a', 30], ['#f1e4c8', 6]]), floor: checker('#f1e4c8', '#2f5a3a'), floorTile: 0.4, ceiling: pressedTin('#f1e4c8', '#b8a888'), wainscot: C.darkWood, trim: C.brass }));
      const bar = new THREE.Group();
      bar.add(box(2.9, 0.9, 0.42, mat(C.darkWood)));
      bar.add(box(2.9, 0.05, 0.44, mat(0xffffff, { map: marble('#f2eee6', '#a8a49c') }), 0, 0.9));
      for (const x of [-0.95, 0, 0.95]) {
        const arch = P.mirror(0.78, 1.25, C.darkWood, true);
        arch.position.set(x, 1.65, 0.03);
        bar.add(arch);
      }
      const bottles = [0xc8642a, 0x4a9a6a, 0x9a3a4a, 0xe8c040, 0x6a8ad6];
      for (let k = 0; k < 12; k++) bar.add(group(-1.3 + k * 0.235, 0.95, 0.12, 0, cyl(0.035, 0.04, 0.22, mat(bottles[k % 5], { opacity: 0.9 }))));
      bar.add(box(2.9, 0.12, 0.1, mat(C.darkWood), 0, 2.4, 0.05));
      room.add(group(0, 0, BACK, 0, bar));
      room.add(group(0, 0, -1.3, 0, P.counter(2.5, 0.98, 0.5, C.darkWood, marble('#f2eee6', '#a8a49c'))));
      for (let k = 0; k < 4; k++) room.add(group(-0.75 + k * 0.5, 0.98, -1.35, 0, P.sodaTap()));
      for (const [x, c] of [[-1.0, 0xf4d0d8], [-0.5, 0x6a3a2a], [0.95, 0xf2f0e6]] as [number, number][]) room.add(group(x, 0.98, -1.2, 0, P.sundae(c)));
      for (let k = 0; k < 4; k++) room.add(group(-0.9 + k * 0.6, 0, -0.75, 0, P.stool(C.green, 0.78)));
      room.add(group(0, H - 0.35, -1.3, 0, P.tiffanyShade([0x5aa86a, 0xd2a23a])));
      room.add(group(0, H - 0.35, -1.3, 0, cyl(0.008, 0.008, 0.35, mat(C.ink), 0, 0, 0, 6)));
      room.add(pendant(-1.0, -1.0, 0.6, C.cream, 2.6), pendant(1.0, -1.0, 0.6, C.cream, 2.6));
      const light = new THREE.PointLight(0xffd08a, 3.5, 5, 1.6);
      light.position.set(0, H - 0.65, -1.3);
      room.add(light);
      room.add(backWallGarland(H - 0.22, 3));
    },
  },
  {
    // Bookshop: floor-to-ceiling cases of books, rolling ladder, reading lamp and armchair.
    name: 'bookshop',
    build(room) {
      room.add(shell({ wall: damask('#5a2a24', '#6a3a2e'), floor: planks('#5a3a24', '#2a1a10', 4), ceiling: pressedTin('#d8c8a8', '#a89878'), wainscot: null, trim: C.darkWood }));
      let seed = 1;
      const shelfOfBooks: P.ShelfFiller = (g, x0, width, y, z) => P.books(g, x0, width, y, z - 0.02, seed++, 0.32);
      room.add(group(0, 0, BACK, 0, P.shelving(2.9, 2.75, 0.3, 6, C.darkWood, shelfOfBooks, 0.3)));
      room.add(onSide(-1, -1.2, P.shelving(2.3, 2.75, 0.3, 6, C.darkWood, shelfOfBooks, 0.3)));
      room.add(onSide(1, -1.2, P.shelving(2.3, 2.75, 0.3, 6, C.darkWood, shelfOfBooks, 0.3)));
      // Rolling library ladder on a brass rail.
      const ladder = new THREE.Group();
      for (const x of [-0.2, 0.2]) ladder.add(box(0.05, 2.7, 0.05, mat(C.oak), x, 0, 0));
      for (let k = 0; k < 8; k++) ladder.add(box(0.4, 0.04, 0.06, mat(C.oak), 0, 0.3 + k * 0.3, 0));
      ladder.rotation.x = -0.25;
      ladder.position.set(0.55, 0, BACK + 0.65);
      room.add(ladder);
      room.add(group(0, 2.62, BACK + 0.32, 0, turned(cyl(0.015, 0.015, 2.8, mat(C.brass)), 0, 0, Math.PI / 2)));
      // Reading corner: armchair, side table, green banker's lamp.
      const chair = new THREE.Group();
      chair.add(box(0.7, 0.42, 0.6, mat(C.oxblood)));
      chair.add(box(0.7, 0.55, 0.16, mat(C.oxblood), 0, 0.4, -0.24));
      for (const x of [-0.31, 0.31]) chair.add(box(0.12, 0.25, 0.6, mat(0x6a1e1e), x, 0.42, 0));
      room.add(group(-0.65, 0, -1.4, 0.45, chair));
      room.add(group(0.2, 0, -1.55, 0, P.cafeTable(C.green)));
      room.add(group(0.2, 0.75, -1.55, 0, cyl(0.06, 0.08, 0.02, mat(C.brass)), cyl(0.01, 0.01, 0.3, mat(C.brass), 0, 0.02), mesh(new THREE.CylinderGeometry(0.06, 0.12, 0.08, 16, 1, true), mat(0x2f8a4a, { glow: 0.8, side: THREE.DoubleSide }), 0, 0.36, 0)));
      const reading = new THREE.PointLight(0xffd08a, 1.6, 2.5, 1.8);
      reading.position.set(0.2, 1.0, -1.5);
      room.add(reading);
      room.add(rug(1.8, 1.2, -1.2, C.navy, C.oxblood));
      room.add(group(0.25, 0.75, -1.45, 0.4, box(0.2, 0.04, 0.14, mat(C.navy)), box(0.18, 0.035, 0.13, mat(C.oxblood), 0, 0.04)));
      room.add(backWallGarland(H - 0.2, 3));
      lamps(room, C.green, -1.1, 0.8, 2.8);
    },
  },
  {
    // Florist: tiers of poinsettias, wreaths on the trellis, buckets of holly, little firs.
    name: 'florist',
    build(room, ctx) {
      const trellis = paint(128, 128, (c, w, h) => {
        c.fillStyle = '#2f4a32';
        c.fillRect(0, 0, w, h);
        c.strokeStyle = '#e8dcc0';
        c.lineWidth = 6;
        c.beginPath();
        c.moveTo(0, 0);
        c.lineTo(w, h);
        c.moveTo(w, 0);
        c.lineTo(0, h);
        c.stroke();
      });
      room.add(shell({ wall: trellis, wallTile: 0.5, floor: tiles('#b8643a', '#7a3a22', 3), floorTile: 0.6, ceiling: planks('#e8dcc0', '#b8a888', 4), wainscot: 0xe8dcc0, trim: C.green }));
      // Stepped plant stand against the back wall, crowded with poinsettias.
      const stand = new THREE.Group();
      for (let t = 0; t < 3; t++) stand.add(box(2.6 - t * 0.3, 0.45 + t * 0.4, 0.3, mat(C.cream), 0, 0, 0.75 - t * 0.3));
      room.add(group(0, 0, BACK, 0, stand));
      let seed = 1;
      for (let t = 0; t < 3; t++) {
        const n = 6 - t;
        for (let k = 0; k < n; k++) {
          const x = -1.05 + t * 0.15 + (k * (2.1 - t * 0.3)) / (n - 1);
          room.add(group(x, 0.45 + t * 0.4, BACK + 0.75 - t * 0.3, 0, P.poinsettia(0.95 - t * 0.05, k % 4 === 3 ? 0xf2e6d8 : 0xc42828, seed++)));
        }
      }
      for (const x of [-0.75, 0, 0.75]) room.add(wreath(x, 2.3, BACK + 0.06, 0.24));
      for (const [x, z] of [[-1.1, -0.7], [1.1, -0.75]]) {
        const fir = ctx.model('pine', 1.1);
        fir.position.set(x, 0, z);
        room.add(fir);
      }
      // Zinc buckets of holly sprays along the side walls.
      for (const side of [-1, 1] as const) {
        for (let k = 0; k < 3; k++) {
          const z = -2.0 + k * 0.45;
          room.add(group(side * 1.25, 0, z, 0, cyl(0.12, 0.1, 0.3, mat(C.chrome)), group(0, 0.15, 0, k, P.poinsettia(0.8, 0xc42828, seed++))));
        }
      }
      room.add(garland([[LEFT + 0.1, H - 0.28, BACK + 0.08], [-0.5, H - 0.28, BACK + 0.08], [0.5, H - 0.28, BACK + 0.08], [RIGHT - 0.1, H - 0.28, BACK + 0.08]], 0.22));
      lamps(room, C.cream, -1.2, 0.75, 3.0);
    },
  },
  {
    // Department-store toy display: big tree, toy train circling it, velvet drapes, nutcracker guards.
    name: 'department-store display',
    build(room, ctx) {
      room.add(shell({ wall: damask('#6a1e22', '#7e2a2c'), floor: paint(64, 64, (c, w, h) => { c.fillStyle = '#e8e4ea'; c.fillRect(0, 0, w, h); }), ceiling: pressedTin('#e8dcc0', '#b8a888'), wainscot: null, trim: C.brass }));
      room.add(group(0, 0, BACK + 0.05, 0, P.drape(2.9, H - 0.1, C.oxblood)));
      // Snowy display plinth.
      room.add(group(0, 0, -1.45, 0, cyl(1.05, 1.1, 0.3, mat(0xf4f2ee))));
      const tree = ctx.model('xmas-tree', 2.15);
      tree.position.set(0, 0.3, -1.65);
      room.add(tree);
      // Train track ring with a locomotive and wagons.
      const track = mesh(new THREE.TorusGeometry(0.8, 0.02, 4, 48), mat(0x4a4a50), 0, 0.31, -1.45);
      track.rotation.x = Math.PI / 2;
      room.add(track);
      const train = (angle: number, part: THREE.Object3D): void => {
        part.position.set(Math.cos(angle) * 0.8, 0.31, -1.45 + Math.sin(angle) * 0.8);
        part.rotation.y = -angle - Math.PI / 2;
        room.add(part);
      };
      train(Math.PI * 0.55, P.locomotive(C.red, 1.1));
      train(Math.PI * 0.78, P.wagon(C.green, C.mustard, 1.1));
      train(Math.PI * 0.98, P.wagon(C.navy, C.red, 1.1));
      train(Math.PI * 0.32, P.wagon(C.mustard, C.green, 1.1));
      room.add(gifts(ctx, -0.45, -1.15, 3, 0.24), gifts(ctx, 0.5, -1.2, 3, 0.22));
      for (const x of [-1.15, 1.15]) {
        const guard = ctx.model('nutcracker', 1.6);
        guard.position.set(x, 0, -1.7);
        guard.rotation.y = -x * 0.35;
        room.add(guard);
      }
      const star = ctx.model('ice-star', 0.5);
      star.position.set(0, 2.45, BACK + 0.2);
      room.add(star);
      room.add(garland([[LEFT + 0.1, H - 0.22, BACK + 0.15], [0, H - 0.22, BACK + 0.15], [RIGHT - 0.1, H - 0.22, BACK + 0.15]], 0.3));
      room.add(pendant(-0.9, -0.9, 0.45, C.brass, 3.4), pendant(0.9, -0.9, 0.45, C.brass, 3.4));
      const spot = new THREE.SpotLight(0xffe0b0, 30, 6, 0.5, 0.5, 1.6);
      spot.position.set(0, H - 0.05, -0.4);
      spot.target.position.set(0, 0.8, -1.6);
      room.add(spot, spot.target);
    },
  },
  {
    // Hat shop: hats on turned stands, striped hat boxes, oval mirror, plum and rose.
    name: 'hat shop',
    build(room) {
      room.add(shell({ wall: stripes([['#e8c8cc', 26], ['#f4e4e0', 10]]), floor: planks('#7a4a3a', '#3a2018', 6), ceiling: pressedTin('#f4ece4', '#d0b8b0'), wainscot: 0x5a2a4a, trim: C.cream }));
      // Back-wall display shelves with hats.
      const styles: P.HatStyle[] = ['fedora', 'cloche', 'bowler', 'boater', 'top', 'cloche', 'fedora'];
      // Bright felts against cream shelving so each hat reads as a silhouette from the street.
      const felts = [0x8a5a3a, 0xc23a5a, 0x2a2a34, 0xf0dca0, 0x2a2a34, 0x3a8a8a, 0xd2a23a];
      const bands = [C.ink, C.cream, C.red, C.navy, C.mustard, C.cream, C.oxblood];
      const hats: P.ShelfFiller = (g, x0, width, y, z, row) => {
        let k = row * 2;
        for (let x = x0 + 0.22; x < x0 + width - 0.15; x += 0.45) {
          const i = k++ % styles.length;
          const stand = P.hatStand(styles[i], felts[i], bands[i], 0.26);
          stand.scale.setScalar(1.35);
          g.add(group(x, y, z, 0, stand));
        }
      };
      room.add(group(-0.55, 0, BACK, 0, P.shelving(1.7, 2.4, 0.34, 3, 0xe8d8c0, hats, 0.6)));
      const oval = P.mirror(0.7, 1.4, C.brass, true);
      oval.position.set(0.85, 1.45, BACK + 0.02);
      room.add(oval);
      // Tall hat stands on the floor and boxes stacked by the walls.
      for (const [x, z, i] of [[-0.4, -1.2, 1], [0.35, -1.45, 6], [1.0, -0.9, 3]]) {
        const stand = P.hatStand(styles[i], felts[i], bands[i], 1.0);
        stand.scale.setScalar(1.35);
        room.add(group(x, 0, z, 0, stand));
      }
      for (const [x, z, a, b, y] of [[-1.15, -0.6, '#f4e4e0', '#a83a5a', 0], [-1.15, -0.6, '#f4e4e0', '#2f5a3a', 0.2], [-1.12, -1.1, '#e8dcc0', '#253553', 0], [1.15, -1.7, '#f4e4e0', '#a83a5a', 0]] as [number, number, string, string, number][]) room.add(group(x, y, z, 0, P.hatBox(a, b, 0.17, 0.2)));
      room.add(onSide(1, -1.9, P.counter(0.9, 0.95, 0.45, 0x5a2a4a, C.cream)));
      room.add(rug(1.6, 1.1, -1.2, 0xa83a5a, C.cream));
      room.add(wreath(0.85, 2.55, BACK + 0.06, 0.18));
      room.add(backWallGarland(H - 0.25, 3));
      lamps(room, 0xa83a5a, -1.2, 0.75, 3.2);
    },
  },
  {
    // Shoe shop: walls of shoes on slanted shelves, fitting bench and stool, shoe boxes.
    name: 'shoe shop',
    build(room) {
      room.add(shell({ wall: stripes([['#c8a878', 24], ['#b8946a', 8]]), floor: checker('#e8dcc0', '#5a3a24'), floorTile: 0.5, ceiling: pressedTin('#ece0c8', '#b8a888'), wainscot: C.walnut, trim: C.oxblood }));
      const kinds: ('oxford' | 'boot' | 'pump')[] = ['oxford', 'boot', 'pump'];
      // Polished leathers a shade lighter than life, on pale shelves, so the shoes read at a glance.
      const leathers = [0xa8542a, 0x2a2a30, 0xc8883a, 0xb02a2a, 0x3a5a8a, 0xe8d0a0];
      const shoes: P.ShelfFiller = (g, x0, width, y, z, row) => {
        let k = row;
        for (let x = x0 + 0.04; x < x0 + width - 0.36; x += 0.42) {
          const s = P.shoe(kinds[k % 3], leathers[k % leathers.length]);
          s.position.set(x, y, z);
          s.rotation.y = -0.35;
          s.scale.setScalar(1.3);
          g.add(s);
          k++;
        }
      };
      room.add(group(0, 0, BACK, 0, P.shelving(2.8, 2.5, 0.3, 5, 0xe0cca8, shoes, 0.35)));
      room.add(onSide(-1, -1.3, P.shelving(1.7, 2.3, 0.3, 4, 0xe0cca8, shoes, 0.35)));
      // Shoe-box wall on the right.
      const stack = new THREE.Group();
      const boxColors = [0xe8dcc0, 0x7e2424, 0x2f5a3a, 0xd2a23a, 0x253553];
      for (let r = 0; r < 8; r++) for (let k = 0; k < 4; k++) {
        const pair = P.shoeBox(boxColors[(r + k) % boxColors.length]);
        for (const m of pair) {
          m.position.x += -0.55 + k * 0.36;
          m.position.y += r * 0.135;
          stack.add(m);
        }
      }
      room.add(onSide(1, -1.25, stack));
      room.add(group(-0.25, 0, -1.75, 0, P.bench(1.1, C.oxblood)));
      room.add(group(0.35, 0, -1.0, 0.3, P.fittingStool()));
      room.add(group(0.85, 0, -0.65, 0, P.shoe('boot', 0x7e2424)), group(-0.9, 0, -0.5, 0.4, P.shoe('pump', 0x1c1c1e)));
      room.add(rug(1.7, 1.2, -1.1, C.green, C.mustard));
      room.add(wreath(0, 2.65, BACK + 0.36, 0.18));
      room.add(backWallGarland(H - 0.25, 3));
      lamps(room, C.oxblood);
    },
  },
  {
    // General store: barrels and sacks, canned goods, pot-bellied stove, plank walls.
    name: 'general store',
    build(room) {
      room.add(shell({ wall: planks('#8a6a46', '#4a3018', 12), wallTile: 1.2, floor: planks('#6a4a2a', '#2a1a0e', 13), ceiling: planks('#7a5a3a', '#3a2a1a', 14), wainscot: null, trim: C.darkWood }));
      const pantry: P.ShelfFiller = (g, x0, width, y, z, row) => {
        const labels = [C.red, C.green, C.mustard, C.navy, C.cream, C.oxblood];
        let k = row;
        for (let x = x0 + 0.06; x < x0 + width - 0.05; x += 0.11) {
          if (row === 3) g.add(group(x, y, z, 0, P.jar(0xc8843a, 0.2, 0.05, C.brass)));
          else g.add(group(x, y, z, 0, P.tin(labels[k++ % labels.length], 0.15 + (row % 2) * 0.04, 0.045)));
        }
      };
      room.add(group(0, 0, BACK, 0, P.shelving(2.8, 2.6, 0.3, 5, C.walnut, pantry, 0.4)));
      room.add(onSide(1, -1.2, P.shelving(1.8, 2.4, 0.3, 4, C.walnut, pantry, 0.4)));
      room.add(group(-0.95, 0, -0.9, 0, P.potStove(H)));
      room.add(group(0.2, 0, -1.7, 0, P.counter(1.7, 0.92, 0.5, C.oak, C.walnut)));
      room.add(group(0.65, 0.92, -1.72, 0, P.cashRegister()), group(-0.2, 0.92, -1.7, 0, P.jar(0xe24a5a, 0.3, 0.09)), group(0.1, 0.92, -1.68, 0, P.jar(0x5aa86a, 0.26, 0.08)));
      for (const [x, z, fill] of [[0.75, -0.55, 0xd8c890], [1.1, -0.95, 0x8a5a2a], [0.85, -1.25, 0xc83a2a]] as [number, number, number][]) room.add(group(x, 0, z, 0, P.barrel(fill, 0.62)));
      for (const [x, z] of [[-1.15, -1.55], [-1.05, -1.95], [-0.65, -2.05]]) room.add(group(x, 0, z, 0.4, P.sack(0xc8b088, 0.5)));
      room.add(group(-1.2, 1.6, -1.6, Math.PI / 2, P.tool('axe')), group(-1.2, 1.6, -1.9, Math.PI / 2, P.tool('saw')));
      room.add(group(0.85, 1.95, BACK + 0.25, 0, P.lantern(true)));
      room.add(backWallGarland(H - 0.25, 3));
      room.add(pendant(-0.35, -1.3, 0.55, C.green, 3.0), pendant(0.75, -1.3, 0.55, C.green, 3.0));
    },
  },
  {
    // Tea room: lace-clothed tables, bentwood chairs, cake stands, floral paper and a chandelier.
    name: 'tea room',
    build(room) {
      room.add(shell({ wall: sprigs('#f0e2cc', '#d86a7a', '#6a8a5a'), wallTile: 0.45, floor: planks('#7a5034', '#3a2214', 15), ceiling: pressedTin('#f4ece0', '#c8b8a0'), wainscot: 0x6a8a7a, trim: C.cream }));
      // Back: sideboard with tea service and a framed picture.
      const board = P.counter(1.6, 0.95, 0.45, C.walnut, C.walnut);
      room.add(group(-0.4, 0, BACK + 0.23, 0, board));
      room.add(group(-0.9, 0.95, BACK + 0.25, 0, P.cakeStand()), group(-0.35, 0.95, BACK + 0.25, 0, P.teapot(C.white, 1.3)), group(0.1, 0.95, BACK + 0.25, 0, P.teapot(0x6a8ad6, 1.1)));
      room.add(group(-0.4, 2.1, BACK + 0.03, 0, P.picture(0.9, 0.6, 0x3a4a6a, 0x5a7a4a)));
      const glass = P.mirror(0.6, 1.3, C.brass, true);
      glass.position.set(0.95, 1.55, BACK + 0.02);
      room.add(glass);
      for (const [x, z, cloth] of [[-0.6, -1.15, C.white], [0.65, -1.45, 0xf4e0e4]] as [number, number, number][]) {
        room.add(group(x, 0, z, 0, P.cafeTable(cloth)));
        room.add(group(x - 0.05, 0.75, z, 0, P.teapot(C.white, 0.8)), group(x + 0.15, 0.75, z - 0.05, 0, P.cake(0xf4d0d8, 0xe8c890, 1, 0.07)));
        room.add(group(x - 0.45, 0, z, Math.PI / 2, P.bentwoodChair()), group(x + 0.45, 0, z, -Math.PI / 2, P.bentwoodChair()));
      }
      // Brass chandelier with candle bulbs.
      const chandelier = new THREE.Group();
      chandelier.add(cyl(0.01, 0.01, 0.5, mat(C.brass), 0, 0, 0, 6));
      chandelier.add(turned(mesh(new THREE.TorusGeometry(0.3, 0.015, 6, 24), mat(C.brass)), Math.PI / 2));
      for (let k = 0; k < 6; k++) {
        const a = (k / 6) * Math.PI * 2;
        chandelier.add(cyl(0.015, 0.015, 0.08, mat(C.cream), Math.cos(a) * 0.3, 0, Math.sin(a) * 0.3, 6));
        chandelier.add(mesh(new THREE.SphereGeometry(0.025, 8, 6), mat(0xfff1d0, { glow: 2.2 }), Math.cos(a) * 0.3, 0.1, Math.sin(a) * 0.3));
      }
      room.add(group(0, H - 0.6, -1.3, 0, chandelier));
      const light = new THREE.PointLight(0xffc27a, 5, 6, 1.6);
      light.position.set(0, H - 0.6, -1.3);
      room.add(light);
      room.add(group(RIGHT - 0.03, 2.1, -1.0, -Math.PI / 2, P.wallClock(0.16)));
      room.add(wreath(LEFT + 0.06, 1.95, -1.2, 0.22, Math.PI / 2));
      room.add(backWallGarland(H - 0.25, 3));
      room.add(pendant(-1.0, -0.8, 0.5, 0xd86a7a, 1.6), pendant(1.0, -0.8, 0.5, 0xd86a7a, 1.6));
    },
  },
  ...opticalRooms(),
];

/**
 * An Academy Optical exam room (from the user's exam-room design): the
 * oxblood chair in profile facing a backlit Snellen chart on the side wall,
 * the phoropter swung in front of the patient on its chrome arm, a walnut
 * frame cabinet and credentials on the back wall, teal beadboard, terrazzo.
 * `side` puts the chart on the right (1) or left (-1) wall.
 */
function examRoom(room: THREE.Group, side: 1 | -1, wainscot: string, back: 'cabinet' | 'window'): void {
  room.add(O.clinicShell(wainscot));
  // Chart on the side wall, chair facing it, phoropter in front of the patient's face.
  const chartZ = -1.4;
  room.add(onSide(side, chartZ, group(0, 1.58, 0, 0, O.snellenChart())));
  const chairX = -side * 0.38;
  const chair = O.examChair();
  chair.position.set(chairX, 0, chartZ);
  chair.rotation.y = (side * Math.PI) / 2;
  room.add(chair);
  // The patient's eyes sit ~0.15 m behind the seat centre (reclined back); the phoropter hangs just in front of them,
  // drawn half as big again so it reads through the window (cartoon licence).
  const foot = new THREE.Vector3(side * 0.45, 0, -2.08);
  const head = new THREE.Vector3(chairX + side * 0.1, 1.45, chartZ);
  room.add(group(foot.x, 0, foot.z, 0, O.phoropterStand(head.clone().sub(foot), (-side * Math.PI) / 2, 1.5)));
  room.add(group(side * 0.82, 0, -0.75, 0.6, O.doctorStool()));
  if (back === 'cabinet') {
    room.add(group(-side * 0.72, 0, BACK, 0, O.frameCabinet(1.4, 1.85, 3, 5, 41)));
    room.add(group(side * 0.55, 2.2, BACK + 0.02, 0, O.diploma()));
    room.add(group(side * 1.1, 2.42, BACK + 0.03, 0, O.clinicClock(0.17)));
    room.add(group(side * 1.05, 1.8, BACK + 0.02, 0, O.ishiharaPlate()));
  } else {
    // Night window with half-drawn venetian blinds, credentials either side.
    const win = new THREE.Group();
    win.add(box(1.5, 1.4, 0.04, mat(O.OPTICAL.trim), 0, 0, 0));
    win.add(box(1.36, 1.26, 0.02, mat(0x1b2a4a, { glow: 0.25 }), 0, 0.07, 0.02));
    win.add(mesh(new THREE.CircleGeometry(0.09, 16), mat(0xf4ecd0, { glow: 1.0 }), 0.35, 1.0, 0.035));
    for (let k = 0; k < 9; k++) {
      const slat = box(1.34, 0.02, 0.06, mat(0xd8d0bd), 0, 1.3 - k * 0.055, 0.06);
      slat.rotation.x = 0.5;
      win.add(slat);
    }
    win.add(box(1.4, 0.06, 0.08, mat(O.OPTICAL.trim), 0, 1.33, 0.05));
    room.add(group(-side * 0.35, 1.12, BACK, 0, win));
    room.add(group(side * 0.75, 2.25, BACK + 0.02, 0, O.diploma()));
    room.add(group(-side * 1.2, 2.55, BACK + 0.03, 0, O.clinicClock(0.15)));
    room.add(group(side * 1.1, 0, BACK + 0.35, 0, O.pottedPlant(23, 1.1)));
    room.add(onSide(side === 1 ? -1 : 1, -1.0, O.frameCabinet(1.3, 1.85, 3, 4, 43)));
  }
  room.add(group(-side * 1.15, 0, -0.55, 0.3, O.pottedPlant(19, 0.9)));
  room.add(wreath(-side * (W / 2 - 0.06), 2.3, -1.85, 0.2, (-side * Math.PI) / 2));
  room.add(backWallGarland(H - 0.27, 3));
  room.add(pendant(-0.7, -1.2, 0.5, O.OPTICAL.cream, 3.0), pendant(0.7, -1.2, 0.5, O.OPTICAL.cream, 3.0));
}

/** The clinic's four rooms: two exam rooms, the frame showroom and the dispensary. */
function opticalRooms(): ShopRecipe[] {
  return [
    {
      name: 'Academy Optical exam room',
      build(room) {
        examRoom(room, 1, '#2e4a45', 'cabinet');
      },
    },
    {
      // Frame showroom: walls of walnut cabinets full of frames, the name in gilt, a fitting table and mirror.
      name: 'Academy Optical frame showroom',
      build(room, ctx) {
        room.add(O.clinicShell('#2e4a45'));
        room.add(group(0, 0, BACK, 0, O.frameCabinet(2.5, 1.5, 3, 8, 51)));
        room.add(group(0, 2.42, BACK + 0.02, 0, O.nameBoard(1.8, 0.34)));
        room.add(onSide(-1, -1.35, O.frameCabinet(1.5, 1.85, 3, 5, 53)));
        // Fitting table on the right wall: counter, oval mirror, the trade's spectacles over it.
        room.add(onSide(1, -1.45, P.counter(1.2, 0.78, 0.5, O.OPTICAL.walnut, 0xe9e1cf)));
        room.add(group(RIGHT - 0.03, 1.45, -1.45, -Math.PI / 2, P.mirror(0.6, 0.75, O.OPTICAL.brass, true)));
        room.add(group(RIGHT - 0.05, 2.35, -1.45, -Math.PI / 2, O.displaySpectacles(0.16)));
        room.add(group(RIGHT - 0.5, 0, -0.9, -Math.PI / 2 - 0.4, O.doctorStool()));
        room.add(group(RIGHT - 0.3, 0.78, -1.85, -0.4, P.poinsettia(0.7)));
        const tree = ctx.model('xmas-tree', 1.5);
        tree.position.set(-1.05, 0, -0.45);
        room.add(tree);
        room.add(gifts(ctx, -0.75, -0.3, 3, 0.22));
        room.add(rug(1.6, 1.0, -1.2, 0x2e4a45, O.OPTICAL.brass));
        room.add(backWallGarland(H - 0.22, 2));
        // Pendants forward and high, so they hang clear of the name board seen through the glass.
        room.add(pendant(-0.75, -0.9, 0.4, O.OPTICAL.cream, 3.2), pendant(0.75, -0.9, 0.4, O.OPTICAL.cream, 3.2));
      },
    },
    {
      name: 'Academy Optical exam room 2',
      build(room) {
        examRoom(room, -1, '#2b4256', 'window');
      },
    },
    {
      // Dispensary: the reception counter with till and trial lenses, the name board over a frame wall.
      name: 'Academy Optical dispensary',
      build(room, ctx) {
        room.add(O.clinicShell('#3a2f45'));
        room.add(group(0, 2.12, BACK + 0.02, 0, O.nameBoard(2.3, 0.5)));
        room.add(group(0, 0, BACK, 0, O.frameCabinet(2.4, 1.2, 2, 7, 61)));
        room.add(group(0, 0, -1.55, 0, P.counter(1.8, 0.95, 0.5, O.OPTICAL.walnut, O.OPTICAL.cream)));
        room.add(group(0.55, 0.95, -1.6, 0, P.cashRegister()));
        room.add(group(-0.3, 0.95, -1.55, 0.2, O.displaySpectacles(0.12)));
        room.add(group(-0.65, 0.95, -1.55, 0.4, P.poinsettia(0.6, 0xc42828, 4)));
        room.add(onSide(-1, -1.3, O.frameCabinet(1.4, 1.85, 3, 5, 63)));
        room.add(onSide(1, -1.85, O.trialLensCart()));
        room.add(group(RIGHT - 0.03, 2.2, -0.9, -Math.PI / 2, O.clinicClock(0.17)));
        room.add(group(RIGHT - 0.02, 1.75, -0.9, -Math.PI / 2, O.diploma()));
        const tree = ctx.model('xmas-tree', 1.45);
        tree.position.set(1.08, 0, -0.45);
        room.add(tree);
        room.add(gifts(ctx, 0.8, -0.35, 3, 0.2));
        room.add(rug(1.8, 0.9, -0.75, 0x7e2424, O.OPTICAL.brass));
        room.add(backWallGarland(H - 0.22, 3));
        room.add(pendant(-0.8, -0.9, 0.4, O.OPTICAL.cream, 3.0), pendant(0.8, -0.9, 0.4, O.OPTICAL.cream, 3.0));
      },
    },
  ];
}

/** A soft warm fill so the cel bands never fall to black in a corner (bounce light off plaster). */
export function fill(): THREE.Object3D[] {
  const hemi = new THREE.HemisphereLight(0xffe0b8, 0x5a3a2a, 0.75);
  // Low, from the window side, so it lights the goods rather than the ceiling.
  const front = new THREE.PointLight(0xffd8a8, 1.6, 8, 1.4);
  front.position.set(0, 1.1, -0.15);
  return [hemi, front];
}
