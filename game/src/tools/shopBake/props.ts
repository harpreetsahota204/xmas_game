import * as THREE from 'three';
import { box, candy, cyl, group, lathe, mat, mesh, scaled, sequence, turned } from './kit';

/**
 * Authored 1930s shop props for the interior bake: fixtures (shelving,
 * counters, glass cases, mirrors) and the goods that give each shop its
 * identity at a glance (hams, hats, shoes, jars, books, cakes...). Every prop
 * is built at real-world size with its origin at the floor (or wall) contact
 * point, front facing +z.
 */

// Shared palette (1930s Technicolor: oxblood, bottle green, mustard, cream, navy, walnut).
export const C = {
  walnut: 0x5a3a24,
  oak: 0x8a5a32,
  darkWood: 0x3a2518,
  cream: 0xf1e4c8,
  oxblood: 0x7e2424,
  red: 0xb8322c,
  green: 0x2f5a3a,
  mustard: 0xd2a23a,
  navy: 0x253553,
  brass: 0xc9a046,
  chrome: 0xc8ccd0,
  white: 0xf4efe6,
  ink: 0x1a1410,
  glass: 0xbfd8e0,
} as const;

/** Fills one shelf board: called with the board's left x, width, top y and depth centre. */
export type ShelfFiller = (g: THREE.Group, x0: number, width: number, y: number, z: number, row: number) => void;

/**
 * Wall shelving: carcass, back board, `rows` shelves and a cornice, filled
 * row by row by `fill`. Origin at the floor, back against z = 0.
 */
export function shelving(width: number, height: number, depth: number, rows: number, wood: THREE.ColorRepresentation, fill: ShelfFiller, base = 0.5): THREE.Group {
  const g = new THREE.Group();
  const w = mat(wood);
  const back = mat(new THREE.Color(wood).multiplyScalar(0.6));
  g.add(box(width, height, 0.02, back, 0, 0, 0.01));
  g.add(box(0.05, height, depth, w, -width / 2 + 0.025, 0, depth / 2));
  g.add(box(0.05, height, depth, w, width / 2 - 0.025, 0, depth / 2));
  g.add(box(width + 0.08, 0.08, depth + 0.05, w, 0, height, depth / 2));
  g.add(box(width, base, depth, w, 0, 0, depth / 2));
  const span = (height - base - 0.05) / rows;
  for (let r = 0; r < rows; r++) {
    const y = base + r * span;
    g.add(box(width - 0.06, 0.03, depth, w, 0, y, depth / 2));
    fill(g, -width / 2 + 0.06, width - 0.12, y + 0.03, depth / 2, r);
  }
  return g;
}

/**
 * Shop counter: panelled front, overhanging top. Origin at the floor centre,
 * front face toward +z.
 */
export function counter(width: number, height: number, depth: number, wood: THREE.ColorRepresentation, top: THREE.ColorRepresentation | THREE.Texture, panels = true): THREE.Group {
  const g = new THREE.Group();
  const w = mat(wood);
  g.add(box(width, height - 0.05, depth, w));
  g.add(box(width + 0.08, 0.06, depth + 0.08, top instanceof THREE.Texture ? mat(0xffffff, { map: top }) : mat(top), 0, height - 0.06, 0));
  g.add(box(width + 0.02, 0.08, depth + 0.02, mat(C.ink), 0, 0, 0));
  if (panels) {
    const raised = mat(new THREE.Color(wood).multiplyScalar(1.18));
    const n = Math.max(1, Math.round(width / 0.55));
    for (let k = 0; k < n; k++) g.add(box(width / n - 0.12, height - 0.38, 0.02, raised, -width / 2 + (k + 0.5) * (width / n), 0.16, depth / 2 + 0.01));
  }
  return g;
}

/**
 * Glass display case on a wooden base (bakery, candy, jeweller style): the
 * goods placed inside by `fill` show through faintly blue-tinted glass.
 */
export function glassCase(width: number, height: number, depth: number, wood: THREE.ColorRepresentation, fill: (g: THREE.Group, y: number) => void): THREE.Group {
  const g = new THREE.Group();
  const w = mat(wood);
  const base = height * 0.45;
  g.add(box(width, base, depth, w));
  const frame = mat(C.brass);
  for (const x of [-width / 2, width / 2]) for (const z of [-depth / 2, depth / 2]) g.add(box(0.03, height - base, 0.03, frame, x, base, z));
  g.add(box(width + 0.02, 0.03, depth + 0.02, frame, 0, height - 0.03, 0));
  g.add(box(width - 0.06, 0.02, depth - 0.06, w, 0, base + (height - base) * 0.45, 0));
  fill(g, base);
  fill(g, base + (height - base) * 0.45 + 0.02);
  const glass = mat(C.glass, { opacity: 0.18 });
  g.add(box(width, height - base, 0.01, glass, 0, base, depth / 2));
  g.add(box(width, 0.01, depth, glass, 0, height - 0.01, 0));
  return g;
}

/** A framed mirror on the wall (origin at its centre, facing +z): the silvered glass is a pale cool grey. */
export function mirror(width: number, height: number, frame: THREE.ColorRepresentation = C.brass, arched = false): THREE.Group {
  const g = new THREE.Group();
  const shape = new THREE.Shape();
  shape.moveTo(-width / 2, -height / 2);
  shape.lineTo(width / 2, -height / 2);
  if (arched) {
    shape.lineTo(width / 2, height / 2 - width / 2);
    shape.absarc(0, height / 2 - width / 2, width / 2, 0, Math.PI, false);
  } else {
    shape.lineTo(width / 2, height / 2);
    shape.lineTo(-width / 2, height / 2);
  }
  shape.closePath();
  const outer = new THREE.ExtrudeGeometry(shape, { depth: 0.04, bevelEnabled: true, bevelSize: 0.05, bevelThickness: 0.02, bevelSegments: 1 });
  g.add(mesh(outer, mat(frame)));
  const glass = mesh(new THREE.ShapeGeometry(shape), mat(0x9fb3bf, { glow: 0.15 }), 0, 0, 0.065);
  glass.scale.set(0.92, 0.94, 1);
  g.add(glass);
  // Two diagonal highlight streaks: the classic cartoon read of a mirror.
  const streak = mat(0xe6f0f4, { glow: 0.3 });
  for (const dx of [-0.12, 0.05]) {
    const s = mesh(new THREE.PlaneGeometry(0.05, height * 0.5), streak, dx * width, 0.05 * height, 0.07);
    s.rotation.z = -0.6;
    g.add(s);
  }
  return g;
}

/** A plain wooden bentwood stool or soda stool: chrome post, round seat. */
export function stool(seat: THREE.ColorRepresentation = C.red, height = 0.72): THREE.Group {
  const g = new THREE.Group();
  g.add(cyl(0.18, 0.2, 0.03, mat(C.chrome)));
  g.add(cyl(0.035, 0.035, height - 0.08, mat(C.chrome), 0, 0.03));
  g.add(cyl(0.2, 0.19, 0.08, mat(seat), 0, height - 0.08));
  g.add(turned(mesh(new THREE.TorusGeometry(0.2, 0.015, 6, 20), mat(C.chrome), 0, height - 0.04, 0), Math.PI / 2));
  return g;
}

/** Chrome-and-leather barber chair facing +z (the barber shop's hero). */
export function barberChair(leather: THREE.ColorRepresentation = C.oxblood): THREE.Group {
  const g = new THREE.Group();
  const chrome = mat(C.chrome);
  const hide = mat(leather);
  g.add(cyl(0.3, 0.34, 0.06, chrome));
  g.add(cyl(0.09, 0.12, 0.38, chrome, 0, 0.06));
  g.add(box(0.62, 0.16, 0.56, hide, 0, 0.44, 0));
  g.add(box(0.6, 0.72, 0.14, hide, 0, 0.58, -0.24));
  g.add(box(0.36, 0.18, 0.1, hide, 0, 1.32, -0.26));
  g.add(cyl(0.015, 0.015, 0.14, chrome, 0, 1.2, -0.26));
  for (const side of [-1, 1]) {
    g.add(box(0.1, 0.08, 0.5, hide, side * 0.36, 0.72, 0.02));
    g.add(box(0.04, 0.18, 0.04, chrome, side * 0.36, 0.56, 0.2));
    g.add(box(0.04, 0.18, 0.04, chrome, side * 0.36, 0.56, -0.16));
  }
  // Footrest plate.
  g.add(box(0.46, 0.03, 0.18, chrome, 0, 0.2, 0.42));
  g.add(box(0.04, 0.26, 0.04, chrome, 0, 0.2, 0.3));
  return g;
}

/** A barber pole on the wall: red-white-blue spiral in a glass cylinder with brass caps. */
export function barberPole(): THREE.Group {
  const g = new THREE.Group();
  const stripe = candy('#f4efe6', '#b8322c', 3);
  stripe.repeat.set(1, 2);
  g.add(cyl(0.07, 0.07, 0.7, mat(0xffffff, { map: stripe, glow: 0.35 }), 0, 0.1));
  g.add(lathe([[0, 0], [0.09, 0], [0.09, 0.04], [0.05, 0.1]], mat(C.brass)));
  g.add(lathe([[0.05, 0], [0.09, 0.06], [0.09, 0.1], [0.04, 0.16], [0, 0.18]], mat(C.brass), 0, 0.8));
  return g;
}

/** A cured ham hanging from a hook at its origin (butcher's window). */
export function ham(scale = 1): THREE.Group {
  const g = new THREE.Group();
  g.add(cyl(0.006, 0.006, 0.12, mat(C.chrome), 0, -0.12, 0, 6));
  const body = lathe([[0, -0.62], [0.1, -0.6], [0.16, -0.5], [0.17, -0.38], [0.13, -0.26], [0.07, -0.18], [0.035, -0.14], [0.03, -0.12]], mat(0xa8543a));
  g.add(body);
  // Rind band and the bone knuckle.
  g.add(turned(mesh(new THREE.TorusGeometry(0.155, 0.02, 6, 18), mat(0xe8c9a0), 0, -0.42, 0), Math.PI / 2));
  g.add(mesh(new THREE.SphereGeometry(0.035, 8, 6), mat(C.cream), 0, -0.13, 0));
  g.add(mesh(new THREE.TorusGeometry(0.03, 0.008, 4, 10), mat(0xd8c8a8), 0, -0.24, 0));
  g.scale.setScalar(scale);
  return g;
}

/** A string of sausage links swagged between two hooks, `length` metres apart. */
export function sausages(length: number, sag = 0.22): THREE.Group {
  const g = new THREE.Group();
  const meat = mat(0x8e3e2c);
  const links = Math.round(length / 0.11);
  for (let k = 0; k < links; k++) {
    const t = (k + 0.5) / links;
    const link = mesh(new THREE.CapsuleGeometry(0.03, 0.06, 4, 8), meat, -length / 2 + t * length, -sag * 4 * t * (1 - t), 0);
    link.rotation.z = Math.PI / 2 - (1 - 2 * t) * 0.9 * (sag / length) * 4;
    g.add(link);
  }
  return g;
}

/** A layered cake on a stand: `tiers` iced layers with a cherry. */
export function cake(icing: THREE.ColorRepresentation, sponge: THREE.ColorRepresentation, tiers = 2, r = 0.12): THREE.Group {
  const g = new THREE.Group();
  g.add(lathe([[0, 0], [0.06, 0], [0.025, 0.02], [0.02, 0.07], [r + 0.03, 0.08], [r + 0.03, 0.09], [0, 0.09]], mat(C.white)));
  let y = 0.09;
  for (let t = 0; t < tiers; t++) {
    const tr = r * (1 - t * 0.28);
    g.add(cyl(tr, tr, 0.07, mat(sponge), 0, y));
    g.add(cyl(tr + 0.005, tr + 0.005, 0.025, mat(icing), 0, y + 0.06));
    // Piped icing beads round the rim.
    for (let k = 0; k < 10; k++) {
      const a = (k / 10) * Math.PI * 2;
      g.add(mesh(new THREE.SphereGeometry(0.014, 6, 4), mat(icing), Math.cos(a) * tr, y + 0.085, Math.sin(a) * tr));
    }
    y += 0.09;
  }
  g.add(mesh(new THREE.SphereGeometry(0.022, 8, 6), mat(C.red), 0, y + 0.01, 0));
  return g;
}

/** A bread loaf (split-top bloomer) lying along x. */
export function loaf(length = 0.26, crust: THREE.ColorRepresentation = 0xb8743a): THREE.Group {
  const g = new THREE.Group();
  const body = mesh(new THREE.CapsuleGeometry(0.06, length - 0.12, 4, 10), mat(crust), 0, 0.055, 0);
  body.rotation.z = Math.PI / 2;
  body.scale.set(1, 1, 0.85);
  g.add(body);
  for (let k = -1; k <= 1; k++) {
    const slash = mesh(new THREE.BoxGeometry(0.012, 0.01, 0.07), mat(0xe8c890), k * length * 0.22, 0.11, 0);
    slash.rotation.y = 0.5;
    g.add(slash);
  }
  return g;
}

/** A gingerbread house: iced roof, door and windows. */
export function gingerbreadHouse(size = 0.24): THREE.Group {
  const g = new THREE.Group();
  const ginger = mat(0x9a5a2c);
  const icing = mat(C.white);
  g.add(box(size, size * 0.7, size * 0.8, ginger));
  const roof = new THREE.Shape([new THREE.Vector2(-size * 0.62, 0), new THREE.Vector2(size * 0.62, 0), new THREE.Vector2(0, size * 0.5)]);
  const roofMesh = mesh(new THREE.ExtrudeGeometry(roof, { depth: size * 0.9, bevelEnabled: false }), icing, 0, size * 0.7, -size * 0.45);
  g.add(roofMesh);
  g.add(box(size * 0.22, size * 0.35, 0.01, mat(C.red), 0, 0, size * 0.4 + 0.005));
  for (const x of [-0.3, 0.3]) g.add(box(size * 0.16, size * 0.14, 0.01, mat(C.mustard, { glow: 0.6 }), x * size, size * 0.38, size * 0.4 + 0.005));
  return g;
}

/** A sweet jar: glass (faint) round coloured candy, with a lid. */
export function jar(contents: THREE.ColorRepresentation, h = 0.24, r = 0.075, lid: THREE.ColorRepresentation = C.red): THREE.Group {
  const g = new THREE.Group();
  g.add(cyl(r * 0.92, r * 0.92, h * 0.72, mat(contents)));
  // Candy bumps showing through the glass.
  const random = sequence(Math.round(r * 1000 + h * 100));
  for (let k = 0; k < 6; k++) {
    const a = random() * Math.PI * 2;
    g.add(mesh(new THREE.SphereGeometry(r * 0.28, 6, 4), mat(new THREE.Color(contents).multiplyScalar(1.25)), Math.cos(a) * r * 0.75, h * (0.12 + random() * 0.55), Math.sin(a) * r * 0.75));
  }
  g.add(cyl(r, r, h, mat(C.glass, { opacity: 0.22 })));
  g.add(cyl(r * 0.7, r * 0.75, 0.035, mat(lid), 0, h));
  g.add(mesh(new THREE.SphereGeometry(r * 0.22, 8, 6), mat(lid), 0, h + 0.045, 0));
  return g;
}

/** A candy cane standing hook-up, `h` tall. */
export function candyCane(h = 0.5, r = 0.022): THREE.Group {
  const g = new THREE.Group();
  const stripe = candy('#f6f0e8', '#c22a2a', 3);
  stripe.repeat.set(1, h * 6);
  const material = mat(0xffffff, { map: stripe });
  g.add(cyl(r, r, h - 0.08, material, 0, 0, 0, 10));
  const hook = mesh(new THREE.TorusGeometry(0.06, r, 8, 16, Math.PI), material, -0.06, h - 0.08, 0);
  g.add(hook);
  return g;
}

/** A big swirl lollipop on a stick, facing +z. */
export function lollipop(colors: [string, string], r = 0.1, stick = 0.3): THREE.Group {
  const g = new THREE.Group();
  const swirl = (() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 128;
    const c = canvas.getContext('2d') as CanvasRenderingContext2D;
    c.fillStyle = colors[0];
    c.fillRect(0, 0, 128, 128);
    c.strokeStyle = colors[1];
    c.lineWidth = 12;
    c.beginPath();
    for (let a = 0; a < Math.PI * 8; a += 0.1) c.lineTo(64 + Math.cos(a) * a * 2.4, 64 + Math.sin(a) * a * 2.4);
    c.stroke();
    const t = new THREE.CanvasTexture(canvas);
    t.colorSpace = THREE.SRGBColorSpace;
    return t;
  })();
  g.add(cyl(0.008, 0.008, stick, mat(C.white), 0, 0, 0, 6));
  const disc = mesh(new THREE.CylinderGeometry(r, r, 0.025, 24), [mat(colors[0]), mat(0xffffff, { map: swirl }), mat(0xffffff, { map: swirl })] as unknown as THREE.Material, 0, stick + r * 0.8, 0);
  disc.rotation.x = Math.PI / 2;
  g.add(disc);
  return g;
}

/** A tin of goods with a paper label band. */
export function tin(label: THREE.ColorRepresentation, h = 0.14, r = 0.045): THREE.Group {
  const g = new THREE.Group();
  g.add(cyl(r, r, h, mat(C.chrome), 0, 0, 0, 12));
  g.add(cyl(r + 0.002, r + 0.002, h * 0.6, mat(label), 0, h * 0.2, 0, 12));
  return g;
}

/** A row of books between x0 and x0 + width on a shelf at y (spines face +z). */
export function books(g: THREE.Group, x0: number, width: number, y: number, z: number, seed: number, maxH = 0.3): void {
  const random = sequence(seed);
  const colors = [C.oxblood, C.navy, C.green, 0x6a4a2a, C.mustard, 0x4a2a4a, 0x2a4a5a, 0x8a3a2a];
  let x = x0;
  while (x < x0 + width - 0.03) {
    const w = 0.025 + random() * 0.035;
    const h = maxH * (0.65 + random() * 0.35);
    const color = colors[Math.floor(random() * colors.length)];
    const book = box(w, h, 0.18, mat(color), x + w / 2, y, z);
    // Every few books lean on their neighbour.
    if (random() < 0.08 && x > x0 + 0.1) book.rotation.z = 0.25;
    g.add(book);
    // Gilt bands on the spine.
    if (random() < 0.6) g.add(box(w + 0.002, 0.012, 0.005, mat(C.brass), x + w / 2, y + h * 0.8, z + 0.09));
    x += w + 0.004;
    if (random() < 0.05) x += 0.08;
  }
}

/** A bolt of cloth standing on end (tailor). */
export function bolt(color: THREE.ColorRepresentation, h = 0.42): THREE.Group {
  const g = new THREE.Group();
  g.add(box(0.06, h, 0.16, mat(color)));
  g.add(box(0.062, 0.03, 0.162, mat(new THREE.Color(color).multiplyScalar(0.7)), 0, h * 0.7));
  return g;
}

/** A tailor's dress form on a turned stand, optionally in a jacket colour. */
export function dressForm(cloth: THREE.ColorRepresentation = 0xc8b89a, jacket?: THREE.ColorRepresentation): THREE.Group {
  const g = new THREE.Group();
  const wood = mat(C.darkWood);
  for (let k = 0; k < 3; k++) {
    const leg = box(0.03, 0.02, 0.32, wood, 0, 0.02, 0.12);
    const pivot = group(0, 0, 0, (k / 3) * Math.PI * 2, leg);
    g.add(pivot);
  }
  g.add(cyl(0.015, 0.015, 0.75, wood, 0, 0.02));
  const torso = lathe([[0, 0], [0.15, 0.02], [0.17, 0.12], [0.13, 0.28], [0.16, 0.42], [0.18, 0.5], [0.12, 0.56], [0.05, 0.6], [0.04, 0.66], [0, 0.68]], mat(jacket ?? cloth), 0, 0.77);
  torso.scale.set(1, 1, 0.75);
  g.add(torso);
  g.add(mesh(new THREE.SphereGeometry(0.04, 10, 8), wood, 0, 1.47, 0));
  if (jacket) {
    // Lapels and buttons on the jacket.
    for (const side of [-1, 1]) {
      const lapel = box(0.05, 0.22, 0.01, mat(new THREE.Color(jacket).multiplyScalar(0.75)), side * 0.05, 1.07, 0.12);
      lapel.rotation.z = side * 0.25;
      g.add(lapel);
    }
    for (let k = 0; k < 2; k++) g.add(mesh(new THREE.SphereGeometry(0.012, 6, 4), mat(C.brass), 0, 0.98 - k * 0.1, 0.125));
  } else {
    g.add(scaled(mesh(new THREE.TorusGeometry(0.13, 0.008, 4, 20), mat(C.ink), 0, 1.0, 0), 1, 0.75, 1));
  }
  return g;
}

/** Hat styles for {@link hat}. */
export type HatStyle = 'fedora' | 'bowler' | 'cloche' | 'boater' | 'top';

/** A hat (origin at the brim's underside), in a ribbon colour. */
export function hat(style: HatStyle, felt: THREE.ColorRepresentation, band: THREE.ColorRepresentation = C.ink): THREE.Group {
  const g = new THREE.Group();
  const f = mat(felt);
  const b = mat(band);
  if (style === 'fedora') {
    g.add(lathe([[0.17, 0.0], [0.17, 0.015], [0.1, 0.02], [0.095, 0.1], [0.07, 0.14], [0.0, 0.125]], f));
    g.add(cyl(0.097, 0.1, 0.035, b, 0, 0.02));
  } else if (style === 'bowler') {
    g.add(lathe([[0.15, 0.03], [0.14, 0.0], [0.1, 0.015], [0.1, 0.06], [0.085, 0.12], [0.0, 0.14]], f));
    g.add(cyl(0.101, 0.101, 0.025, b, 0, 0.015));
  } else if (style === 'cloche') {
    g.add(lathe([[0.13, -0.04], [0.12, 0.0], [0.11, 0.08], [0.08, 0.13], [0.0, 0.15]], f));
    g.add(cyl(0.112, 0.115, 0.03, b, 0, 0.0));
    g.add(mesh(new THREE.SphereGeometry(0.03, 8, 6), b, 0.09, 0.03, 0.06));
  } else if (style === 'boater') {
    g.add(lathe([[0.18, 0.0], [0.18, 0.012], [0.1, 0.012], [0.1, 0.08], [0.0, 0.08]], f));
    g.add(cyl(0.102, 0.102, 0.035, b, 0, 0.015));
  } else {
    g.add(lathe([[0.15, 0.0], [0.15, 0.012], [0.09, 0.015], [0.095, 0.22], [0.0, 0.22]], f));
    g.add(cyl(0.093, 0.093, 0.04, b, 0, 0.02));
  }
  return g;
}

/** A hat on a turned display stand. */
export function hatStand(style: HatStyle, felt: THREE.ColorRepresentation, band: THREE.ColorRepresentation, height = 0.4): THREE.Group {
  const g = new THREE.Group();
  g.add(lathe([[0, 0], [0.08, 0], [0.08, 0.02], [0.015, 0.04], [0.015, height - 0.06], [0.07, height], [0, height]], mat(C.darkWood)));
  const top = hat(style, felt, band);
  top.position.y = height - 0.02;
  top.rotation.z = 0.08;
  g.add(top);
  return g;
}

/** A striped round hat box with lid. */
export function hatBox(a: string, b: string, r = 0.16, h = 0.18): THREE.Group {
  const g = new THREE.Group();
  const stripe = candy(a, b, 4);
  stripe.repeat.set(3, 1);
  g.add(cyl(r, r, h, mat(0xffffff, { map: stripe })));
  g.add(cyl(r + 0.01, r + 0.01, 0.04, mat(b), 0, h - 0.02));
  return g;
}

/** A man's oxford or lady's boot in side profile, extruded (origin at the sole's heel, toe toward +x). */
export function shoe(kind: 'oxford' | 'boot' | 'pump', leather: THREE.ColorRepresentation): THREE.Group {
  const g = new THREE.Group();
  const s = new THREE.Shape();
  if (kind === 'boot') {
    s.moveTo(0, 0);
    s.lineTo(0.25, 0);
    s.quadraticCurveTo(0.29, 0.02, 0.27, 0.05);
    s.quadraticCurveTo(0.2, 0.07, 0.14, 0.09);
    s.lineTo(0.12, 0.24);
    s.lineTo(0.01, 0.24);
    s.lineTo(0.0, 0.06);
  } else if (kind === 'pump') {
    s.moveTo(0, 0.05);
    s.lineTo(0.02, 0);
    s.lineTo(0.04, 0.0);
    s.lineTo(0.06, 0.03);
    s.quadraticCurveTo(0.14, 0.0, 0.24, 0.0);
    s.quadraticCurveTo(0.27, 0.02, 0.24, 0.045);
    s.quadraticCurveTo(0.14, 0.05, 0.08, 0.075);
    s.lineTo(0.01, 0.08);
  } else {
    s.moveTo(0, 0);
    s.lineTo(0.26, 0);
    s.quadraticCurveTo(0.3, 0.02, 0.27, 0.055);
    s.quadraticCurveTo(0.18, 0.07, 0.11, 0.1);
    s.lineTo(0.0, 0.09);
  }
  s.closePath();
  const body = mesh(new THREE.ExtrudeGeometry(s, { depth: 0.08, bevelEnabled: true, bevelSize: 0.012, bevelThickness: 0.012, bevelSegments: 2 }), mat(leather), 0, 0, -0.04);
  g.add(body);
  g.add(box(0.28, 0.015, 0.1, mat(C.ink), 0.13, 0, 0));
  return g;
}

/** A wooden barrel (general store), optionally open and heaped with `contents`. */
export function barrel(contents?: THREE.ColorRepresentation, h = 0.7): THREE.Group {
  const g = new THREE.Group();
  const r = h * 0.36;
  g.add(lathe([[0, 0], [r * 0.85, 0], [r, h * 0.5], [r * 0.85, h], [0, h]], mat(C.oak)));
  for (const y of [0.12, 0.32, 0.68, 0.88]) {
    const rr = r * (0.85 + 0.15 * Math.sin(Math.PI * y));
    const hoop = mesh(new THREE.TorusGeometry(rr + 0.004, 0.01, 4, 20), mat(C.darkWood), 0, h * y, 0);
    hoop.rotation.x = Math.PI / 2;
    g.add(hoop);
  }
  if (contents !== undefined) g.add(scaled(mesh(new THREE.SphereGeometry(r * 0.82, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2), mat(contents), 0, h - 0.04, 0), 1, 0.35, 1));
  return g;
}

/** Pot-bellied stove with a stovepipe to the ceiling and a glowing door. */
export function potStove(ceiling: number): THREE.Group {
  const g = new THREE.Group();
  const iron = mat(0x2a2624);
  g.add(lathe([[0, 0], [0.18, 0], [0.18, 0.12], [0.22, 0.2], [0.26, 0.42], [0.22, 0.65], [0.16, 0.72], [0.17, 0.78], [0.08, 0.82], [0, 0.82]], iron));
  for (let k = 0; k < 3; k++) g.add(box(0.03, 0.12, 0.03, iron, Math.cos((k / 3) * Math.PI * 2) * 0.15, 0, Math.sin((k / 3) * Math.PI * 2) * 0.15));
  g.add(cyl(0.06, 0.06, ceiling - 0.82, iron, 0, 0.82, 0, 12));
  g.add(box(0.16, 0.12, 0.02, mat(0xff8a3a, { glow: 2.2 }), 0, 0.34, 0.255));
  g.add(turned(mesh(new THREE.TorusGeometry(0.265, 0.012, 4, 24), mat(C.brass), 0, 0.42, 0), Math.PI / 2));
  return g;
}

/** A wooden sled with painted runners, leant against the wall at ~55° (origin at the wall foot). */
export function sled(paint: THREE.ColorRepresentation = C.red): THREE.Group {
  const g = new THREE.Group();
  const deck = group();
  for (let k = 0; k < 4; k++) deck.add(box(0.07, 0.02, 0.9, mat(0xc89a5a), -0.12 + k * 0.08, 0.1, 0));
  for (const x of [-0.16, 0.16]) {
    deck.add(box(0.025, 0.1, 0.8, mat(paint), x, 0, 0));
    const curl = mesh(new THREE.TorusGeometry(0.06, 0.013, 4, 10, Math.PI), mat(paint), x, 0.06, 0.4);
    curl.rotation.y = Math.PI / 2;
    deck.add(curl);
  }
  // Leant steeply so both the slatted deck and the curled runners face the street.
  deck.rotation.x = -0.95;
  deck.position.set(0, 0.38, 0.3);
  g.add(deck);
  return g;
}

/** A tin railway lantern (hardware store). */
export function lantern(lit = true): THREE.Group {
  const g = new THREE.Group();
  const tinMat = mat(C.red);
  g.add(cyl(0.07, 0.08, 0.03, tinMat));
  g.add(cyl(0.05, 0.05, 0.12, mat(lit ? 0xffd590 : C.glass, lit ? { glow: 1.6 } : { opacity: 0.4 }), 0, 0.03));
  g.add(lathe([[0.075, 0], [0.04, 0.05], [0.02, 0.06], [0, 0.06]], tinMat, 0, 0.15));
  g.add(mesh(new THREE.TorusGeometry(0.05, 0.006, 4, 12, Math.PI), mat(C.ink), 0, 0.22, 0));
  return g;
}

/** Hand tools for a pegboard: saw, hammer, wrench silhouettes (origin at the peg, facing +z). */
export function tool(kind: 'saw' | 'hammer' | 'wrench' | 'axe' | 'shovel'): THREE.Group {
  const g = new THREE.Group();
  const steel = mat(0x9aa3aa);
  const wood = mat(C.oak);
  if (kind === 'saw') {
    const blade = new THREE.Shape([new THREE.Vector2(0, 0), new THREE.Vector2(0.06, 0), new THREE.Vector2(0.03, -0.5), new THREE.Vector2(-0.01, -0.5)]);
    g.add(mesh(new THREE.ExtrudeGeometry(blade, { depth: 0.004, bevelEnabled: false }), steel));
    g.add(box(0.1, 0.12, 0.03, wood, 0.03, -0.02, 0));
  } else if (kind === 'hammer') {
    g.add(box(0.03, 0.32, 0.03, wood, 0, -0.34, 0));
    g.add(box(0.14, 0.04, 0.04, steel, 0, -0.04, 0));
  } else if (kind === 'wrench') {
    g.add(box(0.03, 0.3, 0.01, steel, 0, -0.32, 0));
    g.add(mesh(new THREE.TorusGeometry(0.035, 0.012, 4, 10, Math.PI * 1.4), steel, 0, -0.02, 0));
  } else if (kind === 'axe') {
    g.add(box(0.03, 0.5, 0.03, wood, 0, -0.52, 0));
    const head = new THREE.Shape([new THREE.Vector2(0, 0), new THREE.Vector2(0.14, 0.05), new THREE.Vector2(0.14, -0.1), new THREE.Vector2(0, -0.06)]);
    g.add(mesh(new THREE.ExtrudeGeometry(head, { depth: 0.02, bevelEnabled: false }), mat(C.red), 0, -0.04, -0.01));
  } else {
    g.add(box(0.03, 0.7, 0.03, wood, 0, -0.7, 0));
    g.add(box(0.22, 0.28, 0.01, steel, 0, -0.98, 0.02));
    g.add(box(0.1, 0.03, 0.03, wood, 0, -0.02, 0));
  }
  return g;
}

/** Coffee urn: polished nickel lathe with a spigot and gauge glass. */
export function coffeeUrn(h = 0.6): THREE.Group {
  const g = new THREE.Group();
  const nickel = mat(C.chrome);
  g.add(lathe([[0, 0], [0.12, 0], [0.13, 0.05], [0.14, h * 0.75], [0.11, h * 0.85], [0.03, h * 0.92], [0.04, h], [0, h]], nickel));
  g.add(box(0.03, 0.04, 0.08, mat(C.ink), 0, 0.12, 0.15));
  g.add(box(0.015, h * 0.5, 0.015, mat(0x8a5a32, { glow: 0.4 }), 0.1, 0.12, 0.1));
  return g;
}

/** A pie (lattice top) on a plate. */
export function pie(r = 0.11): THREE.Group {
  const g = new THREE.Group();
  g.add(cyl(r + 0.02, r + 0.01, 0.01, mat(C.white)));
  g.add(cyl(r, r * 0.92, 0.04, mat(0xc88a46), 0, 0.01));
  for (let k = -2; k <= 2; k++) {
    g.add(box(0.012, 0.008, r * 1.8 * Math.cos((k / 3) * 1.2), mat(0xe0a860), k * r * 0.33, 0.05, 0));
    g.add(box(r * 1.8 * Math.cos((k / 3) * 1.2), 0.008, 0.012, mat(0xe0a860), 0, 0.052, k * r * 0.33));
  }
  return g;
}

/** An ice-cream sundae in a tulip glass. */
export function sundae(scoop: THREE.ColorRepresentation): THREE.Group {
  const g = new THREE.Group();
  g.add(lathe([[0, 0], [0.04, 0], [0.01, 0.01], [0.01, 0.08], [0.05, 0.12], [0.055, 0.17], [0, 0.17]], mat(C.glass, { opacity: 0.5 })));
  g.add(mesh(new THREE.SphereGeometry(0.05, 10, 8), mat(scoop), 0, 0.19, 0));
  g.add(mesh(new THREE.SphereGeometry(0.04, 10, 8), mat(C.white), 0, 0.24, 0));
  g.add(mesh(new THREE.SphereGeometry(0.014, 8, 6), mat(C.red), 0, 0.285, 0));
  return g;
}

/** A soda tap column for the fountain (chrome with a white handle). */
export function sodaTap(): THREE.Group {
  const g = new THREE.Group();
  g.add(cyl(0.025, 0.03, 0.22, mat(C.chrome)));
  const spout = box(0.12, 0.03, 0.03, mat(C.chrome), 0.05, 0.2, 0);
  g.add(spout);
  g.add(cyl(0.012, 0.012, 0.09, mat(C.white), 0, 0.22, 0, 8));
  g.add(mesh(new THREE.SphereGeometry(0.02, 8, 6), mat(C.white), 0, 0.32, 0));
  return g;
}

/** A Tiffany-style leaded-glass shade lamp hanging over a counter. */
export function tiffanyShade(colors: [number, number]): THREE.Group {
  const g = new THREE.Group();
  const shade = lathe([[0.02, 0], [0.12, -0.06], [0.24, -0.18], [0.26, -0.22], [0, -0.22]], mat(colors[0], { glow: 0.55, side: THREE.DoubleSide }));
  g.add(shade);
  const band = mesh(new THREE.TorusGeometry(0.25, 0.02, 4, 24), mat(colors[1], { glow: 0.6 }), 0, -0.2, 0);
  band.rotation.x = Math.PI / 2;
  g.add(band);
  return g;
}

/** A wooden toy steam locomotive (department-store train), front toward +x. */
export function locomotive(paint: THREE.ColorRepresentation = C.red, scale = 1): THREE.Group {
  const g = new THREE.Group();
  const black = mat(0x1c1c1e);
  const brass = mat(C.brass);
  const body = mat(paint);
  const boiler = mesh(new THREE.CylinderGeometry(0.07, 0.07, 0.3, 16), body, 0.05, 0.13, 0);
  boiler.rotation.z = Math.PI / 2;
  g.add(boiler);
  g.add(box(0.14, 0.18, 0.16, body, -0.14, 0.06, 0));
  g.add(box(0.18, 0.025, 0.2, black, -0.14, 0.24, 0));
  g.add(lathe([[0.03, 0], [0.03, 0.08], [0.05, 0.12], [0.0, 0.12]], black, 0.15, 0.18, 0));
  g.add(mesh(new THREE.SphereGeometry(0.03, 8, 6), brass, 0.02, 0.2, 0));
  g.add(turned(cyl(0.05, 0.05, 0.01, brass, 0.205, 0.08, 0), 0, 0, Math.PI / 2));
  for (const x of [-0.16, -0.06, 0.06, 0.15]) {
    for (const z of [-0.08, 0.08]) {
      const wheel = mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.02, 14), x < -0.1 ? mat(C.red) : black, x, 0.045, z);
      wheel.rotation.x = Math.PI / 2;
      g.add(wheel);
    }
  }
  g.scale.setScalar(scale);
  return g;
}

/** A toy railway wagon in a colour, carrying a gift. */
export function wagon(paint: THREE.ColorRepresentation, cargo: THREE.ColorRepresentation, scale = 1): THREE.Group {
  const g = new THREE.Group();
  g.add(box(0.24, 0.08, 0.16, mat(paint), 0, 0.04, 0));
  g.add(box(0.12, 0.1, 0.1, mat(cargo), 0, 0.12, 0));
  g.add(box(0.13, 0.02, 0.02, mat(C.mustard), 0, 0.17, 0));
  for (const x of [-0.08, 0.08]) {
    for (const z of [-0.08, 0.08]) {
      const wheel = mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.02, 12), mat(0x1c1c1e), x, 0.035, z);
      wheel.rotation.x = Math.PI / 2;
      g.add(wheel);
    }
  }
  g.scale.setScalar(scale);
  return g;
}

/** A rocking horse (toy shop): dappled body, red saddle, curved rockers. Facing +x. */
export function rockingHorse(coat: THREE.ColorRepresentation = C.cream): THREE.Group {
  const g = new THREE.Group();
  const body = mat(coat);
  const red = mat(C.red);
  const dark = mat(C.darkWood);
  for (const z of [-0.1, 0.1]) {
    const rocker = mesh(new THREE.TorusGeometry(0.9, 0.018, 4, 40, 0.75), red, 0, 0.92, z);
    rocker.rotation.z = -Math.PI / 2 - 0.375;
    g.add(rocker);
  }
  const torso = mesh(new THREE.CapsuleGeometry(0.11, 0.3, 6, 12), body, 0, 0.5, 0);
  torso.rotation.z = Math.PI / 2;
  g.add(torso);
  for (const [x, z] of [[-0.15, -0.07], [-0.15, 0.07], [0.15, -0.07], [0.15, 0.07]]) {
    const leg = mesh(new THREE.CylinderGeometry(0.025, 0.02, 0.36, 8), body, x + Math.sign(x) * 0.05, 0.3, z);
    leg.rotation.z = -Math.sign(x) * 0.35;
    g.add(leg);
  }
  const neck = mesh(new THREE.CylinderGeometry(0.06, 0.08, 0.26, 10), body, 0.24, 0.66, 0);
  neck.rotation.z = -0.6;
  g.add(neck);
  const head = mesh(new THREE.CapsuleGeometry(0.055, 0.14, 4, 10), body, 0.34, 0.76, 0);
  head.rotation.z = -1.25;
  g.add(head);
  for (const z of [-0.03, 0.03]) g.add(mesh(new THREE.ConeGeometry(0.02, 0.06, 6), body, 0.3, 0.86, z));
  // Mane and tail in dark wood-brown yarn.
  for (let k = 0; k < 5; k++) g.add(mesh(new THREE.SphereGeometry(0.035, 6, 4), dark, 0.18 + k * 0.035, 0.67 + k * 0.04, 0));
  const tail = mesh(new THREE.ConeGeometry(0.04, 0.22, 6), dark, -0.3, 0.45, 0);
  tail.rotation.z = -0.8;
  g.add(tail);
  g.add(box(0.2, 0.04, 0.24, red, -0.02, 0.6, 0));
  g.add(mesh(new THREE.SphereGeometry(0.012, 6, 4), mat(C.ink), 0.38, 0.8, 0.045));
  // Dapples.
  for (const [x, y] of [[-0.1, 0.58], [0.05, 0.42], [-0.18, 0.47]]) g.add(mesh(new THREE.CircleGeometry(0.025, 8), mat(0x9a9088), x, y, 0.112));
  return g;
}

/** A plush teddy bear sitting (toy shop). */
export function teddy(fur: THREE.ColorRepresentation = 0xa86e3a, bow: THREE.ColorRepresentation = C.red, scale = 1): THREE.Group {
  const g = new THREE.Group();
  const f = mat(fur);
  const light = mat(new THREE.Color(fur).lerp(new THREE.Color(C.cream), 0.5));
  g.add(scaled(mesh(new THREE.SphereGeometry(0.12, 12, 10), f, 0, 0.12, 0), 1, 1.1, 0.9));
  g.add(mesh(new THREE.SphereGeometry(0.09, 12, 10), f, 0, 0.32, 0));
  for (const x of [-0.065, 0.065]) {
    g.add(mesh(new THREE.SphereGeometry(0.035, 8, 6), f, x, 0.4, 0));
    g.add(mesh(new THREE.SphereGeometry(0.045, 8, 6), f, x * 1.4, 0.04, 0.08));
    g.add(mesh(new THREE.SphereGeometry(0.04, 8, 6), f, x * 1.9, 0.17, 0.03));
  }
  g.add(mesh(new THREE.SphereGeometry(0.04, 8, 6), light, 0, 0.3, 0.07));
  g.add(mesh(new THREE.SphereGeometry(0.014, 6, 4), mat(C.ink), 0, 0.31, 0.105));
  for (const x of [-0.035, 0.035]) g.add(mesh(new THREE.SphereGeometry(0.011, 6, 4), mat(C.ink), x, 0.35, 0.078));
  g.add(mesh(new THREE.SphereGeometry(0.03, 8, 6), mat(bow), 0, 0.23, 0.07));
  g.scale.setScalar(scale);
  return g;
}

/** A toy drum (toy shop shelves). */
export function toyDrum(shell: THREE.ColorRepresentation = C.red, r = 0.08): THREE.Group {
  const g = new THREE.Group();
  g.add(cyl(r, r, r * 1.2, mat(shell)));
  for (const y of [0, r * 1.2 - 0.012]) g.add(cyl(r + 0.006, r + 0.006, 0.012, mat(C.brass), 0, y));
  g.add(cyl(r - 0.002, r - 0.002, 0.004, mat(C.white), 0, r * 1.2));
  return g;
}

/** A poinsettia in a foil-wrapped pot: whorls of red bracts over dark leaves. */
export function poinsettia(scale = 1, bract: THREE.ColorRepresentation = 0xc42828, seed = 1): THREE.Group {
  const g = new THREE.Group();
  const random = sequence(seed);
  g.add(lathe([[0, 0], [0.08, 0], [0.11, 0.16], [0.12, 0.17], [0, 0.17]], mat(0xb8a040)));
  const leaf = new THREE.Shape();
  leaf.moveTo(0, 0);
  leaf.quadraticCurveTo(0.04, 0.05, 0, 0.14);
  leaf.quadraticCurveTo(-0.04, 0.05, 0, 0);
  const leafGeometry = new THREE.ShapeGeometry(leaf);
  const red = mat(bract, { side: THREE.DoubleSide });
  const green = mat(0x24502c, { side: THREE.DoubleSide });
  const yellow = mat(0xe8c040);
  for (const [cx, cz, cy] of [[0, 0, 0.3], [0.08, 0.03, 0.26], [-0.07, 0.05, 0.25], [0.02, -0.07, 0.27]]) {
    for (let k = 0; k < 7; k++) {
      const a = (k / 7) * Math.PI * 2 + random();
      for (const [m, tilt, s, dy] of [[green, 0.9, 1.25, -0.03], [red, 0.55, 1, 0]] as [THREE.Material, number, number, number][]) {
        const l = mesh(leafGeometry, m, cx, cy + dy, cz);
        l.rotation.set(0, a, 0);
        l.rotateX(-Math.PI / 2 + tilt);
        l.scale.setScalar(s);
        g.add(l);
      }
    }
    g.add(mesh(new THREE.SphereGeometry(0.018, 6, 4), yellow, cx, cy + 0.01, cz));
  }
  g.add(cyl(0.05, 0.05, 0.12, green, 0, 0.15));
  g.scale.setScalar(scale);
  return g;
}

/** A teapot (tea room) in glazed china. */
export function teapot(glaze: THREE.ColorRepresentation = C.white, scale = 1): THREE.Group {
  const g = new THREE.Group();
  const china = mat(glaze);
  g.add(lathe([[0, 0], [0.06, 0], [0.09, 0.05], [0.085, 0.1], [0.05, 0.13], [0.04, 0.14], [0.0, 0.15]], china));
  g.add(mesh(new THREE.SphereGeometry(0.015, 8, 6), china, 0, 0.155, 0));
  const spout = mesh(new THREE.CylinderGeometry(0.012, 0.02, 0.1, 8), china, 0.1, 0.08, 0);
  spout.rotation.z = -0.8;
  g.add(spout);
  g.add(mesh(new THREE.TorusGeometry(0.035, 0.01, 6, 12), china, -0.09, 0.07, 0));
  g.add(turned(mesh(new THREE.TorusGeometry(0.087, 0.006, 4, 20), mat(C.mustard), 0, 0.07, 0), Math.PI / 2));
  g.scale.setScalar(scale);
  return g;
}

/** A three-tier cake stand with little cakes. */
export function cakeStand(): THREE.Group {
  const g = new THREE.Group();
  const china = mat(C.white);
  const colors = [0xe8a0b0, C.cream, 0x9ad0a0, 0xc88a46];
  g.add(cyl(0.008, 0.008, 0.42, mat(C.brass), 0, 0, 0, 6));
  for (let t = 0; t < 3; t++) {
    const r = 0.16 - t * 0.04;
    const y = 0.04 + t * 0.14;
    g.add(cyl(r, r - 0.02, 0.012, china, 0, y));
    const n = 6 - t;
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2;
      g.add(cyl(0.025, 0.028, 0.035, mat(colors[(k + t) % colors.length]), Math.cos(a) * r * 0.65, y + 0.012, Math.sin(a) * r * 0.65, 10));
    }
  }
  return g;
}

/** A small round café table with a lace cloth (scalloped skirt). */
export function cafeTable(cloth: THREE.ColorRepresentation = C.white): THREE.Group {
  const g = new THREE.Group();
  g.add(cyl(0.15, 0.18, 0.03, mat(C.darkWood)));
  g.add(cyl(0.025, 0.025, 0.7, mat(C.darkWood), 0, 0.03));
  g.add(lathe([[0, 0.75], [0.34, 0.75], [0.36, 0.73], [0.38, 0.52], [0.0, 0.52]], mat(cloth, { side: THREE.DoubleSide })));
  for (let k = 0; k < 14; k++) {
    const a = (k / 14) * Math.PI * 2;
    g.add(scaled(mesh(new THREE.SphereGeometry(0.035, 6, 4), mat(cloth), Math.cos(a) * 0.37, 0.52, Math.sin(a) * 0.37), 1, 0.6, 1));
  }
  return g;
}

/** A bentwood café chair facing +z. */
export function bentwoodChair(wood: THREE.ColorRepresentation = C.darkWood): THREE.Group {
  const g = new THREE.Group();
  const w = mat(wood);
  g.add(cyl(0.2, 0.2, 0.04, w, 0, 0.44));
  for (const [x, z] of [[-0.14, -0.14], [0.14, -0.14], [-0.14, 0.14], [0.14, 0.14]]) g.add(cyl(0.015, 0.018, 0.44, w, x, 0, z, 6));
  const back = mesh(new THREE.TorusGeometry(0.16, 0.015, 6, 20, Math.PI), w, 0, 0.62, -0.17);
  g.add(back);
  for (const x of [-0.16, 0.16]) g.add(cyl(0.015, 0.015, 0.2, w, x, 0.44, -0.17, 6));
  return g;
}

/** A brass cash register (the period till every shop counter had). */
export function cashRegister(): THREE.Group {
  const g = new THREE.Group();
  const brass = mat(C.brass);
  const dark = mat(0x8a6a2a);
  g.add(box(0.36, 0.1, 0.3, dark));
  const body = new THREE.Shape([new THREE.Vector2(-0.15, 0), new THREE.Vector2(0.15, 0), new THREE.Vector2(0.15, 0.12), new THREE.Vector2(0.1, 0.24), new THREE.Vector2(-0.15, 0.24)]);
  const bodyMesh = mesh(new THREE.ExtrudeGeometry(body, { depth: 0.34, bevelEnabled: false }), brass, 0.17, 0.1, 0);
  bodyMesh.rotation.y = -Math.PI / 2;
  g.add(bodyMesh);
  g.add(box(0.3, 0.1, 0.06, brass, 0, 0.34, -0.1));
  g.add(box(0.22, 0.05, 0.01, mat(C.white, { glow: 0.3 }), 0, 0.36, -0.065));
  for (let r = 0; r < 3; r++) for (let k = 0; k < 6; k++) g.add(mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.02, 8), mat(C.white), -0.12 + k * 0.048, 0.2 + r * 0.03, 0.07 + r * 0.04));
  const crank = box(0.02, 0.02, 0.14, mat(C.ink), 0.2, 0.2, 0);
  g.add(crank);
  return g;
}

/** A round wall clock with a brass bezel, facing +z. */
export function wallClock(r = 0.16): THREE.Group {
  const g = new THREE.Group();
  g.add(mesh(new THREE.TorusGeometry(r, 0.025, 6, 28), mat(C.brass)));
  g.add(mesh(new THREE.CircleGeometry(r, 28), mat(C.cream), 0, 0, -0.005));
  for (let k = 0; k < 12; k++) {
    const a = (k / 12) * Math.PI * 2;
    g.add(box(0.012, 0.03, 0.005, mat(C.ink), Math.sin(a) * r * 0.8, Math.cos(a) * r * 0.8 - 0.015, 0));
  }
  const hand = box(0.012, r * 0.6, 0.005, mat(C.ink), 0, 0, 0.005);
  hand.rotation.z = -0.9;
  g.add(hand);
  g.add(box(0.012, r * 0.8, 0.005, mat(C.ink), 0, 0, 0.008));
  return g;
}

/** A framed picture (abstract landscape: hills, sky, moon), facing +z. */
export function picture(width: number, height: number, sky: THREE.ColorRepresentation = C.navy, hills: THREE.ColorRepresentation = C.green): THREE.Group {
  const g = new THREE.Group();
  g.add(box(width + 0.08, height + 0.08, 0.03, mat(C.brass), 0, -height / 2 - 0.04));
  g.add(box(width, height * 0.6, 0.01, mat(sky), 0, -height / 2 + height * 0.4 - 0.0, 0.02));
  g.add(box(width, height * 0.4, 0.01, mat(hills), 0, -height / 2, 0.02));
  g.add(mesh(new THREE.CircleGeometry(height * 0.1, 12), mat(C.cream, { glow: 0.4 }), width * 0.25, height * 0.3, 0.03));
  return g;
}

/** A heavy velvet drape swag with tassels (department-store display backdrop). */
export function drape(width: number, height: number, velvet: THREE.ColorRepresentation = C.oxblood): THREE.Group {
  const g = new THREE.Group();
  const v = mat(velvet, { side: THREE.DoubleSide });
  const folds = Math.round(width / 0.14);
  for (let k = 0; k < folds; k++) {
    const fold = mesh(new THREE.CylinderGeometry(0.075, 0.075, height, 10, 1, true, 0, Math.PI), v, -width / 2 + (k + 0.5) * (width / folds), height / 2, 0);
    fold.rotation.y = Math.PI / 2;
    g.add(fold);
  }
  g.add(box(width + 0.1, 0.2, 0.12, mat(C.brass), 0, height - 0.2, 0.05));
  return g;
}

/** A sack of flour or potatoes, slumped (general store). */
export function sack(cloth: THREE.ColorRepresentation = 0xc8b088, h = 0.5): THREE.Group {
  const g = new THREE.Group();
  g.add(lathe([[0, 0], [0.18, 0.01], [0.21, 0.12], [0.19, h * 0.7], [0.1, h * 0.92], [0.06, h], [0.0, h]], mat(cloth)));
  g.add(turned(mesh(new THREE.TorusGeometry(0.07, 0.012, 4, 12), mat(0x8a6a3a), 0, h * 0.88, 0), Math.PI / 2));
  g.add(box(0.16, 0.12, 0.01, mat(C.red), 0, h * 0.35, 0.2));
  return g;
}

/** A hanging sign-free bracket for meat hooks: a brass rail across x with hooks every `spacing`. */
export function meatRail(width: number, y: number, z: number): THREE.Group {
  const g = new THREE.Group();
  const rail = mesh(new THREE.CylinderGeometry(0.018, 0.018, width, 10), mat(C.chrome), 0, y, z);
  rail.rotation.z = Math.PI / 2;
  g.add(rail);
  for (const x of [-width / 2, width / 2]) g.add(box(0.03, 0.12, 0.2, mat(C.chrome), x, y - 0.02, z - 0.1));
  return g;
}

/** A shoe-fitting stool with a sloped foot rest. */
export function fittingStool(): THREE.Group {
  const g = new THREE.Group();
  g.add(box(0.3, 0.3, 0.34, mat(C.walnut)));
  const rest = box(0.24, 0.03, 0.24, mat(C.oxblood), 0, 0.3, 0.02);
  rest.rotation.x = -0.35;
  g.add(rest);
  return g;
}

/** An upholstered bench (shoe shop, barber waiting). */
export function bench(width: number, seat: THREE.ColorRepresentation = C.green): THREE.Group {
  const g = new THREE.Group();
  g.add(box(width, 0.36, 0.42, mat(C.walnut)));
  g.add(box(width - 0.04, 0.1, 0.4, mat(seat), 0, 0.36));
  g.add(box(width, 0.5, 0.1, mat(seat), 0, 0.42, -0.18));
  for (let k = 0; k < Math.round(width / 0.5); k++) g.add(mesh(new THREE.SphereGeometry(0.015, 6, 4), mat(C.brass), -width / 2 + 0.25 + k * 0.5, 0.7, -0.125));
  return g;
}

/** A shoe box with a lid band. */
export function shoeBox(color: THREE.ColorRepresentation): THREE.Mesh[] {
  return [box(0.32, 0.12, 0.18, mat(color)), box(0.33, 0.035, 0.185, mat(new THREE.Color(color).multiplyScalar(0.7)), 0, 0.09)];
}
