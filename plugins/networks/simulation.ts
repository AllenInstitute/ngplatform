/**
 * Force layout of a large network on the graphics card, in WebGL2, in two or
 * three dimensions.  Every step:
 *
 * 1. how far the points reach is found, and each is added into a pyramid of
 *    grids over just that (how many points a cell holds, and their middle),
 *    each in one draw; up to EXACT points, every pair is looked at instead;
 * 2. each link pulls (or pushes) its two ends towards its length, added into
 *    a texture with one texel a point, however many links a point has;
 * 3. each point is pushed by all others: by far ones as whole cells of the
 *    pyramid, each distance once (the cells a parent's neighbours hold that
 *    are not its own neighbours), by near ones as cells of the finest grid;
 *    then come gravity, its group's middle, the mouse; and it moves.
 *
 * Points can also be kept from overlapping (`collide`): each looks at up to
 * four points in each of the cells round it, found by drawing the points'
 * numbers into a grid four times, each time the next number up; counting
 * starts from another point each step, so a crowded cell's are all seen.
 *
 * Repulsion falls off as 1 / distance, and a link's strength is 1 over the
 * smaller number of links its ends have, as in d3-force.  Positions lie in a
 * square (cube) of side `space`, its middle at 0.
 */

import { build } from "./program.js";

export interface Forces {
  repulsion: number;
  spring: number;
  /** The length links aim for. */
  length: number;
  /** Pull towards the middle, the same wherever a point is. */
  gravity: number;
  /** Pull towards the middle, more from further away. */
  centre: number;
  /** Pull towards the middle of a point's group. */
  group: number;
  /** How hard points that overlap are parted, 0 to 1. */
  collide: number;
  /** Push away from the mouse; below 0 it draws points in. */
  mouse: number;
  /** The share of its speed a point loses each step. */
  friction: number;
}

export const FORCES: Forces = { repulsion: 1, spring: 1, length: 10, gravity: 0.25, centre: 0, group: 0, collide: 0, mouse: 0, friction: 0.15 };

/** The side of the space a network of this many points is laid out in: 8,192, and more for large ones. */
export const spaceFor = (points: number, dimensions: 2 | 3) => Math.max(8192, 2 ** Math.ceil(Math.log2(60 * points ** (1 / dimensions))));

/**
 * What repulsion is multiplied by, so that one setting spreads small and
 * large networks alike.  A point at the rim is pushed out by all the others,
 * as (how many) / (how far across); to keep the room each has the same,
 * across has to grow as the square (cube) root of how many.
 */
export const crowd = (points: number, dimensions: 2 | 3) => Math.min(1, (3000 / points) ** (1 - 1 / dimensions));

export interface Network {
  points: number;
  /** Pairs of point numbers. */
  links: Uint32Array;
  dimensions: 2 | 3;
  space: number;
  /** x y z a point. */
  positions: Float32Array;
  /** Each link's length, as a multiple of `length`. */
  lengths?: Float32Array;
  /** Each point's group, or below 0 for none. */
  groups?: Int32Array;
  /** Each point's radius, for `collide`. */
  radii?: Float32Array;
}

/** The finest grid's cells along a side: several cells a point, as points crowd together, within what a texture and a step can hold. */
export function cellsAcross(points: number, dimensions: 2 | 3): number {
  const across = 2 ** (Math.ceil(Math.log2(Math.max(1, points)) / dimensions) + (dimensions === 2 ? 2 : 1));
  return Math.min(dimensions === 2 ? 2048 : 128, Math.max(8, across));
}

/** With no more points than this, repulsion is summed over every pair. */
export const EXACT = 1024;

const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp usampler2D;
uniform sampler2D uPosition;
uniform int uWidth;
uniform float uSpace;
uniform int uLevels;
uniform sampler2D uReach;
#define DIMS __DIMS__
ivec2 texel(int i) { return ivec2(i % uWidth, i / uWidth); }
// The grids' side: as far as the furthest point, but a few that drifted far off do not make the cells of all the others large.
float box = 1.0;
void measure() {
  vec4 r = texelFetch(uReach, ivec2(0), 0);
  box = max(1.0, min(2.002 * r.a, 6.0 * sqrt(r.x / max(1.0, r.y))));
}
// Level l has 4 << l cells a side; a 3-D level's layers lie side by side in rows of 1 << ((l + 3) / 2).
int side(int l) { return 4 << l; }
int across(int l) { return DIMS == 2 ? 1 : 1 << ((l + 3) / 2); }
int tall(int l) { return DIMS == 2 ? side(l) : side(l) * (side(l) / across(l)); }
int below(int l) { int y = 0; for (int k = 0; k < l; ++k) y += tall(k); return y; }
ivec2 cellTexel(int l, int base, ivec3 c) {
  return DIMS == 2 ? ivec2(c.x, base + c.y) : ivec2(c.x + side(l) * (c.z % across(l)), base + c.y + side(l) * (c.z / across(l)));
}
ivec3 cellOf(vec3 p, int l) {
  ivec3 c = clamp(ivec3(floor((p / box + 0.5) * float(side(l)))), ivec3(0), ivec3(side(l) - 1));
  return DIMS == 2 ? ivec3(c.xy, 0) : c;
}
vec3 middle(ivec3 c, int l) {
  vec3 m = ((vec3(c) + 0.5) / float(side(l)) - 0.5) * box;
  return DIMS == 2 ? vec3(m.xy, 0.0) : m;
}
// A direction for two points in one place, the same every time.
vec3 apart(int i) {
  float a = float((i * 7919) % 6283) * 0.001;
  float z = DIMS == 2 ? 0.0 : float((i * 104729) % 2000) * 0.001 - 1.0;
  return vec3(vec2(cos(a), sin(a)) * sqrt(1.0 - z * z), z);
}
`;

/** Red: squared distances added; green: points counted; alpha: the largest coordinate. */
const REACH_VERTEX = `${HEAD}
out vec4 vSum;
void main() {
  vec3 p = texelFetch(uPosition, texel(gl_VertexID), 0).xyz;
  vSum = vec4(dot(p, p), 1.0, 0.0, max(abs(p.x), max(abs(p.y), abs(p.z))));
  gl_Position = vec4(0.0, 0.0, 0.0, 1.0);
  gl_PointSize = 1.0;
}`;

const GRID_VERTEX = `${HEAD}
uniform vec2 uGrid;
out vec4 vSum;
void main() {
  measure();
  vec3 p = texelFetch(uPosition, texel(gl_VertexID), 0).xyz;
  ivec3 c = cellOf(p, gl_InstanceID);
  vSum = vec4(p - middle(c, gl_InstanceID), 1.0);
  vec2 at = vec2(cellTexel(gl_InstanceID, below(gl_InstanceID), c)) + 0.5;
  gl_Position = vec4(at / uGrid * 2.0 - 1.0, 0.0, 1.0);
  gl_PointSize = 1.0;
}`;

const SPRING_VERTEX = `${HEAD}
uniform usampler2D uLinks;
uniform sampler2D uLinkValues;
uniform sampler2D uDegree;
uniform int uLinkWidth;
uniform vec2 uSize;
uniform float uSpring, uLength;
out vec4 vSum;
void main() {
  int k = gl_VertexID / 2;
  ivec2 at = ivec2(k % uLinkWidth, k / uLinkWidth);
  uvec2 ends = texelFetch(uLinks, at, 0).xy;
  bool first = gl_VertexID % 2 == 0;
  int me = int(first ? ends.x : ends.y);
  int other = int(first ? ends.y : ends.x);
  vec3 d = texelFetch(uPosition, texel(other), 0).xyz - texelFetch(uPosition, texel(me), 0).xyz;
  float r = length(d);
  if (r < 1e-6) { d = apart(k) * (first ? 1.0 : -1.0); r = 1.0; }
  float mine = texelFetch(uDegree, texel(me), 0).x;
  float its = texelFetch(uDegree, texel(other), 0).x;
  // The end with fewer links moves more.
  float share = its / (mine + its);
  vSum = vec4(d / r * (r - uLength * texelFetch(uLinkValues, at, 0).x) * uSpring / min(mine, its) * share, 1.0);
  if (me == other) vSum = vec4(0.0);
  gl_Position = vec4((vec2(texel(me)) + 0.5) / uSize * 2.0 - 1.0, 0.0, 1.0);
  gl_PointSize = 1.0;
}`;

const GROUP_VERTEX = `${HEAD}
uniform sampler2D uGroup;
uniform int uGroupWidth;
uniform vec2 uGroupSize;
out vec4 vSum;
void main() {
  int g = int(texelFetch(uGroup, texel(gl_VertexID), 0).x);
  vSum = vec4(texelFetch(uPosition, texel(gl_VertexID), 0).xyz, 1.0);
  gl_Position = g < 0 ? vec4(2.0, 2.0, 2.0, 1.0) : vec4((vec2(g % uGroupWidth, g / uGroupWidth) + 0.5) / uGroupSize * 2.0 - 1.0, 0.0, 1.0);
  gl_PointSize = 1.0;
}`;

const SUM_FRAGMENT = `#version 300 es
precision highp float;
in vec4 vSum;
out vec4 sum;
void main() { sum = vSum; }`;

/** Points looked at in a cell when parting those that overlap. */
const IN_CELL = 4;
const CELL = `
uniform float uCell;
uniform ivec2 uHash;
// Cells far apart may share a texel: what is there is always measured, so that costs time and nothing else.
ivec2 hashed(ivec3 c) { return ivec2((((c.x + c.z * 73) % uHash.x) + uHash.x) % uHash.x, (((c.y + c.z * 151) % uHash.y) + uHash.y) % uHash.y); }
`;
const CELL_VERTEX = `${HEAD}${CELL}
uniform int uPoints, uShift;
flat out int vPoint;
flat out int vOrder;
void main() {
  vPoint = gl_VertexID;
  vOrder = (gl_VertexID + uShift) % uPoints;
  ivec2 at = hashed(ivec3(floor(texelFetch(uPosition, texel(gl_VertexID), 0).xyz / uCell)));
  gl_Position = vec4((vec2(at) + 0.5) / vec2(uHash) * 2.0 - 1.0, (float(vOrder) + 0.5) / float(uPoints) * 2.0 - 1.0, 1.0);
  gl_PointSize = 1.0;
}`;
const CELL_FRAGMENT = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uBefore;
uniform bool uFirst;
uniform int uPoints, uShift;
flat in int vPoint;
flat in int vOrder;
out vec4 point;
void main() {
  if (!uFirst) {
    float had = texelFetch(uBefore, ivec2(gl_FragCoord.xy), 0).x;
    // Number 0 is an empty cell, so a point is its number + 1.
    if (had == 0.0 || vOrder <= (int(had) - 1 + uShift) % uPoints) discard;
  }
  point = vec4(float(vPoint) + 1.0, 0.0, 0.0, 1.0);
}`;

const FULL_VERTEX = `#version 300 es
void main() { gl_Position = vec4(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0, 0.0, 1.0); }`;

const FORCE = `${HEAD}${CELL}
uniform sampler2D uIn0, uIn1, uIn2, uIn3, uRadius;
uniform float uCollide;
// Half of how far this point overlaps those round it, away from them.
vec3 parting(vec3 p, int i) {
  vec3 f = vec3(0.0);
  float mine = texelFetch(uRadius, texel(i), 0).x;
  ivec3 own = ivec3(floor(p / uCell));
  int deep = DIMS == 2 ? 0 : 1;
  for (int z = -deep; z <= deep; ++z) for (int y = -1; y <= 1; ++y) for (int x = -1; x <= 1; ++x) {
    ivec2 at = hashed(own + ivec3(x, y, z));
    vec4 there = vec4(texelFetch(uIn0, at, 0).x, texelFetch(uIn1, at, 0).x, texelFetch(uIn2, at, 0).x, texelFetch(uIn3, at, 0).x);
    for (int k = 0; k < 4; ++k) {
      int j = int(there[k]) - 1;
      if (j < 0 || j == i) continue;
      vec3 d = p - texelFetch(uPosition, texel(j), 0).xyz;
      float r = length(d), least = mine + texelFetch(uRadius, texel(j), 0).x;
      if (r >= least) continue;
      f += (r < 1e-4 ? apart(i) : d / r) * (least - r) * 0.5;
    }
  }
  return f;
}
uniform sampler2D uGridSums;
uniform sampler2D uSprings;
uniform sampler2D uGroup;
uniform sampler2D uGroupSums;
uniform int uGroupWidth, uPoints;
uniform float uRepulsion, uGravity, uCentre, uGroupPull, uMouse, uMouseReach;
uniform vec3 uMouseAt;
// The push of weight points round one middle, spread over a ball of this radius (squared): within it, it falls to
// nothing at the middle.  One point alone pushes as from no nearer than 1.
vec3 push(vec3 d, float weight, float spread2, int i) {
  float r2 = dot(d, d);
  if (r2 < 1e-6) return weight < 1.5 ? apart(i) : vec3(0.0);
  return d * weight / max(max(r2, sqrt(r2)), spread2 * (1.0 - 1.0 / weight));
}
vec3 repulsion(vec3 p, int i) {
  vec3 f = vec3(0.0);
  if (uPoints <= __EXACT__) {
    for (int j = 0; j < uPoints; ++j) if (j != i) f += push(p - texelFetch(uPosition, texel(j), 0).xyz, 1.0, 0.0, i);
    return f;
  }
  measure();
  int base = 0;
  for (int l = 0; l < uLevels; ++l) {
    ivec3 own = cellOf(p, l);
    bool finest = l == uLevels - 1;
    // The disc (ball) as large as a cell.
    float size = box / float(side(l));
    float spread2 = finest ? size * size * (DIMS == 2 ? 0.3183 : 0.3848) : 0.0;
    // Everything the parent's neighbours hold; at the coarsest, everything there is.
    ivec3 lo = l == 0 ? ivec3(0) : max(ivec3(0), (own / 2 - 1) * 2);
    ivec3 hi = l == 0 ? ivec3(side(l) - 1) : min(ivec3(side(l) - 1), (own / 2 + 1) * 2 + 1);
    if (DIMS == 2) { lo.z = 0; hi.z = 0; }
    for (int z = lo.z; z <= hi.z; ++z) for (int y = lo.y; y <= hi.y; ++y) for (int x = lo.x; x <= hi.x; ++x) {
      ivec3 c = ivec3(x, y, z);
      ivec3 away = abs(c - own);
      // Its near neighbours are left to the next, finer level.
      if (!finest && max(away.x, max(away.y, away.z)) <= 1) continue;
      vec4 s = texelFetch(uGridSums, cellTexel(l, base, c), 0);
      vec3 m = middle(c, l);
      if (c == own) { s -= vec4(p - m, 1.0); }
      if (s.w < 0.5) continue;
      f += push(p - (m + s.xyz / s.w), s.w, spread2, i);
    }
    base += tall(l);
  }
  return f;
}
vec3 forceOn(int i, vec3 p) {
  vec3 f = texelFetch(uSprings, texel(i), 0).xyz;
  if (uRepulsion != 0.0) f += repulsion(p, i) * uRepulsion;
  float r = length(p);
  if (r > 1e-6) f -= p / r * uGravity;
  f -= p * uCentre;
  if (uGroupPull != 0.0) {
    int g = int(texelFetch(uGroup, texel(i), 0).x);
    if (g >= 0) {
      vec4 s = texelFetch(uGroupSums, ivec2(g % uGroupWidth, g / uGroupWidth), 0);
      f += (s.xyz / s.w - p) * uGroupPull;
    }
  }
  if (uMouse != 0.0) {
    vec3 d = p - uMouseAt;
    float far = length(d);
    if (far < uMouseReach && far > 1e-6) f += d / far * uMouse * (1.0 - far / uMouseReach);
  }
  if (DIMS == 2) f.z = 0.0;
  return f;
}
`;

const MOVE_FRAGMENT = `${FORCE}
uniform sampler2D uVelocity;
uniform float uHeat, uFriction;
layout(location = 0) out vec4 position;
layout(location = 1) out vec4 velocity;
void main() {
  ivec2 at = ivec2(gl_FragCoord.xy);
  int i = at.x + at.y * uWidth;
  vec4 p = texelFetch(uPosition, at, 0);
  // Texels past the last point; and w: held where it is.
  if (i >= uPoints || p.w > 0.5) { position = p; velocity = vec4(0.0); return; }
  vec3 v = (texelFetch(uVelocity, at, 0).xyz + forceOn(i, p.xyz) * uHeat) * (1.0 - uFriction);
  // No further in a step than a twentieth of the space.
  float speed = length(v);
  if (speed > uSpace * 0.05) v *= uSpace * 0.05 / speed;
  // Parting is a move, not a push: it does not gather speed.
  vec3 part = uCollide > 0.0 ? parting(p.xyz, i) * uCollide : vec3(0.0);
  vec3 q = clamp(p.xyz + v + part, vec3(-0.4999 * uSpace), vec3(0.4999 * uSpace));
  position = vec4(q, p.w);
  velocity = vec4(v, 0.0);
}`;

const FORCE_FRAGMENT = `${FORCE}
out vec4 force;
void main() {
  ivec2 at = ivec2(gl_FragCoord.xy);
  int i = at.x + at.y * uWidth;
  force = i >= uPoints ? vec4(0.0) : vec4(forceOn(i, texelFetch(uPosition, at, 0).xyz), 0.0);
}`;

interface Program {
  use(uniforms: Record<string, number | number[] | WebGLTexture>): void;
  dispose(): void;
}

/** Uniforms that are whole numbers, or textures. */
const WHOLE = new Set(["uWidth", "uLevels", "uLinkWidth", "uGroupWidth", "uPoints", "uShift", "uFirst"]);
const WHOLE_PAIRS = new Set(["uHash"]);

function program(gl: WebGL2RenderingContext, vertex: string, fragment: string): Program {
  const p = build(gl, vertex, fragment);
  const places = new Map<string, WebGLUniformLocation | null>();
  return {
    use(uniforms) {
      gl.useProgram(p);
      let unit = 0;
      for (const [name, value] of Object.entries(uniforms)) {
        if (!places.has(name)) places.set(name, gl.getUniformLocation(p, name));
        const at = places.get(name)!;
        if (at === null) continue;
        if (typeof value === "number") WHOLE.has(name) ? gl.uniform1i(at, value) : gl.uniform1f(at, value);
        else if (WHOLE_PAIRS.has(name)) gl.uniform2iv(at, value as number[]);
        else if (Array.isArray(value)) value.length === 2 ? gl.uniform2fv(at, value) : gl.uniform3fv(at, value);
        else {
          gl.activeTexture(gl.TEXTURE0 + unit);
          gl.bindTexture(gl.TEXTURE_2D, value);
          gl.uniform1i(at, unit++);
        }
      }
    },
    dispose: () => gl.deleteProgram(p),
  };
}

export class Simulation {
  readonly points: number;
  /** The side of the textures with a texel a point. */
  readonly width: number;
  private readonly height: number;
  private readonly links: number;
  private readonly levels: number;
  private readonly grid: [number, number];
  private readonly linkWidth: number;
  private readonly groupWidth: number;
  private readonly textures: WebGLTexture[] = [];
  private readonly programs: Record<"reach" | "grid" | "spring" | "group" | "cell" | "move" | "force", Program>;
  private readonly fixed: Record<"links" | "linkValues" | "degree" | "group" | "radius", WebGLTexture>;
  private readonly sums: Record<"reach" | "grid" | "springs" | "groups", { texture: WebGLTexture; target: WebGLFramebuffer }>;
  private readonly states: { position: WebGLTexture; velocity: WebGLTexture; target: WebGLFramebuffer }[];
  private readonly forceTarget: { texture: WebGLTexture; target: WebGLFramebuffer };
  private readonly empty: WebGLVertexArrayObject;
  /** The grids of `collide`, made when first asked for, and a cell's side. */
  private cells: { texture: WebGLTexture; target: WebGLFramebuffer }[] | undefined;
  private depth: WebGLRenderbuffer | undefined;
  private readonly hash: number;
  private cell = 1;
  private shift = 0;
  private now = 0;
  forces: Forces = { ...FORCES };
  /** Where the mouse is in the layout, and how far it reaches. */
  mouse: { at: [number, number, number]; reach: number } | undefined;

  constructor(private readonly gl: WebGL2RenderingContext, readonly network: Network) {
    for (const [name, what] of [["EXT_color_buffer_float", "draw into numbers"], ["EXT_float_blend", "add numbers up"]]) if (gl.getExtension(name) === null) throw new Error(`this computer's graphics cannot ${what} (${name}), which the simulation needs`);
    const { points, links, dimensions, groups } = network;
    this.points = points;
    this.links = links.length / 2;
    const largest = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    this.width = Math.max(1, Math.ceil(Math.sqrt(points)));
    this.height = Math.max(1, Math.ceil(points / this.width));
    this.linkWidth = Math.max(1, Math.ceil(Math.sqrt(this.links)));
    if (Math.max(this.width, this.linkWidth) > largest) throw new Error(`too large for this computer's graphics: at most ${(largest * largest).toLocaleString()} points or links`);
    const cells = cellsAcross(points, dimensions);
    this.levels = Math.log2(cells) - 1;
    const row = (l: number) => (dimensions === 2 ? 1 : 1 << ((l + 3) >> 1));
    let tall = 0;
    for (let l = 0; l < this.levels; ++l) tall += dimensions === 2 ? 4 << l : (4 << l) * ((4 << l) / row(l));
    this.grid = [cells * row(this.levels - 1), tall];

    const make = (vertex: string, fragment: string) => program(gl, vertex.replace("__DIMS__", String(dimensions)), fragment.replace("__DIMS__", String(dimensions)).replace("__EXACT__", String(EXACT)));
    this.programs = { reach: make(REACH_VERTEX, SUM_FRAGMENT), grid: make(GRID_VERTEX, SUM_FRAGMENT), spring: make(SPRING_VERTEX, SUM_FRAGMENT), group: make(GROUP_VERTEX, SUM_FRAGMENT), cell: make(CELL_VERTEX, CELL_FRAGMENT), move: make(FULL_VERTEX, MOVE_FRAGMENT), force: make(FULL_VERTEX, FORCE_FRAGMENT) };

    const degree = new Float32Array(this.width * this.height);
    for (const p of links) ++degree[p];
    const group = new Float32Array(this.width * this.height).fill(-1);
    let count = 1;
    groups?.forEach((g, i) => {
      group[i] = g;
      count = Math.max(count, g + 1);
    });
    this.groupWidth = Math.ceil(Math.sqrt(count));
    const linkRows = Math.max(1, Math.ceil(this.links / this.linkWidth));
    const pairs = new Uint32Array(2 * this.linkWidth * linkRows);
    pairs.set(links);
    const lengths = new Float32Array(this.linkWidth * linkRows).fill(1);
    if (network.lengths !== undefined) lengths.set(network.lengths);
    this.fixed = {
      links: this.texture(gl.RG32UI, gl.RG_INTEGER, gl.UNSIGNED_INT, this.linkWidth, linkRows, pairs),
      linkValues: this.texture(gl.R32F, gl.RED, gl.FLOAT, this.linkWidth, linkRows, lengths),
      degree: this.texture(gl.R32F, gl.RED, gl.FLOAT, this.width, this.height, degree),
      group: this.texture(gl.R32F, gl.RED, gl.FLOAT, this.width, this.height, group),
      radius: this.texture(gl.R32F, gl.RED, gl.FLOAT, this.width, this.height, null),
    };
    const target = (w: number, h: number) => {
      const texture = this.texture(gl.RGBA32F, gl.RGBA, gl.FLOAT, w, h, null);
      return { texture, target: this.framebuffer([texture]) };
    };
    this.sums = { reach: target(1, 1), grid: target(this.grid[0], this.grid[1]), springs: target(this.width, this.height), groups: target(this.groupWidth, this.groupWidth) };
    this.forceTarget = target(this.width, this.height);
    const start = new Float32Array(4 * this.width * this.height);
    for (let i = 0; i < points; ++i) for (let k = 0; k < dimensions; ++k) start[4 * i + k] = network.positions[3 * i + k];
    this.states = [start, null].map((data) => {
      const position = this.texture(gl.RGBA32F, gl.RGBA, gl.FLOAT, this.width, this.height, data);
      const velocity = this.texture(gl.RGBA32F, gl.RGBA, gl.FLOAT, this.width, this.height, null);
      return { position, velocity, target: this.framebuffer([position, velocity]) };
    });
    this.empty = gl.createVertexArray()!;
    this.hash = Math.min(2048, largest, 2 ** Math.ceil(Math.log2(Math.max(16, 2 * this.width))));
    this.setRadii(network.radii);
  }

  /** Each point's radius, for `collide`: 1 without any. */
  setRadii(radii?: Float32Array): void {
    const { gl } = this;
    const all = new Float32Array(this.width * this.height).fill(radii === undefined ? 1 : 0);
    radii?.forEach((r, i) => (all[i] = r));
    let most = 0;
    for (const r of all) most = Math.max(most, r);
    this.cell = Math.max(1e-3, 2 * most);
    gl.bindTexture(gl.TEXTURE_2D, this.fixed.radius);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.width, this.height, gl.RED, gl.FLOAT, all);
  }

  /** The points in each cell, up to IN_CELL of them. */
  private sortIntoCells(): Record<string, number | number[] | WebGLTexture> {
    const { gl, hash } = this;
    if (this.cells === undefined) {
      this.depth = gl.createRenderbuffer()!;
      gl.bindRenderbuffer(gl.RENDERBUFFER, this.depth);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT32F, hash, hash);
      this.cells = Array.from({ length: IN_CELL }, () => {
        const texture = this.texture(gl.R32F, gl.RED, gl.FLOAT, hash, hash, null);
        const target = this.framebuffer([texture]);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.depth!);
        return { texture, target };
      });
    }
    this.shift = Math.floor((this.shift + 0.618034 * this.points) % this.points);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.viewport(0, 0, hash, hash);
    this.cells.forEach(({ target }, k) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target);
      gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0]);
      gl.clearBufferfv(gl.DEPTH, 0, [1]);
      this.programs.cell.use({ ...this.common(), uCell: this.cell, uHash: [hash, hash], uPoints: this.points, uFirst: k === 0 ? 1 : 0, uShift: this.shift, uBefore: this.cells![(k + IN_CELL - 1) % IN_CELL].texture });
      gl.drawArrays(gl.POINTS, 0, this.points);
    });
    gl.disable(gl.DEPTH_TEST);
    return { uCell: this.cell, uHash: [hash, hash], uRadius: this.fixed.radius, uCollide: this.forces.collide, ...Object.fromEntries(this.cells.map((c, k) => [`uIn${k}`, c.texture])) };
  }

  private texture(inside: number, format: number, type: number, w: number, h: number, data: ArrayBufferView | null): WebGLTexture {
    const { gl } = this;
    const t = gl.createTexture()!;
    this.textures.push(t);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, inside, w, h, 0, format, type, data);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    return t;
  }

  private framebuffer(textures: WebGLTexture[]): WebGLFramebuffer {
    const { gl } = this;
    const f = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, f);
    textures.forEach((t, i) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0));
    gl.drawBuffers(textures.map((_, i) => gl.COLOR_ATTACHMENT0 + i));
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE && !gl.isContextLost()) throw new Error("this computer's graphics could not make room for the network");
    return f;
  }

  /** Where the points are now: a texel each, x y z and whether it is held. */
  get positions(): WebGLTexture {
    return this.states[this.now].position;
  }

  private common() {
    return { uPosition: this.positions, uWidth: this.width, uSpace: this.network.space, uLevels: this.levels, uReach: this.sums.reach.texture };
  }

  /** The sums every point's force is read from. */
  private gather(): Record<string, number | number[] | WebGLTexture> {
    const { gl, sums, fixed, forces, programs } = this;
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.CULL_FACE);
    gl.colorMask(true, true, true, true);
    gl.bindVertexArray(this.empty);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFunc(gl.ONE, gl.ONE);
    const into = (f: WebGLFramebuffer, w: number, h: number) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, f);
      gl.viewport(0, 0, w, h);
      gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0]);
    };
    if (forces.repulsion !== 0 && this.points > EXACT) {
      into(sums.reach.target, 1, 1);
      gl.blendEquationSeparate(gl.FUNC_ADD, gl.MAX);
      programs.reach.use({ uPosition: this.positions, uWidth: this.width });
      gl.drawArrays(gl.POINTS, 0, this.points);
      gl.blendEquation(gl.FUNC_ADD);
      into(sums.grid.target, this.grid[0], this.grid[1]);
      programs.grid.use({ ...this.common(), uGrid: this.grid });
      gl.drawArraysInstanced(gl.POINTS, 0, this.points, this.levels);
    }
    into(sums.springs.target, this.width, this.height);
    if (forces.spring !== 0 && this.links > 0) {
      programs.spring.use({ ...this.common(), uLinks: fixed.links, uLinkValues: fixed.linkValues, uDegree: fixed.degree, uLinkWidth: this.linkWidth, uSize: [this.width, this.height], uSpring: forces.spring, uLength: forces.length });
      gl.drawArrays(gl.POINTS, 0, 2 * this.links);
    }
    if (forces.group !== 0) {
      into(sums.groups.target, this.groupWidth, this.groupWidth);
      programs.group.use({ ...this.common(), uGroup: fixed.group, uGroupWidth: this.groupWidth, uGroupSize: [this.groupWidth, this.groupWidth] });
      gl.drawArrays(gl.POINTS, 0, this.points);
    }
    gl.disable(gl.BLEND);
    return {
      ...this.common(),
      uGridSums: sums.grid.texture,
      uSprings: sums.springs.texture,
      uGroup: fixed.group,
      uGroupSums: sums.groups.texture,
      uGroupWidth: this.groupWidth,
      uPoints: this.points,
      uRepulsion: forces.repulsion,
      uGravity: forces.gravity,
      uCentre: forces.centre,
      uGroupPull: forces.group,
      uMouse: this.mouse === undefined ? 0 : forces.mouse,
      uMouseAt: this.mouse?.at ?? [0, 0, 0],
      uMouseReach: this.mouse?.reach ?? 1,
    };
  }

  /** Moves every point once; `heat` (1 to 0) is how much of the forces is felt. */
  step(heat: number): void {
    const { gl } = this;
    const uniforms = { ...this.gather(), uCollide: 0, ...(this.forces.collide > 0 && this.sortIntoCells()) };
    const [from, to] = [this.states[this.now], this.states[1 - this.now]];
    gl.bindFramebuffer(gl.FRAMEBUFFER, to.target);
    gl.viewport(0, 0, this.width, this.height);
    this.programs.move.use({ ...uniforms, uVelocity: from.velocity, uHeat: heat, uFriction: this.forces.friction });
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.now = 1 - this.now;
  }

  /** The middle of each group (x y z) and how many points it has. */
  groupMiddles(): Float32Array {
    const { gl } = this;
    const was = this.forces;
    this.forces = { ...was, repulsion: 0, spring: 0, group: 1 };
    this.gather();
    this.forces = was;
    const all = new Float32Array(4 * this.groupWidth ** 2);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sums.groups.target);
    gl.readPixels(0, 0, this.groupWidth, this.groupWidth, gl.RGBA, gl.FLOAT, all);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    for (let g = 0; g < all.length; g += 4) if (all[g + 3] > 0) for (let k = 0; k < 3; ++k) all[g + k] /= all[g + 3];
    return all;
  }

  private read(target: WebGLFramebuffer): Float32Array {
    const { gl } = this;
    const all = new Float32Array(4 * this.width * this.height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    gl.readPixels(0, 0, this.width, this.height, gl.RGBA, gl.FLOAT, all);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const out = new Float32Array(3 * this.points);
    for (let i = 0; i < this.points; ++i) for (let k = 0; k < 3; ++k) out[3 * i + k] = all[4 * i + k];
    return out;
  }

  /** x y z a point, read back from the card. */
  readPositions(): Float32Array {
    return this.read(this.states[this.now].target);
  }

  /** The force on each point where it is now. */
  readForces(): Float32Array {
    const { gl } = this;
    const uniforms = this.gather();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.forceTarget.target);
    gl.viewport(0, 0, this.width, this.height);
    this.programs.force.use(uniforms);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return this.read(this.forceTarget.target);
  }

  /** Puts a point somewhere, held there or not. */
  place(i: number, at: readonly number[], held: boolean): void {
    const { gl } = this;
    gl.bindTexture(gl.TEXTURE_2D, this.positions);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, i % this.width, Math.floor(i / this.width), 1, 1, gl.RGBA, gl.FLOAT, Float32Array.of(at[0], at[1], this.network.dimensions === 2 ? 0 : at[2], held ? 1 : 0));
  }

  dispose(): void {
    const { gl } = this;
    for (const p of Object.values(this.programs)) p.dispose();
    for (const t of this.textures) gl.deleteTexture(t);
    for (const f of [...Object.values(this.sums).map((s) => s.target), ...this.states.map((s) => s.target), this.forceTarget.target]) gl.deleteFramebuffer(f);
    this.cells?.forEach((c) => gl.deleteFramebuffer(c.target));
    if (this.depth !== undefined) gl.deleteRenderbuffer(this.depth);
    gl.deleteVertexArray(this.empty);
  }
}
