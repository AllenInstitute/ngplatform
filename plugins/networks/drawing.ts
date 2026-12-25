/**
 * Draws a network in WebGL2, straight from the texture its positions are in,
 * so a moving layout never leaves the graphics card.  Points are sprites
 * (eight shapes, or a picture each), links are strips of triangles, straight
 * or curved, with dashes and arrowheads.  In 3-D points are shaded as balls
 * and hide what is behind them.
 *
 * What a pixel shows is found by drawing numbers instead of colours into a
 * few pixels round the mouse; where some points are, by copying those alone
 * into a small texture (`where`).
 */
import type { Sight } from "./camera.js";
import { build } from "./program.js";

export const SHAPES = ["circle", "square", "triangle", "diamond", "pentagon", "hexagon", "star", "cross"] as const;
export type Shape = (typeof SHAPES)[number];

/** How a point or link is shown: as it is, faded (not among those chosen), or not at all. */
export const SHOWN = 0;
export const FADED = 1;
export const HIDDEN = 2;

export interface PointLook {
  /** RGBA, 0 to 255, a point. */
  colours: Uint8Array;
  /** Across, in pixels. */
  sizes: Float32Array;
  shapes: Uint8Array;
  /** Which picture, or -1. */
  images: Int16Array;
  state: Uint8Array;
}

export interface LinkLook {
  colours: Uint8Array;
  /** In pixels. */
  widths: Float32Array;
  state: Uint8Array;
}

export interface Style {
  background: [number, number, number, number];
  pointOpacity: number;
  linkOpacity: number;
  /** What is left of a faded point's or link's opacity. */
  faded: number;
  /** Points and links grow as the view comes closer. */
  growPoints: boolean;
  growLinks: boolean;
  links: boolean;
  /** 0 straight; else how far the middle bows out, as a part of the length. */
  curve: number;
  dash: "solid" | "dashed" | "dotted";
  /** Links shaded from one end's colour to the other's. */
  endColours: boolean;
  arrows: boolean;
  /** Where along the link the head is: 1 at its target. */
  arrowAt: number;
  arrowSize: number;
  /** Links longer than the first (pixels) begin to fade, to `farOpacity` at the second. */
  fadeFrom: number;
  fadeTo: number;
  farOpacity: number;
  /** Light is added up instead of covering what is below. */
  glow: boolean;
  outline: number;
  /** 3-D: points lit as balls; and what is further away nearer the background. */
  balls: boolean;
  haze: number;
}

export const STYLE: Style = { background: [0, 0, 0, 1], pointOpacity: 1, linkOpacity: 0.35, faded: 0.12, growPoints: false, growLinks: false, links: true, curve: 0, dash: "solid", endColours: false, arrows: false, arrowAt: 1, arrowSize: 8, fadeFrom: 1e9, fadeTo: 2e9, farOpacity: 0.25, glow: false, outline: 0, balls: true, haze: 0.4 };

/** Pictures are kept this many pixels across. */
export const IMAGE_SIDE = 128;
const SEGMENTS = 16;

const COMMON = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler2DArray;
uniform sampler2D uPosition, uColour, uLook;
uniform int uWidth;
uniform mat4 uMatrix;
uniform vec2 uView;
uniform float uPixels, uRatio, uFaded, uHaze, uFar;
ivec2 texel(int i) { return ivec2(i % uWidth, i / uWidth); }
// Pixels across, of a point this far away: in 3-D as said in the middle, and larger nearer.
float across(vec4 look, float w, bool grow) { return max(1.0, grow ? look.x * uPixels / w : look.x * uRatio * (uFar > 0.0 ? uFar / w : 1.0)); }
// 1 near, less further away than the middle of the network.
float clear(float w) { return uFar <= 0.0 ? 1.0 : 1.0 - uHaze * clamp((w / uFar - 0.6) / 0.8, 0.0, 1.0); }
`;

const POINT_VERTEX = `${COMMON}
uniform bool uGrow, uPick;
uniform float uOpacity;
out vec4 vColour;
flat out ivec4 vWhat;
flat out float vAcross;
void main() {
  vec4 look = texelFetch(uLook, texel(gl_VertexID), 0);
  gl_Position = uMatrix * vec4(texelFetch(uPosition, texel(gl_VertexID), 0).xyz, 1.0);
  int state = int(look.w);
  if (state == 2 || gl_Position.w <= 0.0 || (uPick && state == 1)) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 1.0; return; }
  vAcross = across(look, gl_Position.w, uGrow);
  gl_PointSize = vAcross + 2.0;
  vColour = texelFetch(uColour, texel(gl_VertexID), 0);
  vColour.a *= uOpacity * (state == 1 ? uFaded : 1.0);
  vWhat = ivec4(int(look.y), int(look.z), gl_VertexID, state);
}`;

const POINT_FRAGMENT = `${COMMON}
uniform sampler2DArray uImages;
uniform bool uPick, uBalls, uSolid;
uniform float uOutline;
uniform vec3 uGround;
in vec4 vColour;
flat in ivec4 vWhat;
flat in float vAcross;
out vec4 colour;
float polygon(vec2 p, float n) {
  // A corner at the top.
  float step = 6.2831853 / n, a = atan(p.x, p.y) + step * 0.5;
  return cos(floor(0.5 + a / step) * step - a) * length(p) - cos(step * 0.5);
}
// Below 0 inside a shape one unit from middle to edge.
float shape(int kind, vec2 p) {
  if (kind == 1) return max(abs(p.x), abs(p.y)) - 0.89;
  if (kind == 2) return polygon(p, 3.0);
  if (kind == 3) return (abs(p.x) + abs(p.y) - 1.0) * 0.7071;
  if (kind == 4) return polygon(p, 5.0);
  if (kind == 5) return polygon(p, 6.0);
  if (kind == 6) {
    float a = mod(atan(p.x, p.y), 1.2566371) - 0.62831853;
    vec2 q = length(p) * vec2(cos(a), abs(sin(a)));
    // The edge from an inner corner (on the axis) to a tip.
    vec2 inner = vec2(0.45, 0.0), tip = vec2(cos(0.62831853), sin(0.62831853)), e = tip - inner;
    return dot(q - inner, normalize(vec2(e.y, -e.x)));
  }
  if (kind == 7) { vec2 q = abs(p); return max(max(q.x, q.y) - 1.0, min(q.x, q.y) - 0.34); }
  return length(p) - 1.0;
}
void main() {
  vec2 p = (gl_PointCoord * 2.0 - 1.0) * vec2(1.0, -1.0) * (vAcross + 2.0) / vAcross;
  float d = shape(vWhat.x, p) * vAcross * 0.5;
  if (uPick) {
    if (d > 1.0) discard;
    int id = vWhat.z + 1;
    colour = vec4(id & 255, (id >> 8) & 255, (id >> 16) & 255, (id >> 24) & 255) / 255.0;
    return;
  }
  float inside = uSolid ? (d <= 0.0 ? 1.0 : 0.0) : clamp(0.5 - d, 0.0, 1.0);
  if (inside <= 0.0) discard;
  vec4 c = vColour;
  if (vWhat.y >= 0 && max(abs(p.x), abs(p.y)) <= 1.0) {
    vec4 t = texture(uImages, vec3(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5, float(vWhat.y)));
    c.rgb = mix(c.rgb, t.rgb / max(t.a, 0.001), t.a);
  } else if (uBalls && vWhat.x == 0) {
    float up = sqrt(max(0.0, 1.0 - dot(p, p)));
    c.rgb *= 0.45 + 0.6 * max(0.0, dot(vec3(p, up), normalize(vec3(-0.4, 0.6, 0.8))));
  }
  if (uOutline > 0.0 && d > -uOutline) c.rgb = mix(c.rgb, 1.0 - uGround, 0.85);
  c.rgb = mix(uGround, c.rgb, clear(1.0 / gl_FragCoord.w));
  c.a *= inside;
  colour = vec4(c.rgb * c.a, c.a);
}`;

const LINK_VERTEX = `${COMMON}
layout(location = 0) in uvec2 aEnds;
layout(location = 1) in vec4 aColour;
layout(location = 2) in vec2 aLook;
uniform bool uGrow, uPick, uEndColours, uHead, uGrowPoints;
uniform float uOpacity, uCurve, uArrowAt, uArrowSize, uFadeFrom, uFadeTo, uFarOpacity;
uniform int uSegments;
uniform vec3 uUp;
out vec4 vColour;
out float vAlong;
out float vSide;
flat out int vLink;
flat out float vWide;
vec4 at(vec3 a, vec3 m, vec3 b, float t) { return uMatrix * vec4(mix(mix(a, m, t), mix(m, b, t), t), 1.0); }
vec2 screen(vec4 c) { return c.xy / c.w * 0.5 * uView; }
void main() {
  vLink = gl_InstanceID;
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  int s = int(aEnds.x), e = int(aEnds.y);
  vec4 ls = texelFetch(uLook, texel(s), 0), le = texelFetch(uLook, texel(e), 0);
  // As its ends are: hidden with either, faded with either.
  float state = max(aLook.y, max(ls.w, le.w));
  if (state > 1.5 || s == e || (uPick && state > 0.5)) return;
  vec3 a = texelFetch(uPosition, texel(s), 0).xyz, b = texelFetch(uPosition, texel(e), 0).xyz;
  // Bows to its own left, so there and back are two curves.
  vec3 toEye = uFar > 0.0 ? uUp : vec3(0.0, 0.0, 1.0);
  vec3 m = (a + b) * 0.5 + cross(toEye, b - a) * uCurve;
  vec4 ca = uMatrix * vec4(a, 1.0), cb = uMatrix * vec4(b, 1.0);
  if (ca.w <= 0.0 || cb.w <= 0.0) return;
  float len = length(screen(cb) - screen(ca));
  float wide = uGrow ? aLook.x * uPixels / (0.5 * (ca.w + cb.w)) : aLook.x * uRatio;
  // Thinner than a pixel is drawn a pixel wide and fainter.
  float faint = min(1.0, wide);
  wide = max(1.0, wide);
  if (uPick) wide += 4.0 * uRatio;
  vWide = wide;
  // The curve stops where its end's point begins.
  float room = max(len, 1.0);
  float endAt = 1.0 - clamp(across(le, cb.w, uGrowPoints) * 0.5 / room, 0.0, 0.45);
  vec4 here; vec2 out2;
  if (uHead) {
    float head = max(uArrowSize * uRatio, wide * 2.5);
    if (len < head * 1.5) return;
    float tip = uArrowAt * endAt;
    here = at(a, m, b, tip);
    vec2 way = normalize(screen(here) - screen(at(a, m, b, tip - 0.02)));
    vec2 side = vec2(-way.y, way.x);
    out2 = gl_VertexID == 0 ? vec2(0.0) : -way * head + side * head * (gl_VertexID == 1 ? 0.45 : -0.45);
    vSide = 0.0; vAlong = 0.0;
  } else {
    float t = float(gl_VertexID / 2) / float(uSegments);
    float side = gl_VertexID % 2 == 0 ? -1.0 : 1.0;
    here = at(a, m, b, t);
    vec2 way = screen(at(a, m, b, min(1.0, t + 0.01))) - screen(at(a, m, b, max(0.0, t - 0.01)));
    way = dot(way, way) > 0.0 ? normalize(way) : vec2(1.0, 0.0);
    out2 = vec2(-way.y, way.x) * side * (wide * 0.5 + 0.5);
    vSide = side * (wide * 0.5 + 0.5);
    vAlong = t * len;
  }
  gl_Position = vec4(here.xy + out2 / (0.5 * uView) * here.w, here.zw);
  float t2 = uHead ? uArrowAt : float(gl_VertexID / 2) / float(uSegments);
  vColour = uEndColours ? mix(texelFetch(uColour, texel(s), 0), texelFetch(uColour, texel(e), 0), t2) : aColour;
  vColour.a *= uOpacity * faint * (state > 0.5 ? uFaded : 1.0) * mix(1.0, uFarOpacity, clamp((len / uRatio - uFadeFrom) / max(1.0, uFadeTo - uFadeFrom), 0.0, 1.0));
}`;

const LINK_FRAGMENT = `${COMMON}
uniform bool uPick, uHead;
uniform int uDash;
uniform vec3 uGround;
in vec4 vColour;
in float vAlong;
in float vSide;
flat in int vLink;
flat in float vWide;
out vec4 colour;
void main() {
  if (uPick) {
    int id = vLink + 1;
    colour = vec4(id & 255, (id >> 8) & 255, (id >> 16) & 255, (id >> 24) & 255) / 255.0;
    return;
  }
  float a = uHead ? 1.0 : clamp(vWide * 0.5 + 0.5 - abs(vSide), 0.0, 1.0);
  if (!uHead && uDash > 0) {
    float unit = vWide * 2.0 + 2.0 * uRatio;
    float on = uDash == 1 ? unit * 2.0 : vWide;
    if (mod(vAlong, on + unit) > on) discard;
  }
  vec4 c = vColour;
  c.rgb = mix(uGround, c.rgb, clear(1.0 / gl_FragCoord.w));
  c.a *= a;
  colour = vec4(c.rgb * c.a, c.a);
}`;

const WHERE_VERTEX = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uPosition;
uniform int uWidth;
uniform float uCount;
layout(location = 0) in uint aPoint;
flat out vec4 vAt;
void main() {
  int i = int(aPoint);
  vAt = texelFetch(uPosition, ivec2(i % uWidth, i / uWidth), 0);
  gl_Position = vec4((float(gl_VertexID) + 0.5) / uCount * 2.0 - 1.0, 0.0, 0.0, 1.0);
  gl_PointSize = 1.0;
}`;
const WHERE_FRAGMENT = `#version 300 es
precision highp float;
flat in vec4 vAt;
out vec4 at;
void main() { at = vAt; }`;

type Uniform = number | boolean | number[] | Float32Array;
const WHOLE = new Set(["uWidth", "uSegments", "uDash", "uPosition", "uColour", "uLook", "uImages"]);

export class Drawing {
  private readonly programs: Record<"point" | "link" | "where", { program: WebGLProgram; at: Map<string, WebGLUniformLocation | null> }>;
  private readonly colour: WebGLTexture;
  private readonly look: WebGLTexture;
  private readonly images: WebGLTexture;
  private readonly rows: number;
  private readonly count: number;
  private readonly linkArray: WebGLVertexArrayObject;
  private readonly none: WebGLVertexArrayObject;
  private readonly buffers: WebGLBuffer[] = [];
  private readonly picked: { texture: WebGLTexture; depth: WebGLRenderbuffer; target: WebGLFramebuffer };
  private asked: { array: WebGLVertexArrayObject; buffer: WebGLBuffer; texture: WebGLTexture; target: WebGLFramebuffer; count: number } | undefined;
  style: Style = { ...STYLE };

  constructor(private readonly gl: WebGL2RenderingContext, private readonly points: number, private readonly width: number, links: Uint32Array) {
    this.rows = Math.max(1, Math.ceil(points / width));
    this.count = links.length / 2;
    const make = (vertex: string, fragment: string) => ({ program: build(gl, vertex, fragment), at: new Map<string, WebGLUniformLocation | null>() });
    this.programs = { point: make(POINT_VERTEX, POINT_FRAGMENT), link: make(LINK_VERTEX, LINK_FRAGMENT), where: make(WHERE_VERTEX, WHERE_FRAGMENT) };
    this.colour = this.texture();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, this.rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    this.look = this.texture();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, this.rows, 0, gl.RGBA, gl.FLOAT, null);
    this.images = gl.createTexture()!;
    this.setImages([]);
    this.none = gl.createVertexArray()!;
    this.linkArray = gl.createVertexArray()!;
    gl.bindVertexArray(this.linkArray);
    const attribute = (at: number, data: ArrayBufferView | number) => {
      const b = gl.createBuffer()!;
      this.buffers.push(b);
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      typeof data === "number" ? gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW) : gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(at);
      gl.vertexAttribDivisor(at, 1);
    };
    attribute(0, links);
    gl.vertexAttribIPointer(0, 2, gl.UNSIGNED_INT, 0, 0);
    attribute(1, 4 * this.count);
    gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, true, 0, 0);
    attribute(2, 8 * this.count);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    const texture = this.texture();
    const depth = gl.createRenderbuffer()!;
    this.picked = { texture, depth, target: gl.createFramebuffer()! };
    gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.picked.target);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  private texture(): WebGLTexture {
    const { gl } = this;
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    return t;
  }

  setPoints({ colours, sizes, shapes, images, state }: PointLook): void {
    const { gl, width, rows } = this;
    const rgba = new Uint8Array(4 * width * rows);
    rgba.set(colours);
    const look = new Float32Array(4 * width * rows);
    for (let i = 0; i < this.points; ++i) {
      look[4 * i] = sizes[i];
      look[4 * i + 1] = shapes[i];
      look[4 * i + 2] = images[i];
      look[4 * i + 3] = state[i];
    }
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.bindTexture(gl.TEXTURE_2D, this.colour);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, rows, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    gl.bindTexture(gl.TEXTURE_2D, this.look);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, rows, gl.RGBA, gl.FLOAT, look);
  }

  setLinks({ colours, widths, state }: LinkLook): void {
    const { gl } = this;
    const look = new Float32Array(2 * this.count);
    for (let i = 0; i < this.count; ++i) {
      look[2 * i] = widths[i];
      look[2 * i + 1] = state[i];
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers[1]);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, colours);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers[2]);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, look);
  }

  /** The pictures points can show, IMAGE_SIDE across. */
  setImages(pictures: TexImageSource[]): void {
    const { gl } = this;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.images);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, pictures.length === 0 ? 1 : IMAGE_SIDE, pictures.length === 0 ? 1 : IMAGE_SIDE, Math.max(1, pictures.length), 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    pictures.forEach((p, i) => gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, i, IMAGE_SIDE, IMAGE_SIDE, 1, gl.RGBA, gl.UNSIGNED_BYTE, p));
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  }

  private use(which: "point" | "link" | "where", uniforms: Record<string, Uniform>): void {
    const { gl } = this;
    const { program, at } = this.programs[which];
    gl.useProgram(program);
    for (const [name, v] of Object.entries(uniforms)) {
      if (!at.has(name)) at.set(name, gl.getUniformLocation(program, name));
      const l = at.get(name)!;
      if (l === null) continue;
      if (typeof v === "boolean") gl.uniform1i(l, v ? 1 : 0);
      else if (typeof v === "number") WHOLE.has(name) ? gl.uniform1i(l, v) : gl.uniform1f(l, v);
      else if (v.length === 16) gl.uniformMatrix4fv(l, false, v);
      else v.length === 2 ? gl.uniform2fv(l, v) : gl.uniform3fv(l, v);
    }
  }

  private bind(positions: WebGLTexture): void {
    const { gl } = this;
    [positions, this.colour, this.look].forEach((t, i) => {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, t);
    });
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.images);
    gl.activeTexture(gl.TEXTURE0);
  }

  /** `ratio`: device pixels to one of the page's; `far`: how far the middle of the network is (0 in 2-D). */
  private common(s: Sight, ratio: number, far: number): Record<string, Uniform> {
    const { style } = this;
    return { uPosition: 0, uColour: 1, uLook: 2, uImages: 3, uWidth: this.width, uMatrix: s.matrix, uView: [s.width, s.height], uPixels: s.pixels, uRatio: ratio, uFaded: style.faded, uHaze: style.haze, uFar: far, uGround: style.background.slice(0, 3) };
  }

  private drawPoints(common: Record<string, Uniform>, pick: boolean): void {
    const { gl, style } = this;
    const deep = (common.uFar as number) > 0;
    this.use("point", { ...common, uPick: pick, uGrow: style.growPoints, uOpacity: style.pointOpacity, uBalls: deep && style.balls, uSolid: deep, uOutline: style.outline * (common.uRatio as number) });
    gl.bindVertexArray(this.none);
    gl.drawArrays(gl.POINTS, 0, this.points);
  }

  private drawLinks(common: Record<string, Uniform>, s: Sight, pick: boolean): void {
    const { gl, style } = this;
    if (!style.links || this.count === 0) return;
    const segments = style.curve === 0 ? 1 : SEGMENTS;
    const uniforms = { ...common, uPick: pick, uGrow: style.growLinks, uGrowPoints: style.growPoints, uEndColours: style.endColours, uOpacity: style.linkOpacity, uCurve: style.curve, uArrowAt: style.arrowAt, uArrowSize: style.arrowSize, uFadeFrom: style.fadeFrom, uFadeTo: style.fadeTo, uFarOpacity: style.farOpacity, uSegments: segments, uUp: s.back, uDash: pick ? 0 : ["solid", "dashed", "dotted"].indexOf(style.dash) };
    gl.bindVertexArray(this.linkArray);
    this.use("link", { ...uniforms, uHead: false });
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 2 * (segments + 1), this.count);
    if (style.arrows && !pick) {
      this.use("link", { ...uniforms, uHead: true });
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 3, this.count);
    }
    gl.bindVertexArray(null);
  }

  /** Draws onto the canvas. */
  draw(positions: WebGLTexture, s: Sight, ratio: number, far: number): void {
    const { gl, style } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, s.width, s.height);
    gl.disable(gl.SCISSOR_TEST);
    gl.depthMask(true);
    const [r, g, b, a] = style.background;
    gl.clearColor(r * a, g * a, b * a, a);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    this.bind(positions);
    const common = this.common(s, ratio, far);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFunc(gl.ONE, style.glow ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA);
    if (far > 0) {
      // Balls first: they hide the links behind them.
      gl.enable(gl.DEPTH_TEST);
      this.drawPoints(common, false);
      gl.depthMask(false);
      this.drawLinks(common, s, false);
      gl.depthMask(true);
      gl.disable(gl.DEPTH_TEST);
    } else {
      gl.disable(gl.DEPTH_TEST);
      this.drawLinks(common, s, false);
      this.drawPoints(common, false);
    }
    gl.disable(gl.BLEND);
  }

  /** The point, or else the link, nearest this pixel (from the top left) within a few. */
  pick(positions: WebGLTexture, s: Sight, ratio: number, far: number, x: number, y: number, links = true): { point: number } | { link: number } | undefined {
    const { gl, picked } = this;
    const reach = Math.max(2, Math.round(3 * ratio));
    const [left, low] = [Math.round(x) - reach, Math.round(s.height - y) - reach];
    const side = 2 * reach + 1;
    gl.bindTexture(gl.TEXTURE_2D, picked.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, side, side, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindRenderbuffer(gl.RENDERBUFFER, picked.depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, side, side);
    gl.bindFramebuffer(gl.FRAMEBUFFER, picked.target);
    // The whole view, moved so that these few pixels are the target's.
    gl.viewport(-left, -low, s.width, s.height);
    gl.disable(gl.BLEND);
    this.bind(positions);
    const common = this.common(s, ratio, far);
    const nearest = (draw: () => void): number => {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      if (far > 0) gl.enable(gl.DEPTH_TEST);
      draw();
      gl.disable(gl.DEPTH_TEST);
      const px = new Uint8Array(4 * side * side);
      gl.readPixels(0, 0, side, side, gl.RGBA, gl.UNSIGNED_BYTE, px);
      let [best, found] = [Infinity, 0];
      for (let i = 0; i < side * side; ++i) {
        const id = px[4 * i] + 256 * px[4 * i + 1] + 65536 * px[4 * i + 2] + 16777216 * px[4 * i + 3];
        const d = ((i % side) - reach) ** 2 + (Math.floor(i / side) - reach) ** 2;
        if (id > 0 && d < best) [best, found] = [d, id];
      }
      return found - 1;
    };
    const point = nearest(() => this.drawPoints(common, true));
    const link = point < 0 && links ? nearest(() => this.drawLinks(common, s, true)) : -1;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return point >= 0 ? { point } : link >= 0 ? { link } : undefined;
  }

  /** Where these points are now (x y z each), without reading the others back. */
  where(positions: WebGLTexture, points: Uint32Array): Float32Array {
    const { gl } = this;
    const count = points.length;
    if (count === 0) return new Float32Array(0);
    if (this.asked?.count !== count) {
      this.dropAsked();
      const array = gl.createVertexArray()!;
      const buffer = gl.createBuffer()!;
      gl.bindVertexArray(array);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, 4 * count, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribIPointer(0, 1, gl.UNSIGNED_INT, 0, 0);
      const texture = this.texture();
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, count, 1, 0, gl.RGBA, gl.FLOAT, null);
      const target = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, target);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      this.asked = { array, buffer, texture, target, count };
    }
    const { array, buffer, target } = this.asked!;
    gl.bindVertexArray(array);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, points);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.viewport(0, 0, count, 1);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    this.bind(positions);
    this.use("where", { uPosition: 0, uWidth: this.width, uCount: count });
    gl.drawArrays(gl.POINTS, 0, count);
    const all = new Float32Array(4 * count);
    gl.readPixels(0, 0, count, 1, gl.RGBA, gl.FLOAT, all);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(null);
    const out = new Float32Array(3 * count);
    for (let i = 0; i < count; ++i) for (let k = 0; k < 3; ++k) out[3 * i + k] = all[4 * i + k];
    return out;
  }

  private dropAsked(): void {
    const { gl, asked } = this;
    if (asked === undefined) return;
    gl.deleteVertexArray(asked.array);
    gl.deleteBuffer(asked.buffer);
    gl.deleteTexture(asked.texture);
    gl.deleteFramebuffer(asked.target);
    this.asked = undefined;
  }

  dispose(): void {
    const { gl } = this;
    this.dropAsked();
    for (const { program } of Object.values(this.programs)) gl.deleteProgram(program);
    for (const t of [this.colour, this.look, this.images, this.picked.texture]) gl.deleteTexture(t);
    for (const b of this.buffers) gl.deleteBuffer(b);
    gl.deleteRenderbuffer(this.picked.depth);
    gl.deleteFramebuffer(this.picked.target);
    gl.deleteVertexArray(this.linkArray);
    gl.deleteVertexArray(this.none);
  }
}
