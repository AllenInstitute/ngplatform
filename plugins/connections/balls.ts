/**
 * Balls and sticks in the 3-D view: a ball at each region, a stick for each
 * link, drawn as solid shapes among Neuroglancer's own (so each hides what
 * is behind it), each ball its region under the mouse.
 */
import type { Drawer3d, Frame3d } from "@ngplatform/sdk";

export interface Ball {
  /** Where it is, along the dimensions of `Shapes.names`, in the viewer's coordinates. */
  at: number[];
  /** Radius in mm. */
  radius: number;
  /** RGB, 0 to 1. */
  colour: number[];
  label?: bigint;
}

export interface Stick {
  a: number;
  b: number;
  radius: number;
  colour: number[];
}

/** What is to be drawn: one object until anything changes. */
export interface Shapes {
  layer: string;
  names: string[];
  balls: Ball[];
  sticks: Stick[];
}

/** A ball of radius 1: its corners (which are its normals too) and triangles. */
export function sphere(around: number, down: number): { points: Float32Array; triangles: Uint16Array } {
  const points: number[] = [];
  const triangles: number[] = [];
  for (let j = 0; j <= down; ++j) {
    const t = (Math.PI * j) / down;
    for (let i = 0; i <= around; ++i) {
      const p = (2 * Math.PI * i) / around;
      points.push(Math.sin(t) * Math.cos(p), Math.sin(t) * Math.sin(p), Math.cos(t));
      if (i === around || j === down) continue;
      const a = j * (around + 1) + i;
      triangles.push(a, a + around + 1, a + 1, a + 1, a + around + 1, a + around + 2);
    }
  }
  return { points: Float32Array.from(points), triangles: Uint16Array.from(triangles) };
}

/** An open tube of radius 1 from z = 0 to 1. */
export function tube(around: number): { points: Float32Array; triangles: Uint16Array } {
  const points: number[] = [];
  const triangles: number[] = [];
  for (let i = 0; i <= around; ++i) {
    const p = (2 * Math.PI * i) / around;
    points.push(Math.cos(p), Math.sin(p), 0, Math.cos(p), Math.sin(p), 1);
    if (i < around) triangles.push(2 * i, 2 * i + 2, 2 * i + 1, 2 * i + 1, 2 * i + 2, 2 * i + 3);
  }
  return { points: Float32Array.from(points), triangles: Uint16Array.from(triangles) };
}

// Places are in mm about the first ball, so that nothing is lost of large coordinates.
const VERTEX = `#version 300 es
precision highp float;
layout(location = 0) in vec3 corner;
layout(location = 1) in vec4 from;      // mm, and the radius
layout(location = 2) in vec4 to;        // mm, and 1 for a stick
layout(location = 3) in vec3 colour;
layout(location = 4) in uint place;     // among the balls with a region, from 1; 0 for none
uniform mat4 toClip;                    // from mm about the first ball
uniform uint firstPick;                 // the first of them's number this frame; 0 for none
out vec3 vNormal;
out vec3 vColour;
flat out uint vPick;
void main() {
  vec3 at;
  if (to.w > 0.5) {
    vec3 along = to.xyz - from.xyz;
    vec3 z = normalize(along + vec3(0.0, 0.0, 1e-9));
    vec3 x = normalize(cross(abs(z.z) < 0.9 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0), z));
    vec3 y = cross(z, x);
    vNormal = corner.x * x + corner.y * y;
    at = from.xyz + along * corner.z + vNormal * from.w;
  } else {
    vNormal = corner;
    at = from.xyz + corner * from.w;
  }
  vColour = colour;
  vPick = place == 0u || firstPick == 0u ? 0u : firstPick + place - 1u;
  gl_Position = toClip * vec4(at, 1.0);
}`;

const fragment = (o: Frame3d["outputs"]) => `#version 300 es
precision highp float;
in vec3 vNormal;
in vec3 vColour;
flat in uint vPick;
uniform vec3 towards;                   // from what is drawn to the eye
layout(location = ${o.color}) out vec4 outColour;
layout(location = ${o.z}) out highp vec4 outZ;
layout(location = ${o.pick}) out highp vec4 outPick;
void main() {
  float lit = abs(dot(normalize(vNormal), towards));
  outColour = vec4(vColour * (0.35 + 0.65 * lit), 1.0);
  outZ = vec4(1.0 - gl_FragCoord.z);
  outPick = vec4(float(vPick));
}`;

function program(gl: WebGL2RenderingContext, outputs: Frame3d["outputs"]): WebGLProgram {
  const p = gl.createProgram()!;
  for (const [kind, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, fragment(outputs)]] as const) {
    const s = gl.createShader(kind)!;
    gl.shaderSource(s, source);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`the balls' shader: ${gl.getShaderInfoLog(s)}`);
    gl.attachShader(p, s);
    gl.deleteShader(s);
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`the balls' program: ${gl.getProgramInfoLog(p)}`);
  return p;
}

/** Display units in a mm, along each axis; a dimension without a unit counts as mm. */
export const displayPerMm = (d: Frame3d["dimensions"]): number[] => [0, 1, 2].map((k) => (d.units[k] === "m" ? 1e-3 / d.scales[k] : 1 / d.scales[k]));

const FLOATS = 11;

export class BallsAndSticks implements Drawer3d {
  shapes: Shapes | undefined;
  private gl: WebGL2RenderingContext | undefined;
  private program: WebGLProgram | undefined;
  /** The shapes the buffers hold, and the view's dimensions they are for. */
  private held: { shapes: Shapes; dimensions: string } | undefined;
  private meshes: { vao: WebGLVertexArrayObject; count: number; at: WebGLBuffer; places: WebGLBuffer; instances: number; points: WebGLBuffer; triangles: WebGLBuffer }[] = [];

  private start(gl: WebGL2RenderingContext, outputs: Frame3d["outputs"]): void {
    this.dispose();
    this.gl = gl;
    this.program = program(gl, outputs);
    this.meshes = [sphere(20, 12), tube(10)].map(({ points, triangles }) => {
      const vao = gl.createVertexArray()!;
      gl.bindVertexArray(vao);
      const [pointsBuffer, trianglesBuffer, at, places] = Array.from({ length: 4 }, () => gl.createBuffer()!);
      gl.bindBuffer(gl.ARRAY_BUFFER, pointsBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, points, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, trianglesBuffer);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, triangles, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, at);
      [[1, 4, 0], [2, 4, 4], [3, 3, 8]].forEach(([where, size, from]) => {
        gl.enableVertexAttribArray(where);
        gl.vertexAttribPointer(where, size, gl.FLOAT, false, 4 * FLOATS, 4 * from);
        gl.vertexAttribDivisor(where, 1);
      });
      gl.bindBuffer(gl.ARRAY_BUFFER, places);
      gl.enableVertexAttribArray(4);
      gl.vertexAttribIPointer(4, 1, gl.UNSIGNED_INT, 0, 0);
      gl.vertexAttribDivisor(4, 1);
      gl.bindVertexArray(null);
      return { vao, count: triangles.length, at, places, instances: 0, points: pointsBuffer, triangles: trianglesBuffer };
    });
  }

  draw(frame: Frame3d): void {
    const { shapes } = this;
    if (shapes === undefined || shapes.balls.length === 0) return;
    const { gl, viewProjection: vp, invViewProjection: inv } = frame;
    const per = displayPerMm(frame.dimensions);
    // The view may show the dimensions in another order.
    const order = frame.dimensions.names.map((name) => shapes.names.indexOf(name));
    if (order.includes(-1)) return;
    if (this.gl !== gl) this.start(gl, frame.outputs);
    const { balls, sticks } = shapes;
    const origin = order.map((from) => balls[0].at[from]);
    const dimensions = JSON.stringify([order, per]);
    if (this.held?.shapes !== shapes || this.held.dimensions !== dimensions) {
      const places = balls.map((b) => order.map((from, k) => (b.at[from] - origin[k]) / per[k]));
      let known = 0;
      this.fill(0, balls.map((b, i) => [...places[i], b.radius, 0, 0, 0, 0, ...b.colour]), balls.map((b) => (b.label === undefined ? 0 : ++known)));
      this.fill(1, sticks.map((s) => [...places[s.a], s.radius, ...places[s.b], 1, ...s.colour]), sticks.map(() => 0));
      this.held = { shapes, dimensions };
    }
    const labels = balls.flatMap((b) => (b.label === undefined ? [] : [b.label]));

    // Display = origin + per × mm.
    const matrix = new Float32Array(16);
    for (let r = 0; r < 4; ++r) {
      for (let c = 0; c < 3; ++c) matrix[4 * c + r] = vp[4 * c + r] * per[c];
      matrix[12 + r] = vp[r] * origin[0] + vp[4 + r] * origin[1] + vp[8 + r] * origin[2] + vp[12 + r];
    }
    // From the far plane's middle to the near one's, in mm.
    const at = (z: number) => [0, 1, 2].map((r) => (inv[8 + r] * z + inv[12 + r]) / (inv[11] * z + inv[15]) / per[r]);
    const [near, far] = [at(-1), at(1)];
    const eye = near.map((v, k) => v - far[k]);
    const length = Math.hypot(...eye) || 1;

    gl.useProgram(this.program!);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.program!, "toClip"), false, matrix);
    gl.uniform3f(gl.getUniformLocation(this.program!, "towards"), eye[0] / length, eye[1] / length, eye[2] / length);
    gl.uniform1ui(gl.getUniformLocation(this.program!, "firstPick"), labels.length === 0 ? 0 : (frame.registerPicks?.(shapes.layer, labels) ?? 0));
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    for (const mesh of this.meshes) {
      if (mesh.instances === 0) continue;
      gl.bindVertexArray(mesh.vao);
      gl.drawElementsInstanced(gl.TRIANGLES, mesh.count, gl.UNSIGNED_SHORT, 0, mesh.instances);
    }
    gl.bindVertexArray(null);
  }

  private fill(k: number, rows: number[][], places: number[]): void {
    const { gl } = this;
    const mesh = this.meshes[k];
    const data = new Float32Array(rows.length * FLOATS);
    rows.forEach((r, i) => data.set(r, i * FLOATS));
    gl!.bindBuffer(gl!.ARRAY_BUFFER, mesh.at);
    gl!.bufferData(gl!.ARRAY_BUFFER, data, gl!.STATIC_DRAW);
    gl!.bindBuffer(gl!.ARRAY_BUFFER, mesh.places);
    gl!.bufferData(gl!.ARRAY_BUFFER, Uint32Array.from(places), gl!.STATIC_DRAW);
    gl!.bindBuffer(gl!.ARRAY_BUFFER, null);
    mesh.instances = rows.length;
  }

  dispose(): void {
    const { gl } = this;
    if (gl === undefined) return;
    for (const m of this.meshes) {
      gl.deleteVertexArray(m.vao);
      for (const b of [m.at, m.places, m.points, m.triangles]) gl.deleteBuffer(b);
    }
    gl.deleteProgram(this.program ?? null);
    this.meshes = [];
    this.held = undefined;
    this.program = undefined;
    this.gl = undefined;
  }
}
