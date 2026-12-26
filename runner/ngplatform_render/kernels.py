"""The path tracer's CUDA kernels, and the layout of the parameter block they read.

One thread per pixel.  A pass adds one sample to every pixel of the
accumulation buffer; the image is the buffer's mean, tone-mapped.

The volume is a participating medium.  At a point x with texture value
t (the source's values scaled to 0..1), the transfer function gives a
colour and an opacity a(t); the extinction is sigma = density * a(t)
(per display unit), times a label's opacity when a label volume is
given, and 0 where x is cut away.  Free paths are sampled by delta
(Woodcock) tracking against a majorant grid: the largest sigma in each
brick of the volume, from the brick's least and greatest texture value
(Novák et al. 2018).  A collision scatters either off a surface, with
the gradient as its normal (diffuse plus a glossy lobe), or in the
volume, with a Henyey-Greenstein phase function; the probability of the
surface comes from the gradient's magnitude (Kroes et al. 2012,
"hybrid scattering").  At each collision the key light (directional)
is sampled with a shadow ray whose transmittance is estimated by ratio
tracking; the environment light is reached by paths that leave the
volume.  The key light is a delta light and the environment is never
sampled directly, so no contribution is counted twice.
"""

from __future__ import annotations

import json
from pathlib import Path

from .geometry import GEOMETRY_SOURCE

# Names of the float parameters, in order.  Vectors take consecutive slots.
_FIELDS: list[tuple[str, int]] = [(f["name"], f["size"]) for f in json.loads((Path(__file__).parent / "params.json").read_text())["fields"]]

OFFSETS: dict[str, int] = {}
_o = 0
for _name, _n in _FIELDS:
    OFFSETS[_name] = _o
    _o += _n
NPARAMS = _o

TF_SIZE = 1024

_DEFINES = "\n".join(f"#define P_{k} {v}" for k, v in OFFSETS.items())


# Objects (objects.py, geometry.py): meshes path traced as surfaces, and the image within them as the
# medium, in place of the volume.  A path is inside or outside the meshes, and changes at each crossing
# (the meshes are closed): inside, it is tracked through the image within them (held as bricks found
# through a page table) with one majorant; at a crossing it is scattered by the surface with the chance
# OBJ_SURF (diffuse, the object's colour), else goes on through.
OBJECTS_SOURCE = r"""
struct Obj {
  Geo G;
  cudaTextureObject_t atlas;  // the bricks, values 0..1, linear filtering
  const int* top;             // the top table: a cell's sub-table, or -1
  const int* sub;             // the sub-tables: a page's brick, or -1
  const float* col;           // per object: r, g, b
};

// The image within the objects at q (voxel index coordinates of its level): 0 outside every brick.
__device__ __forceinline__ float objval(const float* P, const Obj& O, V3 q) {
  float px = P[P_OBJ_PAGE], py = P[P_OBJ_PAGE + 1], pz = P[P_OBJ_PAGE + 2];
  int gx = (int)floorf((q.x + 0.5f) / px), gy = (int)floorf((q.y + 0.5f) / py), gz = (int)floorf((q.z + 0.5f) / pz);
  int rx = gx - (int)P[P_OBJ_ORIGIN], ry = gy - (int)P[P_OBJ_ORIGIN + 1], rz = gz - (int)P[P_OBJ_ORIGIN + 2];
  if (rx < 0 || ry < 0 || rz < 0) return 0.f;
  int cx = rx >> 4, cy = ry >> 4, cz = rz >> 4;
  int tx = (int)P[P_OBJ_TOPDIMS], ty = (int)P[P_OBJ_TOPDIMS + 1], tz = (int)P[P_OBJ_TOPDIMS + 2];
  if (cx >= tx || cy >= ty || cz >= tz) return 0.f;
  int c = O.top[((u64)cz * ty + cy) * tx + cx];
  if (c < 0) return 0.f;
  int b = O.sub[(((u64)c * 16 + (rz & 15)) * 16 + (ry & 15)) * 16 + (rx & 15)];
  if (b < 0) return 0.f;
  int ax = (int)P[P_OBJ_ATLAS], ay = (int)P[P_OBJ_ATLAS + 1];
  int bx = b % ax, by = (b / ax) % ay, bz = b / (ax * ay);
  // Within the brick (its apron of one voxel first); texture centres at i + 0.5.
  float lx = q.x - gx * px + 1.f, ly = q.y - gy * py + 1.f, lz = q.z - gz * pz + 1.f;
  return tex3D<float>(O.atlas, bx * (px + 2.f) + lx + 0.5f, by * (py + 2.f) + ly + 0.5f, bz * (pz + 2.f) + lz + 0.5f);
}

// The medium inside the objects at world point w: extinction, and colour in rgb (when asked).
__device__ __forceinline__ float objmedium(const Scene& S, const Obj& O, V3 w, V3* rgb) {
  const float* P = S.P;
  float t = objval(P, O, aff(P + P_OBJ_VOX_FROM_WORLD, w));
  float4 c = tflookup(S, t);
  if (rgb) *rgb = v3(c.x, c.y, c.z);
  if (cut(P, w, aff(P + P_VOX_FROM_WORLD, w))) return 0.f;
  return P[P_DENSITY] * c.w * P[P_OBJ_EM];
}

// The nearest crossing of a mesh along the ray after t (world distance), or -1; the triangle in *tri.
__device__ __forceinline__ float objhit(const float* P, const Obj& O, V3 ow, V3 dw, float t, int* tri) {
  V3 o = aff(P + P_OBJ_PHYS_FROM_WORLD, ow), d = lin(P + P_OBJ_PHYS_FROM_WORLD, dw);
  return geohit(O.G, o, d, t, 1e30f, tri);
}

// Inside an object, from ta to tb with one majorant: delta tracking (mode 0: the collision, or -1) or
// ratio tracking (mode 1: the transmittance, multiplied into *T).
__device__ float objtrack(const Scene& S, const Obj& O, V3 ow, V3 dw, float ta, float tb, Rng& rng, int mode, float* T) {
  float M = S.P[P_OBJ_MAJ] * S.P[P_OBJ_EM];
  if (M <= 0.f) return -1.f;
  float t = ta;
  for (int k = 0; k < 65536; ++k) {
    t -= logf(1.f - rnd(rng)) / M;
    if (t >= tb) break;
    float s = objmedium(S, O, ow + dw * t, 0);
    if (mode == 0) {
      if (rnd(rng) * M < s) return t;
    } else {
      *T *= fmaxf(0.f, 1.f - s / M);
      if (*T < 0.05f) {
        if (rnd(rng) < 0.5f) { *T = 0.f; return -1.f; }
        *T *= 2.f;
      }
    }
  }
  return -1.f;
}

// The transmittance from ow along dw (inside: whether ow is inside an object): the image within the
// objects, and each surface crossed lets through 1 - OBJ_SURF.
__device__ float objtrans(const Scene& S, const Obj& O, V3 ow, V3 dw, bool inside, Rng& rng) {
  const float* P = S.P;
  float T = 1.f, t = 0.f;
  for (int g = 0; g < 256; ++g) {
    int tri;
    float th = objhit(P, O, ow, dw, t, &tri);
    if (inside) objtrack(S, O, ow, dw, t, th < 0.f ? t : th, rng, 1, &T);
    if (T <= 0.f || th < 0.f) break;
    V3 w = ow + dw * th;
    if (!cut(P, w, aff(P + P_VOX_FROM_WORLD, w))) T *= geokind(O.G, tri) != GEO_TRIANGLE ? 0.f : 1.f - P[P_OBJ_SURF];
    if (T <= 0.f) break;
    inside = !inside;
    t = th + P[P_OBJ_EPS];
  }
  return T;
}

extern "C" __global__ void trace_obj(const float* P, const float* tf, cudaTextureObject_t env, const float* tris, const int* gkind, const int* tobj,
                                     const float* nodes, const int* kids, int ntri, cudaTextureObject_t atlas, const int* top,
                                     const int* sub, const float* col, float4* accum, float4* aux, int W, int H, const volatile int* cutp, int pass) {
  __shared__ int stop;
  if (threadIdx.x == 0 && threadIdx.y == 0) stop = *cutp >= pass;
  __syncthreads();
  if (stop) return;
  int x = blockIdx.x * blockDim.x + threadIdx.x, y = blockIdx.y * blockDim.y + threadIdx.y;
  if (x >= W || y >= H) return;
  Scene S; S.P = P; S.tf = tf; S.env = env; S.lab = 0; S.lut = 0; S.lutflags = 0; S.maj = 0; S.dmaj = 0;
  Obj O; O.G.tris = tris; O.G.kind = gkind; O.G.tobj = tobj; O.G.nodes = nodes; O.G.kids = kids; O.G.n = ntri;
  O.atlas = atlas; O.top = top; O.sub = sub; O.col = col;
  Rng rng; rng.s = pcg((u32)(y * W + x) ^ pcg((u32)P[P_FRAME] * 9781u + 1u));
  V3 ow, dw;
  ray(P, x, y, W, H, rnd(rng), rnd(rng), rng, &ow, &dw, true);
  V3 L = v3(0.f, 0.f, 0.f), thr = v3(1.f, 1.f, 1.f);
  float alpha = 0.f;
  bool inside = P[P_OBJ_EYE_INSIDE] > 0.f;
  int obj = -1;  // the object the path is in (its colour tints the image there)
  V3 auxa = v3(0.f, 0.f, 0.f), auxn = v3(0.f, 0.f, 0.f);  // the denoiser's guides: albedo and normal where the ray first scatters
  int maxb = (int)P[P_MAX_BOUNCES];
  V3 ldir = pv(P, P_LIGHT_DIR), lrgb = pv(P, P_LIGHT_RGB);
  for (int bounce = 0; bounce <= maxb; ++bounce) {
    // The next event along the ray: a collision in the image within an object, a surface, or leaving.
    float t = 0.f, tc = -1.f;
    int hit = -1;
    for (int g = 0; g < 256; ++g) {
      int tri;
      float th = objhit(P, O, ow, dw, t, &tri);
      if (inside) {
        float r = objtrack(S, O, ow, dw, t, th < 0.f ? t : th, rng, 0, 0);
        if (r >= 0.f) { tc = r; break; }
      }
      if (th < 0.f) break;
      V3 w = ow + dw * th;
      // A tube or a sphere (a streamline's, a skeleton's, a point's) is an opaque surface; a mesh scatters with OBJ_SURF.
      bool solid = geokind(O.G, tri) != GEO_TRIANGLE;
      if (!cut(P, w, aff(P + P_VOX_FROM_WORLD, w)) && (solid || rnd(rng) < P[P_OBJ_SURF])) { tc = th; hit = tri; break; }
      inside = !inside;
      if (inside) obj = O.G.tobj[tri];
      t = th + P[P_OBJ_EPS];
    }
    if (tc < 0.f) {
      if (bounce == 0) {
        L = pv(P, P_BG) * P[P_BG + 3];
        alpha = P[P_BG + 3];
        auxa = L;
      } else {
        L = L + thr * envlight(S, dw);
      }
      break;
    }
    if (bounce == 0) alpha = 1.f;
    V3 w = ow + dw * tc;
    V3 wo = dw * -1.f;
    if (hit >= 0) {
      // A surface: diffuse in the object's colour, a little gloss, lit from the side the path came.
      int ob = O.G.tobj[hit];
      V3 albedo = v3(O.col[3 * ob], O.col[3 * ob + 1], O.col[3 * ob + 2]) * P[P_ALBEDO];
      // The triangle's normal in world: its physical normal through the transpose of phys_from_world's linear part.
      V3 np = geonormal(O.G, hit, aff(P + P_OBJ_PHYS_FROM_WORLD, w));
      const float* A = P + P_OBJ_PHYS_FROM_WORLD;
      V3 nw = norm3(v3(A[0] * np.x + A[4] * np.y + A[8] * np.z, A[1] * np.x + A[5] * np.y + A[9] * np.z, A[2] * np.x + A[6] * np.y + A[10] * np.z));
      if (dot3(nw, wo) < 0.f) nw = nw * -1.f;
      if (bounce == 0) { auxa = albedo; auxn = nw; }
      V3 sw = w + nw * P[P_OBJ_EPS];
      // The light reaches the surface on the path's side: inside or not as the path was there.
      float Tl = dot3(nw, ldir) > 0.f ? objtrans(S, O, sw, ldir, inside, rng) : 0.f;
      if (Tl > 0.f) L = L + thr * brdf_cos(nw, wo, ldir, albedo, 0.08f, 0.45f) * lrgb * Tl;
      thr = thr * albedo;
      dw = cosdir(nw, rng);
      ow = sw;
    } else {
      // In the image within an object, as the volume's collisions are: a surface of its own (by the
      // gradient) or the medium.
      V3 col;
      objmedium(S, O, w, &col);
      if (obj >= 0 && P[P_OBJ_MIX] > 0.f) {
        float m = P[P_OBJ_MIX];
        col = col * (1.f - m) + v3(O.col[3 * obj], O.col[3 * obj + 1], O.col[3 * obj + 2]) * m;
      }
      V3 albedo = col * P[P_ALBEDO];
      V3 q = aff(P + P_OBJ_VOX_FROM_WORLD, w);
      V3 gv = v3(objval(P, O, q + v3(1.f, 0.f, 0.f)) - objval(P, O, q - v3(1.f, 0.f, 0.f)),
                 objval(P, O, q + v3(0.f, 1.f, 0.f)) - objval(P, O, q - v3(0.f, 1.f, 0.f)),
                 objval(P, O, q + v3(0.f, 0.f, 1.f)) - objval(P, O, q - v3(0.f, 0.f, 1.f))) * 0.5f;
      float gm = len3(gv);
      float tm = objval(P, O, q);
      float psurf = P[P_SHADE_MIX] * (1.f - expf(-P[P_GRAD_SCALE] * gm));
      if (bounce == 0) {
        auxa = albedo;
        if (gm > 1e-6f) auxn = norm3(lin3(P + P_OBJ_NORMAL, gv)) * (-(1.f - expf(-P[P_GRAD_SCALE] * gm)));
      }
      float Tl = objtrans(S, O, w, ldir, true, rng);
      if (rnd(rng) < psurf) {
        V3 n = norm3(lin3(P + P_OBJ_NORMAL, gv)) * -1.f;
        if (dot3(n, wo) < 0.f) n = n * -1.f;
        float spec = tfmat(S, tm, 0), rough = tfmat(S, tm, 1);
        if (Tl > 0.f) L = L + thr * brdf_cos(n, wo, ldir, albedo, spec, rough) * lrgb * Tl;
        dw = cosdir(n, rng);
        thr = thr * albedo;
      } else {
        float gg = P[P_PHASE_G];
        if (Tl > 0.f) L = L + thr * albedo * lrgb * (hg(dot3(dw, ldir), gg) * Tl);
        thr = thr * albedo;
        dw = hgdir(dw, gg, rng);
      }
      ow = w;
      inside = true;
    }
    if (bounce >= 2) {
      float qq = fminf(0.95f, fmaxf(thr.x, fmaxf(thr.y, thr.z)));
      if (rnd(rng) > qq) break;
      thr = thr * (1.f / qq);
    }
  }
  int i = y * W + x;
  float4 a = accum[i];
  accum[i] = make_float4(a.x + L.x, a.y + L.y, a.z + L.z, a.w + alpha);
  ADD_AUX(aux, i, auxa, auxn);
}

// The first surface each pixel's ray meets (not cut away): GL depth (0..1) and the world distance, or 1 / -1.
extern "C" __global__ void firsthit_obj(const float* P, const float* tris, const int* gkind, const int* tobj, const float* nodes, const int* kids,
                                        int ntri, float* depth, int W, int H) {
  int x = blockIdx.x * blockDim.x + threadIdx.x, y = blockIdx.y * blockDim.y + threadIdx.y;
  if (x >= W || y >= H) return;
  Obj O; O.G.tris = tris; O.G.kind = gkind; O.G.tobj = tobj; O.G.nodes = nodes; O.G.kids = kids; O.G.n = ntri;
  Rng rng; rng.s = 1u;
  V3 ow, dw;
  ray(P, x, y, W, H, 0.5f, 0.5f, rng, &ow, &dw, false);
  float out = 1.f, dist = -1.f, t = 0.f;
  for (int g = 0; g < 64; ++g) {
    int tri;
    float th = objhit(P, O, ow, dw, t, &tri);
    if (th < 0.f) break;
    V3 w = ow + dw * th;
    if (!cut(P, w, aff(P + P_VOX_FROM_WORLD, w))) {
      float c[4];
      mul4(P + P_VP, w.x, w.y, w.z, 1.f, c);
      out = fminf(fmaxf((c[2] / c[3]) * 0.5f + 0.5f, 0.f), 1.f);
      dist = th;
      break;
    }
    t = th + P[P_OBJ_EPS];
  }
  depth[2 * (y * W + x)] = out;
  depth[2 * (y * W + x) + 1] = dist;
}
"""

SOURCE = (
    "#define TF_SIZE %d\n" % TF_SIZE
    + _DEFINES
    + r"""
// The denoiser's guides, summed as the samples are (aux: 2 float4 a pixel, albedo then normal; none when null).
#define ADD_AUX(aux, i, a_, n_) do { if (aux) { float4 u = aux[2 * (i)], v = aux[2 * (i) + 1]; \
    aux[2 * (i)] = make_float4(u.x + fminf((a_).x, 1.f), u.y + fminf((a_).y, 1.f), u.z + fminf((a_).z, 1.f), u.w); \
    aux[2 * (i) + 1] = make_float4(v.x + (n_).x, v.y + (n_).y, v.z + (n_).z, v.w); } } while (0)

typedef unsigned long long u64;
typedef unsigned int u32;

struct V3 { float x, y, z; };
__device__ __forceinline__ V3 v3(float x, float y, float z) { V3 r; r.x = x; r.y = y; r.z = z; return r; }
__device__ __forceinline__ V3 operator+(V3 a, V3 b) { return v3(a.x + b.x, a.y + b.y, a.z + b.z); }
__device__ __forceinline__ V3 operator-(V3 a, V3 b) { return v3(a.x - b.x, a.y - b.y, a.z - b.z); }
__device__ __forceinline__ V3 operator*(V3 a, float s) { return v3(a.x * s, a.y * s, a.z * s); }
__device__ __forceinline__ V3 operator*(V3 a, V3 b) { return v3(a.x * b.x, a.y * b.y, a.z * b.z); }
__device__ __forceinline__ float dot3(V3 a, V3 b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
__device__ __forceinline__ V3 cross3(V3 a, V3 b) { return v3(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x); }
__device__ __forceinline__ float len3(V3 a) { return sqrtf(dot3(a, a)); }
__device__ __forceinline__ V3 norm3(V3 a) { float l = len3(a); return l > 0.f ? a * (1.f / l) : v3(0.f, 0.f, 1.f); }
__device__ __forceinline__ V3 pv(const float* P, int o) { return v3(P[o], P[o + 1], P[o + 2]); }

// PCG hash, and a per-thread stream of uniforms.
__device__ __forceinline__ u32 pcg(u32 v) {
  u32 state = v * 747796405u + 2891336453u;
  u32 word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}
struct Rng { u32 s; };
__device__ __forceinline__ float rnd(Rng& r) { r.s = pcg(r.s); return (r.s >> 8) * (1.0f / 16777216.0f); }

// Homogeneous transform of (x, y, z, w) by a column-major 4x4.
__device__ __forceinline__ void mul4(const float* M, float x, float y, float z, float w, float* o) {
  for (int i = 0; i < 4; ++i) o[i] = M[i] * x + M[4 + i] * y + M[8 + i] * z + M[12 + i] * w;
}
// 3x4 row-major affine of a point / of a direction.
__device__ __forceinline__ V3 aff(const float* A, V3 p) {
  return v3(A[0] * p.x + A[1] * p.y + A[2] * p.z + A[3], A[4] * p.x + A[5] * p.y + A[6] * p.z + A[7],
            A[8] * p.x + A[9] * p.y + A[10] * p.z + A[11]);
}
__device__ __forceinline__ V3 lin(const float* A, V3 d) {
  return v3(A[0] * d.x + A[1] * d.y + A[2] * d.z, A[4] * d.x + A[5] * d.y + A[6] * d.z, A[8] * d.x + A[9] * d.y + A[10] * d.z);
}
__device__ __forceinline__ V3 lin3(const float* A, V3 d) {  // 3x3 row-major
  return v3(A[0] * d.x + A[1] * d.y + A[2] * d.z, A[3] * d.x + A[4] * d.y + A[5] * d.z, A[6] * d.x + A[7] * d.y + A[8] * d.z);
}

#ifdef STREAMED
// Where a path's footprint (the width a sample stands for) comes from: f0 at o, growing by `spread` a unit of distance
// from o; k >= 0: the level the tracking chose (kernels.STREAM_SOURCE), else found from the footprint.
// missed: a sample of the path wanted a page not on the GPU (it read a coarser level), so its pixel is done again
// (renderer.still) once the page is there.
// ck, cpg, ce: the last page streamat looked up (its level, its index among the level's pages) and what its table
// held: the next samples in the same page (most of them: a page is 16 voxels a side) skip the two table reads.
struct Foot { V3 o; float f0, spread, u, hold; int k, kmin, kc, missed; int ck, ce; long long cpg; };
#endif

struct Scene {
  const float* P;
  cudaTextureObject_t vol;   // texture values 0..1, linear filtering, unnormalised coordinates
  const float* tf;           // TF_SIZE x (r, g, b, a), then TF_SIZE x (specular, roughness)
  const float* maj;          // majorant per brick (extinction per display unit)
  const unsigned short* lab; // label volume (x fastest), or null
  const float* lut;          // NLUT x (r, g, b, opacity scale)
  const float* lutflags;     // NLUT x (keep-when-cut)
  cudaTextureObject_t env;   // light map (latitude-longitude, rgba float), when P[P_ENVMAP] > 0
  cudaTextureObject_t det;   // the detail: a finer level's region (as vol), when P[P_DETAIL] > 0
  const float* dmaj;         // the detail's majorant per brick
  Geo G;                     // surfaces drawn with the volume (tubes, spheres, meshes; G.n 0: none), in physical space
  const float* gcol;         // each surface object's colour
#ifdef STREAMED
  // Streamed volumes (streaming.pages.PagePool): the finer levels as pages, beside the coarse level (vol).
  cudaTextureObject_t atlas; // the pages' bricks (18^3: a page of 16^3 and a voxel around it), values 0..1 as vol's
  const int* stop;           // all levels' top tables: a cell's sub-table, or -1
  const int* ssub;           // sub-tables: a page's slot, -1 not on the GPU, -2 known empty
  const int* stoff;          // per level: where its top table starts
  const int* stdims;         // per level: top cells along x, y, z
  const float* cmaj;         // per slot: its 4^3 cells' majorants (extinction per display unit)
  const float* slv;          // per level: SLV floats (STREAM_SOURCE)
  u64* sreq;                 // pages asked for: a hash table of STREAM_WANTED names (see request), 0 where there is none
  const float* smaj;         // per coarse brick: the larger of its own majorant and its pages'
  unsigned char* smiss;      // per pixel: 1 when its samples missed a page
  Foot* foot;
#endif
};


__device__ __forceinline__ float texval(const Scene& S, V3 v) {
  // v: voxel index coordinates (centre of voxel i at i); texture centres are at i + 0.5.
  return tex3D<float>(S.vol, v.x + 0.5f, v.y + 0.5f, v.z + 0.5f);
}

// The surface's specular (k 0) or roughness (k 1) at texture value t.
__device__ __forceinline__ float tfmat(const Scene& S, float t, int k) {
  float f = fminf(fmaxf(t, 0.f), 1.f) * (TF_SIZE - 1);
  int i = min((int)f, TF_SIZE - 2);
  float w = f - i;
  const float* m = S.tf + 4 * TF_SIZE + 2 * i + k;
  return m[0] + w * (m[2] - m[0]);
}

// The edge colour at texture value t (presets.edge_table, after the colours and the material table).
__device__ __forceinline__ V3 tfedge(const Scene& S, float t) {
  float f = fminf(fmaxf(t, 0.f), 1.f) * (TF_SIZE - 1);
  int i = min((int)f, TF_SIZE - 2);
  float w = f - i;
  const float* a = S.tf + 6 * TF_SIZE + 4 * i;
  return v3(a[0] + w * (a[4] - a[0]), a[1] + w * (a[5] - a[1]), a[2] + w * (a[6] - a[2]));
}

// Whether world point w is in the detail (one voxel in from its faces, where interpolation reads
// only its own voxels); q: its voxel coordinates there.
__device__ __forceinline__ bool indetail(const float* P, V3 w, V3* q) {
  if (P[P_DETAIL] <= 0.f) return false;
  V3 v = aff(P + P_DETAIL_FROM_WORLD, w);
  if (v.x < 0.5f || v.y < 0.5f || v.z < 0.5f || v.x > P[P_DETAIL_DIMS] - 1.5f || v.y > P[P_DETAIL_DIMS + 1] - 1.5f ||
      v.z > P[P_DETAIL_DIMS + 2] - 1.5f)
    return false;
  *q = v;
  return true;
}
__device__ __forceinline__ float detval(const Scene& S, V3 q) { return tex3D<float>(S.det, q.x + 0.5f, q.y + 0.5f, q.z + 0.5f); }
@@STREAM_SAMPLE@@
// The texture value at p: in the detail's voxel coordinates when det, else the coarse level's.
__device__ __forceinline__ float tv(const Scene& S, bool det, V3 p) { return det ? DETVAL(S, p) : texval(S, p); }

__device__ __forceinline__ float4 tflookup(const Scene& S, float t) {
  float f = fminf(fmaxf(t, 0.f), 1.f) * (TF_SIZE - 1);
  int i = min((int)f, TF_SIZE - 2);
  float w = f - i;
  const float* a = S.tf + 4 * i;
  return make_float4(a[0] + w * (a[4] - a[0]), a[1] + w * (a[5] - a[1]), a[2] + w * (a[6] - a[2]), a[3] + w * (a[7] - a[3]));
}

__device__ __forceinline__ bool cut(const float* P, V3 w, V3 v) {
  if (v.x < P[P_CROP_LO] || v.y < P[P_CROP_LO + 1] || v.z < P[P_CROP_LO + 2]) return true;
  if (v.x > P[P_CROP_HI] || v.y > P[P_CROP_HI + 1] || v.z > P[P_CROP_HI + 2]) return true;
  // Crops: a point is kept inside any crop that keeps (when there is one) and in none that cuts out.
  int nb = (int)P[P_NBOX];
  bool keeping = false, kept = false;
  for (int i = 0; i < nb; ++i) {
    const float* b = P + P_BOXES + 7 * i;
    bool in = v.x >= b[0] && v.y >= b[1] && v.z >= b[2] && v.x <= b[3] && v.y <= b[4] && v.z <= b[5];
    if (b[6] > 0.f) {
      keeping = true;
      kept = kept || in;
    } else if (in) {
      return true;
    }
  }
  if (keeping && !kept) return true;
  int n = (int)P[P_NCLIP];
  for (int i = 0; i < n; ++i) {
    const float* c = P + P_CLIPS + 4 * i;
    if (c[0] * w.x + c[1] * w.y + c[2] * w.z + c[3] < 0.f) return true;
  }
  return false;
}

// The medium at world point w (voxel point v): extinction, and colour in rgb.
__device__ __forceinline__ float medium(const Scene& S, V3 w, V3 v, V3* rgb) {
  const float* P = S.P;
  V3 q;
#ifdef STREAMED
  bool sempty = false;  // a page known empty: no medium
  float t = P[P_STREAM] > 0.f ? streamat(S, footlevel(S, w), w, v, &sempty) : (indetail(P, w, &q) ? detval(S, q) : texval(S, v));
#else
  float t = indetail(P, w, &q) ? detval(S, q) : texval(S, v);
#endif
  float4 c = tflookup(S, t);
  float sigma = P[P_DENSITY] * c.w;
#ifdef STREAMED
  if (sempty) sigma = 0.f;
#endif
  V3 col = v3(c.x, c.y, c.z);
  bool keep = false;
  if (P[P_HAS_LABELS] > 0.f) {
    V3 lv = aff(P + P_LABEL_FROM_WORLD, w);
    int ix = __float2int_rn(lv.x), iy = __float2int_rn(lv.y), iz = __float2int_rn(lv.z);
    int lx = (int)P[P_LDIMS], ly = (int)P[P_LDIMS + 1], lz = (int)P[P_LDIMS + 2];
    if (ix >= 0 && iy >= 0 && iz >= 0 && ix < lx && iy < ly && iz < lz) {
      int lab = S.lab[((u64)iz * ly + iy) * lx + ix];
      int nl = (int)P[P_NLUT];
      if (lab < nl && S.lut[4 * lab] >= 0.f) {  // a negative red: the label leaves the medium as it is
        const float* L = S.lut + 4 * lab;
        sigma *= L[3];
        keep = S.lutflags[lab] > 0.f;
      }
      if (rgb) {
        // The colour from the 8 nearest label voxels, weighted trilinearly, so coarse labels do not show their voxels.
        float fx = floorf(lv.x), fy = floorf(lv.y), fz = floorf(lv.z);
        float wx = lv.x - fx, wy = lv.y - fy, wz = lv.z - fz;
        V3 acc = v3(0.f, 0.f, 0.f);
        float wsum = 0.f;
        for (int k = 0; k < 8; ++k) {
          int jx = (int)fx + (k & 1), jy = (int)fy + ((k >> 1) & 1), jz = (int)fz + ((k >> 2) & 1);
          if (jx < 0 || jy < 0 || jz < 0 || jx >= lx || jy >= ly || jz >= lz) continue;
          int l2 = S.lab[((u64)jz * ly + jy) * lx + jx];
          float w = ((k & 1) ? wx : 1.f - wx) * (((k >> 1) & 1) ? wy : 1.f - wy) * (((k >> 2) & 1) ? wz : 1.f - wz);
          V3 c2 = col;
          if (l2 < nl && S.lut[4 * l2] >= 0.f) c2 = v3(S.lut[4 * l2], S.lut[4 * l2 + 1], S.lut[4 * l2 + 2]);
          acc = acc + c2 * w;
          wsum += w;
        }
        if (wsum > 0.f) {
          float m = P[P_LABEL_MIX];
          col = col * (1.f - m) + acc * (m / wsum);
        }
      }
    }
  }
  if (!keep && cut(P, w, v)) sigma = 0.f;
  if (rgb) *rgb = col;
  return sigma;
}

// The nearest surface drawn with the volume along the ray from t (world), not cut away: its distance and
// primitive, or -1.
__device__ float surfacehit(const Scene& S, V3 ow, V3 dw, float t, int* tri) {
  const float* P = S.P;
  if (S.G.n <= 0) return -1.f;
  V3 o = aff(P + P_OBJ_PHYS_FROM_WORLD, ow), d = lin(P + P_OBJ_PHYS_FROM_WORLD, dw);
  for (int g = 0; g < 16; ++g) {
    float th = geohit(S.G, o, d, t, 1e30f, tri);
    if (th < 0.f) return -1.f;
    V3 w = ow + dw * th;
    if (P[P_OBJ_UNCUT] > 0.f || !cut(P, w, aff(P + P_VOX_FROM_WORLD, w))) return th;
    t = th + P[P_OBJ_EPS];
  }
  return -1.f;
}

// The ray's interval inside the volume's box [-0.5, n - 0.5] (voxel coordinates), as world distances.
__device__ __forceinline__ bool boxhit(const float* P, V3 ov, V3 dv, float* t0, float* t1) {
  float lo = 0.f, hi = 1e30f;
  float o[3] = {ov.x, ov.y, ov.z}, d[3] = {dv.x, dv.y, dv.z};
  for (int a = 0; a < 3; ++a) {
    float bmin = fmaxf(-0.5f, P[P_CROP_LO + a] - 0.5f), bmax = fminf(P[P_DIMS + a] - 0.5f, P[P_CROP_HI + a] + 0.5f);
    if (fabsf(d[a]) < 1e-12f) {
      if (o[a] < bmin || o[a] > bmax) return false;
      continue;
    }
    float inv = 1.f / d[a];
    float ta = (bmin - o[a]) * inv, tb = (bmax - o[a]) * inv;
    if (ta > tb) { float s = ta; ta = tb; tb = s; }
    lo = fmaxf(lo, ta);
    hi = fminf(hi, tb);
  }
  *t0 = lo; *t1 = hi;
  return hi > lo;
}

// A ray's progress through the medium, across the grids it is tracked through.
struct Track { float T, tau, target; };

// Walks one majorant grid (maj, g*: the coarse level's or the detail's) along the ray (world origin ow,
// unit direction dw; that grid's voxel origin ov, direction dv; the coarse level's voxel origin gov,
// direction gdv, for cuts) from t0 to t1.  mode 0: delta tracking, returns the collision distance or -1
// when the segment ends.  mode 1: ratio tracking, the transmittance in tr (0: opaque, stop).
__device__ float trackgrid(const Scene& S, const float* maj, int gx, int gy, int gz, V3 ow, V3 dw, V3 ov, V3 dv,
                           V3 gov, V3 gdv, float t0, float t1, Rng& rng, int mode, Track& tr) {
  const float* P = S.P;
  float B = P[P_BRICK];
  float& T = tr.T;
  float& tau = tr.tau;
  float target = tr.target;
  float t = t0;
  // Fast tracking (frames while the camera moves): through a brick whose majorant is more than a
  // little optical depth per voxel, step a voxel at a time (jittered), summing optical depth, and
  // collide where it passes a depth drawn once for the ray; transmittance as exp(-depth).
  bool fast = P[P_FAST] > 0.f;
  float hw = 1.f / fmaxf(len3(dv), 1e-6f);  // world length of one voxel along the ray
  // Brick coordinates of the start (bricks start at voxel -0.5).
  V3 p = ov + dv * (t + 1e-4f);
  int c[3] = {(int)floorf((p.x + 0.5f) / B), (int)floorf((p.y + 0.5f) / B), (int)floorf((p.z + 0.5f) / B)};
  int g[3] = {gx, gy, gz};
  float d[3] = {dv.x, dv.y, dv.z}, o[3] = {ov.x, ov.y, ov.z};
  int step[3];
  float tnext[3], tdelta[3];
  for (int a = 0; a < 3; ++a) {
    c[a] = max(0, min(g[a] - 1, c[a]));
    if (d[a] > 0.f) { step[a] = 1; tnext[a] = ((c[a] + 1) * B - 0.5f - o[a]) / d[a]; tdelta[a] = B / d[a]; }
    else if (d[a] < 0.f) { step[a] = -1; tnext[a] = (c[a] * B - 0.5f - o[a]) / d[a]; tdelta[a] = -B / d[a]; }
    else { step[a] = 0; tnext[a] = 1e30f; tdelta[a] = 1e30f; }
  }
  for (int guard = 0; guard < 4096 && t < t1; ++guard) {
    int ax = (tnext[0] < tnext[1]) ? ((tnext[0] < tnext[2]) ? 0 : 2) : ((tnext[1] < tnext[2]) ? 1 : 2);
    float tend = fminf(tnext[ax], t1);
    float mj = maj[((u64)c[2] * gy + c[1]) * gx + c[0]];
    if (mj > 0.f && fast && mj * hw > 0.25f) {
      // Steps of P_FAST voxels (the first a random part of one), optical depth by the trapezoid
      // rule; where it passes the target, the collision is found by bisection (4 more samples),
      // since at high densities a surface is far sharper than a step. Images come out a little
      // darker than exact tracking's: about 2-3% at 20 optical depths a voxel, 7% at 40.
      float h = hw * P[P_FAST];
      float ta = t, sa = medium(S, ow + dw * t, gov + gdv * t, 0);
      float tb = fminf(t + h * fmaxf(rnd(rng), 0.05f), tend);
      while (ta < tend) {
        float sb = medium(S, ow + dw * tb, gov + gdv * tb, 0);
        float dtau = 0.5f * (sa + sb) * (tb - ta);
        if (mode == 0 && tau + dtau >= target) {
          float a0 = ta, b0 = tb, s0 = sa, s1 = sb, ta0 = tau;
          for (int it = 0; it < 4; ++it) {
            float m = 0.5f * (a0 + b0);
            float sm = medium(S, ow + dw * m, gov + gdv * m, 0);
            float tm = ta0 + 0.5f * (s0 + sm) * (m - a0);
            if (tm >= target) { b0 = m; s1 = sm; } else { a0 = m; s0 = sm; ta0 = tm; }
          }
          float sm = fmaxf(0.5f * (s0 + s1), 1e-12f);
          return fminf(b0, a0 + (target - ta0) / sm);
        }
        tau += dtau;
        if (mode == 1 && tau > 4.6f) { T = 0.f; return -1.f; }  // transmittance under 1%
        ta = tb; sa = sb;
        tb = fminf(tb + h, tend);
        if (tb <= ta) break;
      }
    } else if (mj > 0.f) {
      for (int k = 0; k < 1024; ++k) {
        t -= logf(1.f - rnd(rng)) / mj;
        if (t >= tend) break;
        V3 w = ow + dw * t, v = gov + gdv * t;
        float s = medium(S, w, v, 0);
        if (mode == 0) {
          if (rnd(rng) * mj < s) return t;
        } else {
          T *= fmaxf(0.f, 1.f - s / mj);
          if (T < 0.05f) {  // Russian roulette on low transmittance
            if (rnd(rng) < 0.5f) { T = 0.f; return -1.f; }
            T *= 2.f;
          }
        }
      }
    }
    t = tend;
    if (t >= t1) break;
    c[ax] += step[ax];
    if (c[ax] < 0 || c[ax] >= g[ax]) break;
    tnext[ax] += tdelta[ax];
  }
  return -1.f;
}

// Tracks the ray (world origin ow, unit direction dw; coarse voxel origin ov, direction dv) from t0 to t1:
// through the detail's grid where it is in the detail, through the coarse level's elsewhere (so light
// scattered or shadowed outside the region in view still meets the rest of the volume).  mode 0: delta
// tracking, returns the collision distance or -1 when the ray leaves.  mode 1: ratio tracking, returns
// the transmittance.
// Narrows [t0, t1] to the part of the ray the cuts keep (the planes' kept half-spaces meet in one
// convex region, so one interval); false when none is kept.  Not when labels may be kept through a
// cut (they are found by sampling).
__device__ __forceinline__ bool cutinterval(const float* P, V3 ow, V3 dw, float* t0, float* t1) {
  if (P[P_HAS_LABELS] > 0.f) return true;
  int n = (int)P[P_NCLIP];
  for (int i = 0; i < n; ++i) {
    const float* c = P + P_CLIPS + 4 * i;
    float nd = c[0] * dw.x + c[1] * dw.y + c[2] * dw.z, n0 = c[0] * ow.x + c[1] * ow.y + c[2] * ow.z + c[3];
    if (fabsf(nd) < 1e-12f) {
      if (n0 < 0.f) return false;
    } else if (nd > 0.f) {
      *t0 = fmaxf(*t0, -n0 / nd);
    } else {
      *t1 = fminf(*t1, -n0 / nd);
    }
  }
  return *t1 > *t0;
}

@@STREAM_TRACK@@
__device__ float track(const Scene& S, V3 ow, V3 dw, V3 ov, V3 dv, float t0, float t1, Rng& rng, int mode) {
  const float* P = S.P;
  // What a cut takes away is empty: skip it, rather than step through its bricks' majorants.
  if (!cutinterval(P, ow, dw, &t0, &t1)) return mode == 0 ? -1.f : 1.f;
  Track tr;
  tr.T = 1.f;
  tr.tau = 0.f;
  tr.target = -logf(1.f - rnd(rng));
#ifdef STREAMED
  if (P[P_STREAM] > 0.f) {
    float r = trackstream(S, ow, dw, ov, dv, t0, t1, rng, mode, tr);
    return mode == 0 ? r : tr.T;
  }
#endif
  int gx = (int)P[P_MGRID], gy = (int)P[P_MGRID + 1], gz = (int)P[P_MGRID + 2];
  // The ray's interval in the detail (its box one voxel in from the faces, as indetail).
  float da = 1e30f, db = -1e30f;
  V3 ovd = ov, dvd = dv;
  if (P[P_DETAIL] > 0.f) {
    ovd = aff(P + P_DETAIL_FROM_WORLD, ow);
    dvd = lin(P + P_DETAIL_FROM_WORLD, dw);
    float lo = -1e30f, hi = 1e30f;
    float o[3] = {ovd.x, ovd.y, ovd.z}, d[3] = {dvd.x, dvd.y, dvd.z};
    for (int a = 0; a < 3; ++a) {
      float bmin = 0.5f, bmax = P[P_DETAIL_DIMS + a] - 1.5f;
      if (fabsf(d[a]) < 1e-12f) {
        if (o[a] < bmin || o[a] > bmax) { lo = 1e30f; hi = -1e30f; }
        continue;
      }
      float inv = 1.f / d[a];
      float ta = (bmin - o[a]) * inv, tb = (bmax - o[a]) * inv;
      if (ta > tb) { float x = ta; ta = tb; tb = x; }
      lo = fmaxf(lo, ta);
      hi = fminf(hi, tb);
    }
    da = fmaxf(lo, t0);
    db = fminf(hi, t1);
  }
  float r;
  if (db > da) {
    if (da > t0) {
      r = trackgrid(S, S.maj, gx, gy, gz, ow, dw, ov, dv, ov, dv, t0, da, rng, mode, tr);
      if (mode == 0 && r >= 0.f) return r;
      if (mode == 1 && tr.T <= 0.f) return 0.f;
    }
    int hx = (int)P[P_DETAIL_MGRID], hy = (int)P[P_DETAIL_MGRID + 1], hz = (int)P[P_DETAIL_MGRID + 2];
    r = trackgrid(S, S.dmaj, hx, hy, hz, ow, dw, ovd, dvd, ov, dv, da, db, rng, mode, tr);
    if (mode == 0 && r >= 0.f) return r;
    if (mode == 1 && tr.T <= 0.f) return 0.f;
    if (t1 > db) {
      r = trackgrid(S, S.maj, gx, gy, gz, ow, dw, ov, dv, ov, dv, db, t1, rng, mode, tr);
      if (mode == 0 && r >= 0.f) return r;
    }
  } else {
    r = trackgrid(S, S.maj, gx, gy, gz, ow, dw, ov, dv, ov, dv, t0, t1, rng, mode, tr);
    if (mode == 0 && r >= 0.f) return r;
  }
  return mode == 0 ? -1.f : tr.T * expf(-tr.tau);
}

__device__ __forceinline__ V3 envlight(const Scene& S, V3 d) {
  const float* P = S.P;
  if (P[P_ENVMAP] > 0.f) {
    float x = dot3(d, pv(P, P_ENV_RIGHT)), y = dot3(d, pv(P, P_ENV_UP)), z = dot3(d, pv(P, P_ENV_BACK));
    float phi = atan2f(x, -z) + P[P_ENV_ROT];
    float th = acosf(fminf(fmaxf(y, -1.f), 1.f));
    float4 c = tex2D<float4>(S.env, phi * 0.15915494f + 0.5f, th * 0.31830989f);
    return v3(c.x, c.y, c.z) * P[P_ENV_SCALE];
  }
  float u = dot3(d, pv(P, P_ENV_UP));
  V3 top = pv(P, P_ENV_TOP), hor = pv(P, P_ENV_HORIZON), bot = pv(P, P_ENV_BOTTOM);
  V3 c = u > 0.f ? hor * (1.f - u) + top * u : hor * (1.f + u) + bot * (-u);
  return c * P[P_ENV_SCALE];
}

__device__ __forceinline__ void basis(V3 n, V3* t, V3* b) {
  V3 a = fabsf(n.x) > 0.9f ? v3(0.f, 1.f, 0.f) : v3(1.f, 0.f, 0.f);
  *t = norm3(cross3(a, n));
  *b = cross3(n, *t);
}

__device__ __forceinline__ V3 cosdir(V3 n, Rng& r) {
  float u1 = rnd(r), u2 = rnd(r);
  float rr = sqrtf(u1), ph = 6.2831853f * u2;
  V3 t, b; basis(n, &t, &b);
  return norm3(t * (rr * cosf(ph)) + b * (rr * sinf(ph)) + n * sqrtf(fmaxf(0.f, 1.f - u1)));
}

__device__ __forceinline__ float hg(float c, float g) {
  float d = 1.f + g * g - 2.f * g * c;
  return (1.f - g * g) / (12.566371f * d * sqrtf(d));
}

// Samples a Henyey-Greenstein direction around w (the direction the light travels on).
__device__ __forceinline__ V3 hgdir(V3 w, float g, Rng& r) {
  float u1 = rnd(r), u2 = rnd(r);
  float c;
  if (fabsf(g) < 1e-3f) c = 1.f - 2.f * u1;
  else { float s = (1.f - g * g) / (1.f - g + 2.f * g * u1); c = (1.f + g * g - s * s) / (2.f * g); }
  float sn = sqrtf(fmaxf(0.f, 1.f - c * c)), ph = 6.2831853f * u2;
  V3 t, b; basis(w, &t, &b);
  return norm3(t * (sn * cosf(ph)) + b * (sn * sinf(ph)) + w * c);
}

__device__ __forceinline__ float phong_exp(float rough) { return fmaxf(1.f, 2.f / fmaxf(rough * rough, 1e-4f) - 2.f); }

// Diffuse + normalised Blinn-Phong, times cos(theta_l).
__device__ __forceinline__ V3 brdf_cos(V3 n, V3 wo, V3 wl, V3 albedo, float spec, float rough) {
  float cl = dot3(n, wl);
  if (cl <= 0.f) return v3(0.f, 0.f, 0.f);
  V3 h = norm3(wo + wl);
  float e = phong_exp(rough);
  float s = spec * (e + 8.f) / 25.132741f * powf(fmaxf(dot3(n, h), 0.f), e);
  return (albedo * ((1.f - spec) * 0.31830989f) + v3(s, s, s)) * cl;
}

__device__ __forceinline__ void ray(const float* P, int x, int y, int W, int H, float jx, float jy, Rng& rng, V3* o, V3* d, bool lens) {
  float nx = ((x + jx) / W) * 2.f - 1.f, ny = 1.f - ((y + jy) / H) * 2.f;
  float a[4], b[4];
  mul4(P + P_INVVP, nx, ny, -1.f, 1.f, a);
  mul4(P + P_INVVP, nx, ny, 1.f, 1.f, b);
  V3 n = v3(a[0] / a[3], a[1] / a[3], a[2] / a[3]);
  V3 f = v3(b[0] / b[3], b[1] / b[3], b[2] / b[3]);
  V3 dir = norm3(f - n);
  if (lens && P[P_APERTURE] > 0.f) {
    // Thin lens: the camera's centre and the point in focus along this pixel's ray.
    float e[4];
    mul4(P + P_INVVP, 0.f, 0.f, 1.f, 0.f, e);
    V3 eye = fabsf(e[3]) > 1e-12f ? v3(e[0] / e[3], e[1] / e[3], e[2] / e[3]) : n;
    float c[4];
    mul4(P + P_INVVP, 0.f, 0.f, 1.f, 1.f, c);
    V3 fwd = norm3(v3(c[0] / c[3], c[1] / c[3], c[2] / c[3]) - eye);
    float cosd = fmaxf(dot3(dir, fwd), 1e-3f);
    V3 focus = eye + dir * (P[P_FOCUS] / cosd);
    V3 t, bb; basis(fwd, &t, &bb);
    float r = P[P_APERTURE] * sqrtf(rnd(rng)), ph = 6.2831853f * rnd(rng);
    V3 lens = eye + t * (r * cosf(ph)) + bb * (r * sinf(ph));
    n = lens;
    dir = norm3(focus - lens);
  }
  *o = n; *d = dir;
}

extern "C" __global__ void trace(const float* P, cudaTextureObject_t vol, const float* tf, const float* maj,
                                 const unsigned short* lab, const float* lut, const float* lutflags, cudaTextureObject_t env,
                                 cudaTextureObject_t det, const float* dmaj, const float* gtris, const int* gkind,
                                 const int* gtobj, const float* gnodes, const int* gkids, int gn, const float* gcol,
                                 const unsigned char* ghide STREAM_ARGS, float4* accum, float4* aux, int W, int H, const volatile int* cut, int pass) {
  // A pass is cut short (a new view came) when the host writes its number to `cut` (host memory the GPU
  // reads): blocks that have not started then return at once. Read once a block, not once a thread.
  __shared__ int stop;
  if (threadIdx.x == 0 && threadIdx.y == 0) stop = *cut >= pass;
  __syncthreads();
  if (stop) return;
  // A tile (P_RECT): the grid covers it and starts at its corner; a pixel's ray and random numbers are the frame's.
  // P_SUBSAMPLE: every s-th pixel (the find's early rounds), the grid covering those only.
  int x = blockIdx.x * blockDim.x + threadIdx.x, y = blockIdx.y * blockDim.y + threadIdx.y;
#ifdef STREAMED
  // P_REDO: the pixels to be done again (P_REDO of them, listed in sredo; the grid one-dimensional over the list).
  if (P[P_REDO] > 0.f) {
    int id = blockIdx.x * (blockDim.x * blockDim.y) + threadIdx.y * blockDim.x + threadIdx.x;
    if (id >= (int)P[P_REDO]) return;
    int pix = sredo[id];
    x = pix % W; y = pix / W;
    goto pixel;
  }
#endif
  {
  int ss = (int)P[P_SUBSAMPLE];
  if (ss > 1) { x = x * ss + (int)P[P_SUBSAMPLE + 1]; y = y * ss + (int)P[P_SUBSAMPLE + 2]; }
  x += (int)P[P_RECT];
  y += (int)P[P_RECT + 1];
  if (P[P_RECT + 2] > 0.f && (x >= (int)P[P_RECT + 2] || y >= (int)P[P_RECT + 3])) return;
  if (x >= W || y >= H) return;
  }
#ifdef STREAMED
pixel:
#endif
  Scene S; S.P = P; S.vol = vol; S.tf = tf; S.maj = maj; S.lab = lab; S.lut = lut; S.lutflags = lutflags; S.env = env;
  S.det = det; S.dmaj = dmaj;
  S.G.tris = gtris; S.G.kind = gkind; S.G.tobj = gtobj; S.G.nodes = gnodes; S.G.kids = gkids; S.G.n = gn; S.G.hide = ghide; S.gcol = gcol;
  STREAM_INIT(S);
  Rng rng; rng.s = pcg((u32)(y * W + x) ^ pcg((u32)P[P_FRAME] * 9781u + 1u));
  V3 ow, dw;
  ray(P, x, y, W, H, rnd(rng), rnd(rng), rng, &ow, &dw, true);
  FOOT_CAMERA(S, ow);
  const float* A = P + P_VOX_FROM_WORLD;
  V3 L = v3(0.f, 0.f, 0.f), thr = v3(1.f, 1.f, 1.f);
  float alpha = 0.f;
  V3 auxa = v3(0.f, 0.f, 0.f), auxn = v3(0.f, 0.f, 0.f);  // the denoiser's guides: albedo and normal where the ray first scatters
  int maxb = (int)P[P_MAX_BOUNCES];
  V3 ldir = pv(P, P_LIGHT_DIR), lrgb = pv(P, P_LIGHT_RGB);
  for (int bounce = 0; bounce <= maxb; ++bounce) {
    V3 ov = aff(A, ow), dv = lin(A, dw);
    float t0, t1, tc = -1.f;
    // The nearest surface drawn with the volume: the volume is tracked up to it.
    int stri = -1;
    float ts = surfacehit(S, ow, dw, 0.f, &stri);
    if (boxhit(P, ov, dv, &t0, &t1)) tc = track(S, ow, dw, ov, dv, t0, ts > 0.f ? fminf(t1, ts) : t1, rng, 0);
    if (tc < 0.f && ts > 0.f) {
      // The surface: diffuse in its object's colour, a little gloss; it blocks the light behind it.
      if (bounce == 0) alpha = 1.f;
      float fpc = FOOTPRINT(S, ts);
      FOOT_HIT(S, ow + dw * ts, true);
      V3 w = ow + dw * ts, wo = dw * -1.f;
      V3 np = geonormal(S.G, stri, aff(P + P_OBJ_PHYS_FROM_WORLD, w));
      const float* B = P + P_OBJ_PHYS_FROM_WORLD;
      V3 nw = norm3(v3(B[0] * np.x + B[4] * np.y + B[8] * np.z, B[1] * np.x + B[5] * np.y + B[9] * np.z, B[2] * np.x + B[6] * np.y + B[10] * np.z));
      if (dot3(nw, wo) < 0.f) nw = nw * -1.f;
      int ob = S.G.tobj[stri];
      V3 albedo = v3(S.gcol[3 * ob], S.gcol[3 * ob + 1], S.gcol[3 * ob + 2]) * P[P_ALBEDO];
      if (bounce == 0) { auxa = albedo; auxn = nw; }
      V3 sw = w + nw * P[P_OBJ_EPS];
      if (dot3(nw, ldir) > 0.f) {
        FOOT_SHADOW(S, sw, fpc);
        int sb;
        float Tl = surfacehit(S, sw, ldir, 0.f, &sb) > 0.f ? 0.f : 1.f;
        V3 lvo = aff(A, sw), lvd = lin(A, ldir);
        float s0, s1;
        if (Tl > 0.f && boxhit(P, lvo, lvd, &s0, &s1)) Tl = track(S, sw, ldir, lvo, lvd, fmaxf(s0, 0.f), s1, rng, 1);
        if (Tl > 0.f) L = L + thr * brdf_cos(nw, wo, ldir, albedo, 0.08f, 0.45f) * lrgb * Tl;
      }
      thr = thr * albedo;
      dw = cosdir(nw, rng);
      ow = sw;
      FOOT_BOUNCE(S, sw, fpc);
      if (bounce >= 2) {
        float q = fminf(0.95f, fmaxf(thr.x, fmaxf(thr.y, thr.z)));
        if (rnd(rng) > q) break;
        thr = thr * (1.f / q);
      }
      continue;
    }
    if (tc < 0.f) {
      if (bounce == 0) {
        L = pv(P, P_BG) * P[P_BG + 3];
        alpha = P[P_BG + 3];
        auxa = L;
      } else {
        L = L + thr * envlight(S, dw);
      }
      break;
    }
    if (bounce == 0) alpha = 1.f;
    float fpc = FOOTPRINT(S, tc);
    V3 w = ow + dw * tc, v = ov + dv * tc;
    V3 col;
    medium(S, w, v, &col);
    V3 albedo = col * P[P_ALBEDO];
    // Gradient in voxel space (the detail's where the collision is in it), then in world space
    // (transpose of the linear part); its magnitude per coarse voxel, whichever it came from.
    V3 q;
    bool det = INDETAIL(S, w, &q);
    FOOT_HIT(S, w, false);
    V3 vg = det ? q : v;
    float h = 1.f;
    V3 gv = v3(tv(S, det, vg + v3(h, 0.f, 0.f)) - tv(S, det, vg - v3(h, 0.f, 0.f)),
               tv(S, det, vg + v3(0.f, h, 0.f)) - tv(S, det, vg - v3(0.f, h, 0.f)),
               tv(S, det, vg + v3(0.f, 0.f, h)) - tv(S, det, vg - v3(0.f, 0.f, h))) * 0.5f;
    float gm = len3(gv);
    float tm = tv(S, det, vg);  // the value the surface's gloss is read at
    if (P[P_INSET] > 0.f && gm > 1e-6f && P[P_HAS_LABELS] <= 0.f) {
      // The colour a little way along the gradient, on the more opaque side: the tissue beneath a surface. Only where
      // the collision lies in a surface's partial volume (under 0.3 of the opacity of the tissue beneath it), so a cut
      // through tissue keeps its own colours.
      // P_INSET voxels of the coarse (loaded) level, whichever level the sample reads (GSCALE: coarse voxels per voxel of
      // the detail or paged level), the distance presets are set with: a finer level's colours then match the coarse
      // level's instead of turning whiter where the level changes.
      V3 d = gv * (P[P_INSET] * (det ? GSCALE(S) : 1.f) / gm);
      float ta = tv(S, det, vg + d), tb = tv(S, det, vg - d);
      float4 ca = tflookup(S, ta), cb = tflookup(S, tb);
      if (tflookup(S, tm).w < 0.3f * fmaxf(ca.w, cb.w)) {
        bool a = ca.w >= cb.w;
        float4 c = a ? ca : cb;
        tm = a ? ta : tb;
        albedo = v3(c.x, c.y, c.z) * P[P_ALBEDO];
      }
    }
    if (P[P_EDGE_MIX] > 0.f && P[P_HAS_LABELS] <= 0.f) {
      // A strong boundary (an exterior, a vessel's wall) takes the edge colour at the value its colour is read at. The
      // gradient over a voxel of the coarse level, also in the detail, so a finer level's texture is not read as edges.
      float ge = gm;
      if (det) {
        float hs = GSCALE(S);
        ge = len3(v3(DETVAL(S, vg + v3(hs, 0.f, 0.f)) - DETVAL(S, vg - v3(hs, 0.f, 0.f)),
                     DETVAL(S, vg + v3(0.f, hs, 0.f)) - DETVAL(S, vg - v3(0.f, hs, 0.f)),
                     DETVAL(S, vg + v3(0.f, 0.f, hs)) - DETVAL(S, vg - v3(0.f, 0.f, hs)))) * 0.5f;
      }
      float e = P[P_EDGE_MIX] * (1.f - expf(-P[P_EDGE_SCALE] * ge));
      albedo = albedo + (tfedge(S, tm) * P[P_ALBEDO] - albedo) * e;
    }
    float psurf = P[P_SHADE_MIX] * (1.f - expf(-P[P_GRAD_SCALE] * gm * (det ? GSCALE(S) : 1.f)));
    V3 wo = dw * -1.f;
    if (bounce == 0) {
      // The guides: the colour, and the normal by how much the collision is on a surface (none in the medium).
      auxa = albedo;
      if (gm > 1e-6f) {
        V3 n = norm3(lin3(P + (det ? DETAIL_NORMAL : P_WORLD_NORMAL), gv)) * -1.f;
        if (dot3(n, wo) < 0.f) n = n * -1.f;
        auxn = n * (1.f - expf(-P[P_GRAD_SCALE] * gm * (det ? GSCALE(S) : 1.f)));
      }
    }
    V3 sw = w;
    // Key light: a shadow ray by ratio tracking.
    V3 lvo = aff(A, sw), lvd = lin(A, ldir);
    float s0, s1, Tl = 1.f;
    FOOT_SHADOW(S, sw, fpc);
    if (boxhit(P, lvo, lvd, &s0, &s1)) Tl = track(S, sw, ldir, lvo, lvd, fmaxf(s0, 0.f), s1, rng, 1);
    int sb;
    if (Tl > 0.f && surfacehit(S, sw, ldir, 0.f, &sb) > 0.f) Tl = 0.f;  // a surface shades it
    if (rnd(rng) < psurf) {
      V3 n = norm3(lin3(P + (det ? DETAIL_NORMAL : P_WORLD_NORMAL), gv)) * -1.f;  // pointing from high values to low
      if (dot3(n, wo) < 0.f) n = n * -1.f;
      float spec = tfmat(S, tm, 0), rough = tfmat(S, tm, 1);  // the tissue's gloss (the preset's, unless its stops say)
      if (Tl > 0.f) L = L + thr * brdf_cos(n, wo, ldir, albedo, spec, rough) * lrgb * Tl;
      V3 nd;
      if (rnd(rng) < spec) {
        V3 r = norm3(n * (2.f * dot3(n, wo)) - wo);
        float e = phong_exp(rough);
        float u1 = rnd(rng), u2 = rnd(rng);
        float ct = powf(u1, 1.f / (e + 1.f)), st = sqrtf(fmaxf(0.f, 1.f - ct * ct)), ph = 6.2831853f * u2;
        V3 t, b; basis(r, &t, &b);
        nd = norm3(t * (st * cosf(ph)) + b * (st * sinf(ph)) + r * ct);
        if (dot3(nd, n) <= 0.f) break;
      } else {
        nd = cosdir(n, rng);
        thr = thr * albedo;
      }
      dw = nd;
    } else {
      float g = P[P_PHASE_G];
      if (Tl > 0.f) L = L + thr * albedo * lrgb * (hg(dot3(dw, ldir), g) * Tl);
      thr = thr * albedo;
      dw = hgdir(dw, g, rng);
    }
    ow = sw;
    FOOT_BOUNCE(S, sw, fpc);
    if (bounce >= 2) {
      float q = fminf(0.95f, fmaxf(thr.x, fmaxf(thr.y, thr.z)));
      if (rnd(rng) > q) break;
      thr = thr * (1.f / q);
    }
  }
  int i = y * W + x;
  float4 a = accum[i];
  accum[i] = make_float4(a.x + L.x, a.y + L.y, a.z + L.z, a.w + alpha);
  ADD_AUX(aux, i, auxa, auxn);
#ifdef STREAMED
  if (foot_.missed) smiss[i] |= 1;
#endif
}

// Where each pixel's ray first becomes mostly opaque: GL depth (0..1) and the world distance, or 1 / -1.
extern "C" __global__ void firsthit(const float* P, cudaTextureObject_t vol, const float* tf, const float* maj,
                                    const unsigned short* lab, const float* lut, const float* lutflags, cudaTextureObject_t env,
                                    cudaTextureObject_t det, const float* dmaj, const float* gtris, const int* gkind,
                                    const int* gtobj, const float* gnodes, const int* gkids, int gn, const float* gcol,
                                    const unsigned char* ghide STREAM_ARGS, float* depth, int W, int H) {
  int x = blockIdx.x * blockDim.x + threadIdx.x, y = blockIdx.y * blockDim.y + threadIdx.y;
  if (x >= W || y >= H) return;
  Scene S; S.P = P; S.vol = vol; S.tf = tf; S.maj = maj; S.lab = lab; S.lut = lut; S.lutflags = lutflags;
  S.env = env; S.det = det; S.dmaj = dmaj;
  S.G.tris = gtris; S.G.kind = gkind; S.G.tobj = gtobj; S.G.nodes = gnodes; S.G.kids = gkids; S.G.n = gn; S.G.hide = ghide; S.gcol = gcol;
  STREAM_INIT(S);
  Rng rng; rng.s = 1u;
  V3 ow, dw;
  ray(P, x, y, W, H, 0.5f, 0.5f, rng, &ow, &dw, false);
  FOOT_CAMERA(S, ow);
  const float* A = P + P_VOX_FROM_WORLD;
  V3 ov = aff(A, ow), dv = lin(A, dw);
  float t0, t1;
  float out = 1.f, dist = -1.f;
  if (boxhit(P, ov, dv, &t0, &t1) && cutinterval(P, ow, dw, &t0, &t1)) {
    float vlen = len3(dv);
    float dt = P[P_STEP] / fmaxf(vlen, 1e-12f);
    float acc = 0.f;
    for (float t = t0; t < t1; t += dt) {
      V3 w = ow + dw * t, v = ov + dv * t;
      float s = medium(S, w, v, 0);
      acc = 1.f - (1.f - acc) * expf(-s * dt);
      if (acc >= P[P_OPAQUE_LIMIT]) {
        float c[4];
        const float* VP = P + P_VP;
        mul4(VP, w.x, w.y, w.z, 1.f, c);
        out = fminf(fmaxf((c[2] / c[3]) * 0.5f + 0.5f, 0.f), 1.f);
        dist = t;
        break;
      }
    }
  }
  // A surface nearer than the volume's first opaque point.
  int stri;
  float ts = surfacehit(S, ow, dw, 0.f, &stri);
  if (ts > 0.f && (dist < 0.f || ts < dist)) {
    V3 w = ow + dw * ts;
    float c[4];
    mul4(P + P_VP, w.x, w.y, w.z, 1.f, c);
    out = fminf(fmaxf((c[2] / c[3]) * 0.5f + 0.5f, 0.f), 1.f);
    dist = ts;
  }
  depth[2 * (y * W + x)] = out;
  depth[2 * (y * W + x) + 1] = dist;
}

// The majorant of each brick: density times the largest opacity the transfer function gives between the
// brick's least and greatest texture value (and 0 for bricks wholly outside the crop box).
extern "C" __global__ void majorant(const float* P, const float* tf, const float* bmin, const float* bmax, float* maj, int n) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= n) return;
  float lo = fminf(fmaxf(bmin[i], 0.f), 1.f), hi = fminf(fmaxf(bmax[i], 0.f), 1.f);
  int a = (int)floorf(lo * (TF_SIZE - 1)), b = min(TF_SIZE - 1, (int)ceilf(hi * (TF_SIZE - 1)));
  float m = 0.f;
  for (int k = a; k <= b; ++k) m = fmaxf(m, tf[4 * k + 3]);
  maj[i] = P[P_DENSITY] * m;
}

// One pass of an edge-avoiding a-trous wavelet filter (Dammertz et al. 2010) over the mean image: a 5 x 5
// B3-spline at a spacing of `step` pixels, weighted down across colour differences (compressed as c / (1 + c))
// and across differences in the distance to the first opaque point (depth[2 * i + 1], -1 where the ray met nothing).
extern "C" __global__ void atrous(const float4* in, float4* out, const float* depth, int W, int H, int step, float sigma_c, float sigma_d) {
  int x = blockIdx.x * blockDim.x + threadIdx.x, y = blockIdx.y * blockDim.y + threadIdx.y;
  if (x >= W || y >= H) return;
  const float h[5] = {1.f / 16.f, 1.f / 4.f, 3.f / 8.f, 1.f / 4.f, 1.f / 16.f};
  int i = y * W + x;
  float4 c = in[i];
  float dp = depth[2 * i + 1];
  float cx = c.x / (1.f + c.x), cy = c.y / (1.f + c.y), cz = c.z / (1.f + c.z);
  float4 acc = make_float4(0.f, 0.f, 0.f, 0.f);
  float wsum = 0.f;
  for (int dy = -2; dy <= 2; ++dy) {
    int yy = y + dy * step;
    if (yy < 0 || yy >= H) continue;
    for (int dx = -2; dx <= 2; ++dx) {
      int xx = x + dx * step;
      if (xx < 0 || xx >= W) continue;
      int j = yy * W + xx;
      float4 q = in[j];
      float dq = depth[2 * j + 1];
      if ((dp < 0.f) != (dq < 0.f)) continue;  // a silhouette: never mix the tissue with the background
      float ex = q.x / (1.f + q.x) - cx, ey = q.y / (1.f + q.y) - cy, ez = q.z / (1.f + q.z) - cz, ea = q.w - c.w;
      float wc = __expf(-(ex * ex + ey * ey + ez * ez + ea * ea) / (sigma_c * sigma_c));
      float wd = dp < 0.f ? 1.f : __expf(-fabsf(dp - dq) / (sigma_d * step + 1e-6f));
      float w = h[dx + 2] * h[dy + 2] * wc * wd;
      acc.x += q.x * w; acc.y += q.y * w; acc.z += q.z * w; acc.w += q.w * w;
      wsum += w;
    }
  }
  float k = wsum > 0.f ? 1.f / wsum : 0.f;
  out[i] = wsum > 0.f ? make_float4(acc.x * k, acc.y * k, acc.z * k, acc.w * k) : c;
}

__device__ __forceinline__ float aces(float v) {
  return fminf(fmaxf((v * (2.51f * v + 0.03f)) / (v * (2.43f * v + 0.59f) + 0.14f), 0.f), 1.f);
}
// Mean of the accumulation buffer, exposure, tone curve, sRGB, 8 bits. tone 0: the ACES fit (Narkowicz) on each channel,
// which carries bright saturated colours towards white (a lit red face reads pink). tone 1: the same curve on the
// brightest channel, the others scaled with it, so hue and saturation are kept; towards the top of the curve
// (mapped brightest channel 0.8 to 1) the result moves to the per-channel one, so very bright light still whitens.
// renderer.tone_curve is the same in numpy.
extern "C" __global__ void tonemap(const float4* accum, float inv_n, float exposure, unsigned char* rgba, int W, int H, int tone) {
  int x = blockIdx.x * blockDim.x + threadIdx.x, y = blockIdx.y * blockDim.y + threadIdx.y;
  if (x >= W || y >= H) return;
  float4 a = accum[y * W + x];
  float c[3] = {fmaxf(a.x * inv_n * exposure, 0.f), fmaxf(a.y * inv_n * exposure, 0.f), fmaxf(a.z * inv_n * exposure, 0.f)};
  float m = fmaxf(c[0], fmaxf(c[1], c[2]));
  float tm = aces(m), sc = m > 0.f ? tm / m : 0.f;
  float s = fminf(fmaxf((tm - 0.8f) / 0.2f, 0.f), 1.f);
  s = s * s * (3.f - 2.f * s);
  int o = 4 * (y * W + x);
  for (int k = 0; k < 3; ++k) {
    float v = aces(c[k]);
    if (tone == 1) v = c[k] * sc + (v - c[k] * sc) * s;
    v = fminf(fmaxf(v, 0.f), 1.f);
    v = v <= 0.0031308f ? 12.92f * v : 1.055f * powf(v, 1.f / 2.4f) - 0.055f;
    rgba[o + k] = (unsigned char)(v * 255.f + 0.5f);
  }
  rgba[o + 3] = (unsigned char)(fminf(fmaxf(a.w * inv_n, 0.f), 1.f) * 255.f + 0.5f);
}
"""
    + OBJECTS_SOURCE
)
# The geometry's device code before the scene, which holds the surfaces drawn with the volume.
SOURCE = SOURCE.replace("struct Scene {", GEOMETRY_SOURCE + "\nstruct Scene {", 1)


# Streamed volumes (plans/streamed-volumes.md, streaming/pages.py): the finer levels of the image held as pages of 16^3 in
# an atlas on the GPU, found through per-level page tables, beside the coarse level held whole (the volume's texture).
# Compiled only with STREAMED defined (STREAMED_SOURCE): the kernels without it are as they were.
#
# Which level a sample reads depends only on the view and where the sample is along its path, never on what is loaded:
# a path carries a footprint (the width one sample stands for), f0 where it starts, growing by `spread` a unit of
# distance; the level is the finest whose voxel is at least STREAM_RATIO of the footprint (detail.PIXEL_RATIO, as
# detail.plan chooses a level for a box), and the coarse level past the paged ones. A camera path starts at a pixel's
# width (STREAM_ANGLE times the distance from the eye, growing by the angle); a shadow ray at the footprint where it
# leaves, growing by STREAM_SPREAD; a scattered path STREAM_BOUNCE times wider (about two levels coarser).
# A sample whose page of that level is not on the GPU reads the nearest coarser level's page that is (or the coarse
# level), and the page is asked for (one bit a page, STREAM_SOURCE.request). A page known empty (its values all
# below where the transfer function's opacity starts) has no medium.
#
# Tracking is at two levels: the coarse bricks (BRICK coarse voxels), each with the larger of its own majorant and its
# pages' on the GPU (smaj: a brick with 0 is skipped); inside a brick with medium, the cells (4 voxels) of the level
# the path reads there, each with the majorant of the page cell a sample there reads (its level's, or the coarser one
# it falls back to: a finer level's cell lies inside one cell of every coarser level), or the coarse brick's.
STREAM_SAMPLE_SOURCE = r"""
#ifdef STREAMED
// Per level k: S.slv + SLV * k: [0..11] voxel from world (3x4 row-major), [12..23] world from voxel, [24] voxel size
// (world), [25] the coarse level's voxel over this one, [26..28] pages along x, y, z (0: no pages).
#define SLV 32
#define PG_NOT_LOADED -1
#define PG_EMPTY -2
#define PG_OUTSIDE -3

// Where along the path (distance from the footprint's start) level k stops being the one asked for: its voxel is
// under STREAM_RATIO x Foot.u of the footprint beyond it (u: drawn once a camera path, at its first tracking, from 1 to
// STREAM_BAND, and kept for its shadow rays and bounces; so over many paths the switch from one level to the next is
// spread over footprints STREAM_RATIO to STREAM_BAND x STREAM_RATIO of a voxel, and one path keeps to one threshold).
// A shadow ray or scattered path (Foot.hold > 0) also keeps level k until it is Foot.hold voxels of the next coarser
// level from its start: a coarser level's partial volume reaches further from a surface than the finer one's, so a
// ray from a surface that switched sooner started inside the coarser level's version of that surface and shadowed
// itself, by an amount that repeats with the coarser level's voxels (a regular pattern of stripes over surfaces).
__device__ __forceinline__ float levelend(const Scene& S, int k) {
  const Foot* F = S.foot;
  float r = S.P[P_STREAM_RATIO] * fmaxf(F->u, 1.f), vs = S.slv[SLV * k + 24];
  if (r <= 0.f) return 1e30f;
  float e = F->spread <= 0.f ? (r * F->f0 <= vs ? 1e30f : -1e30f) : (vs / r - F->f0) / F->spread;
  if (F->hold > 0.f) {
    float vn = k + 1 < (int)S.P[P_STREAM_NLEV] ? S.slv[SLV * (k + 1) + 24] : vs * S.slv[SLV * k + 25];
    e = fmaxf(e, F->hold * vn);
  }
  return e;
}

// The level asked for at distance t along the path: the finest (from STREAM_FINEST) whose voxel is at least STREAM_RATIO
// of the footprint there; STREAM_NLEV (the coarse level) past the paged ones.
__device__ __forceinline__ int levelat(const Scene& S, float t) {
  int c = (int)S.P[P_STREAM_NLEV];
  int k = max((int)S.P[P_STREAM_FINEST], S.foot->kmin);  // a shadow ray or scattered path: its collision's level at least
  while (k < c && levelend(S, k) <= t) ++k;
  return k;
}

// The level at world point w: the one the tracking chose (Foot.k), else from the footprint.
__device__ __forceinline__ int footlevel(const Scene& S, V3 w) {
  const Foot* F = S.foot;
  return F->k >= 0 ? F->k : levelat(S, len3(w - F->o));
}

// Level k's page holding its voxel point q: the page's slot (>= 0), PG_EMPTY, PG_NOT_LOADED or PG_OUTSIDE (no such page);
// *pg: its index among the level's pages (x fastest), *l: q within the page (voxels from its first).
// Split in two: pagexyz (where q is: the page, its index, q within it; false outside the level) and pagetable (the two
// table reads), so streamat can skip the reads for the page it read last.
__device__ __forceinline__ bool pagexyz(const Scene& S, int k, V3 q, int* px, int* py, int* pz, long long* pg, V3* l) {
  const float* L = S.slv + SLV * k;
  int nx = (int)L[26], ny = (int)L[27], nz = (int)L[28];
  *px = (int)floorf((q.x + 0.5f) * 0.0625f); *py = (int)floorf((q.y + 0.5f) * 0.0625f); *pz = (int)floorf((q.z + 0.5f) * 0.0625f);
  if (*px < 0 || *py < 0 || *pz < 0 || *px >= nx || *py >= ny || *pz >= nz) return false;
  *pg = ((long long)*pz * ny + *py) * nx + *px;
  *l = v3(q.x - 16.f * *px, q.y - 16.f * *py, q.z - 16.f * *pz);
  return true;
}
// The tables' entry for page (px, py, pz) of level k. TOP (pages a top cell holds, each side) is a power of 2
// (PageTables): shifts and masks, not integer divisions.
__device__ __forceinline__ int pagetable(const Scene& S, int k, int px, int py, int pz) {
  int T = (int)S.P[P_STREAM_TOP], sh = __ffs(T) - 1, mk = T - 1;
  const int* td = S.stdims + 3 * k;
  int s = S.stop[S.stoff[k] + ((u64)(pz >> sh) * td[1] + (py >> sh)) * td[0] + (px >> sh)];
  if (s < 0) return PG_NOT_LOADED;
  return S.ssub[((((u64)s << sh) + (pz & mk)) << (2 * sh)) + ((py & mk) << sh) + (px & mk)];
}
__device__ __forceinline__ int pagefind(const Scene& S, int k, V3 q, long long* pg, V3* l) {
  int px, py, pz;
  if (!pagexyz(S, k, q, &px, &py, &pz, pg, l)) return PG_OUTSIDE;
  return pagetable(S, k, px, py, pz);
}

// The atlas at point l of the page in slot e (l: -0.5 .. 15.5 along each axis; the brick's voxel 0 is the apron).
__device__ __forceinline__ float atlasval(const Scene& S, int e, V3 l) {
  int ax = (int)S.P[P_STREAM_ATLAS], ay = (int)S.P[P_STREAM_ATLAS + 1];
  int bx = e % ax, by = (e / ax) % ay, bz = e / (ax * ay);
  return tex3D<float>(S.atlas, bx * 18.f + l.x + 1.5f, by * 18.f + l.y + 1.5f, bz * 18.f + l.z + 1.5f);
}

// Asks for page pg of level k: its name put in the table of pages asked for (looked for first, so a page many paths want is
// written once a warp or so). A table of names, not a bit a page: an image of 5 x 10^14 voxels has 10^11 pages (20 GB of bits),
// of which a view wants thousands. Where its places are taken the page is left out: the path is marked as one that lacked a
// page all the same, so it is drawn, and asks, again.
#define STREAM_WANTED (1u << 23)  // renderer.STREAM_WANTED
#define STREAM_PROBES 64
__device__ __forceinline__ void request(const Scene& S, int k, long long pg) {
  u64 name = ((u64)(k + 1) << 56) | (u64)pg;
  unsigned int h = (unsigned int)((name * 0x9E3779B97F4A7C15ull) >> 41);  // the top 23 bits
  S.foot->missed = 1;
  for (int i = 0; i < STREAM_PROBES; ++i) {
    u64* w = S.sreq + ((h + i) & (STREAM_WANTED - 1));
    u64 v = *(volatile u64*)w;
    if (v == 0) v = atomicCAS(w, 0ull, name);
    if (v == 0 || v == name) return;
  }
}

// The texture value at world point w (the coarse level's voxel point v) from level k's page, or the nearest coarser
// level's page on the GPU, or the coarse level; *empty when the page found is known empty. Level k's page, when not
// on the GPU, is asked for: pages are asked for where samples read them, not wherever a ray passes.
// Not inlined: medium() and the gradient call it in many places, and inlined copies took trace to 255 registers.
// The page last looked up (Foot.ck, cpg, ce) is taken without the tables: while a still samples the pool is frozen, so
// the entry cannot change; in a live view a page let go part way through a path is read until the path moves to another
// page, as cellwalk's majorants already were.
__device__ __noinline__ float streamat(const Scene& S, int k, V3 w, V3 v, bool* empty) {
  int c = (int)S.P[P_STREAM_NLEV];
  Foot* F = S.foot;
  for (int j = k; j < c; ++j) {
    V3 l;
    long long pg;
    int px, py, pz, e;
    if (!pagexyz(S, j, aff(S.slv + SLV * j, w), &px, &py, &pz, &pg, &l)) e = PG_OUTSIDE;
    else if (j == F->ck && pg == F->cpg) e = F->ce;
    else {
      e = pagetable(S, j, px, py, pz);
      F->ck = j; F->cpg = pg; F->ce = e;
    }
    if (e == PG_NOT_LOADED && j == k) request(S, j, pg);
    if (e >= 0) return atlasval(S, e, l);
    if (e == PG_EMPTY) {
      if (empty) *empty = true;
      return texval(S, v);
    }
  }
  return texval(S, v);
}

// As indetail and detval for the streamed levels: whether w reads a paged level (the path's), and its voxel point q there;
// the value at voxel point q of that level (or what it falls back to).
__device__ __forceinline__ bool streamdet(const Scene& S, V3 w, V3* q) {
  const float* P = S.P;
  if (P[P_STREAM] <= 0.f) return indetail(P, w, q);
  int k = footlevel(S, w);
  if (k >= (int)P[P_STREAM_NLEV]) return false;
  S.foot->k = k;
  *q = aff(S.slv + SLV * k, w);
  return true;
}
__device__ __forceinline__ float streamdetval(const Scene& S, V3 q) {
  const float* P = S.P;
  if (P[P_STREAM] <= 0.f) return detval(S, q);
  int k = S.foot->k;
  V3 w = aff(S.slv + SLV * k + 12, q);
  return streamat(S, k, w, aff(P + P_VOX_FROM_WORLD, w), 0);
}
__device__ __forceinline__ float streamgscale(const Scene& S) {
  return S.P[P_STREAM] > 0.f ? S.slv[SLV * S.foot->k + 25] : S.P[P_DETAIL_GSCALE];
}

// The majorant where level k's page is not on the GPU: at least one that has a camera ray sample the page about twice on
// its way through, so that it is asked for. What a coarser level holds there (m) cannot say it is empty: a thin vessel
// is averaged away in it, and was drawn or not by whether a page beside it happened to be there. Camera rays only
// (Foot.hold is 0): what they see is what must not depend on the pool. None in a brick that is skipped (smaj 0).
__device__ __forceinline__ float seek(const Scene& S, int k, int b, float m) {
  return S.foot->hold > 0.f || S.smaj[b] <= 0.f ? m : fmaxf(m, 2.f / (16.f * S.slv[SLV * k + 24]));
}

// The majorant for samples of level k at world point w (in coarse brick b): the cell holding w of level k's page on
// the GPU, or of the nearest coarser level's page that is, or brick b's; 0 in a page known empty (not asked for here:
// streamat asks for the pages samples read). *ek: what level k's table holds for the page (its slot, PG_EMPTY, ...).
__device__ float cellmaj(const Scene& S, int k, V3 w, int b, int* ek) {
  int c = (int)S.P[P_STREAM_NLEV];
  for (int j = k; j < c; ++j) {
    V3 l;
    long long pg;
    int e = pagefind(S, j, aff(S.slv + SLV * j, w), &pg, &l);
    if (j == k) *ek = e;
    if (e >= 0) {
      int cx = min(3, max(0, (int)floorf((l.x + 0.5f) * 0.25f))), cy = min(3, max(0, (int)floorf((l.y + 0.5f) * 0.25f))),
          cz = min(3, max(0, (int)floorf((l.z + 0.5f) * 0.25f)));
      float m = S.cmaj[(u64)e * 64 + (cz * 4 + cy) * 4 + cx];
      return *ek == PG_NOT_LOADED ? seek(S, k, b, m) : m;
    }
    if (e == PG_EMPTY) return *ek == PG_NOT_LOADED ? seek(S, k, b, 0.f) : 0.f;
  }
  return *ek == PG_NOT_LOADED ? seek(S, k, b, S.maj[b]) : S.maj[b];
}

// FOOT_HIT, at a path's collision (before its shadow ray and bounce move Foot): the level the collision read (the
// paged level its sample read, or the coarse level; fresh: from the footprint, for a surface hit), kept as Foot.kc,
// the finest level its shadow ray and scattered path may read; levelend's hold then keeps them there near the surface.
__device__ __forceinline__ void foothit(const Scene& S, V3 w, bool fresh) {
  if (S.P[P_STREAM] <= 0.f) return;
  if (fresh) S.foot->k = -1;
  S.foot->kc = S.foot->k >= 0 ? S.foot->k : footlevel(S, w);
}

#define STREAM_ARGS , cudaTextureObject_t satlas, const int* stop_, const int* ssub, const int* stoff, const int* stdims, \
  const float* cmaj, const float* slv, u64* sreq, const float* smaj, unsigned char* smiss, \
  const int* sredo
#define STREAM_INIT(S) Foot foot_; foot_.o = v3(0.f, 0.f, 0.f); foot_.f0 = 0.f; foot_.spread = 0.f; foot_.u = 1.f; foot_.hold = 0.f; foot_.k = -1; foot_.kmin = 0; foot_.kc = 0; \
  foot_.missed = 0; foot_.ck = -1; foot_.ce = 0; foot_.cpg = -1; S.foot = &foot_; S.atlas = satlas; S.stop = stop_; S.ssub = ssub; S.stoff = stoff; S.stdims = stdims; S.cmaj = cmaj; \
  S.slv = slv; S.sreq = sreq; S.smaj = smaj; S.smiss = smiss
#define FOOT_CAMERA(S, o_) do { (S).foot->o = (o_); (S).foot->u = -1.f; (S).foot->f0 = (S).P[P_STREAM_ANGLE] * len3((o_) - pv((S).P, P_STREAM_EYE)); \
  (S).foot->spread = (S).P[P_STREAM_ANGLE]; (S).foot->hold = 0.f; (S).foot->k = -1; (S).foot->kmin = 0; } while (0)
#define FOOTPRINT(S, t_) ((S).foot->f0 + (S).foot->spread * (t_))
#define FOOT_HIT(S, w_, fresh_) foothit(S, w_, fresh_)
#define FOOT_SHADOW(S, o_, f_) do { int k_ = (S).foot->kc; (S).foot->o = (o_); (S).foot->f0 = (f_); (S).foot->spread = (S).P[P_STREAM_SPREAD]; \
  (S).foot->hold = (S).P[P_STREAM_HOLD]; (S).foot->kmin = k_; (S).foot->k = -1; } while (0)
#define FOOT_BOUNCE(S, o_, f_) do { int k_ = (S).foot->kc; (S).foot->o = (o_); (S).foot->f0 = (f_) * (S).P[P_STREAM_BOUNCE]; \
  (S).foot->spread = (S).P[P_STREAM_SPREAD]; (S).foot->hold = (S).P[P_STREAM_HOLD]; (S).foot->kmin = k_; (S).foot->k = -1; } while (0)
#define INDETAIL(S, w, q) streamdet(S, w, q)
#define DETVAL(S, q) streamdetval(S, q)
#define GSCALE(S) streamgscale(S)
#define DETAIL_NORMAL ((S).P[P_STREAM] > 0.f ? P_WORLD_NORMAL : P_DETAIL_NORMAL)
#else
#define STREAM_ARGS
#define STREAM_INIT(S)
#define FOOT_CAMERA(S, o_)
#define FOOTPRINT(S, t_) 0.f
#define FOOT_SHADOW(S, o_, f_)
#define FOOT_BOUNCE(S, o_, f_)
#define FOOT_HIT(S, w_, fresh_)
#define INDETAIL(S, w, q) indetail((S).P, w, q)
#define DETVAL(S, q) detval(S, q)
#define GSCALE(S) (S).P[P_DETAIL_GSCALE]
#define DETAIL_NORMAL P_DETAIL_NORMAL
#endif
"""

STREAM_TRACK_SOURCE = r"""
#ifdef STREAMED
// Delta (mode 0: the collision, or -1) or ratio (mode 1: the transmittance into tr.T) tracking from ta to tb with one
// majorant M, as trackgrid's exact tracking (gov, gdv: the coarse level's voxel origin and direction, for cuts).
__device__ float woodcock(const Scene& S, V3 ow, V3 dw, V3 gov, V3 gdv, float ta, float tb, float M, Rng& rng, int mode, Track& tr) {
  if (M <= 0.f) return -1.f;
  float t = ta;
  for (int k = 0; k < 1024; ++k) {
    t -= logf(1.f - rnd(rng)) / M;
    if (t >= tb) break;
    float s = medium(S, ow + dw * t, gov + gdv * t, 0);
    if (mode == 0) {
      if (rnd(rng) * M < s) return t;
    } else {
      tr.T *= fmaxf(0.f, 1.f - s / M);
      if (tr.T < 0.05f) {
        if (rnd(rng) < 0.5f) { tr.T = 0.f; return -1.f; }
        tr.T *= 2.f;
      }
    }
  }
  return -1.f;
}

// Through the cells (4 voxels) of level k from ta to tb, all within coarse brick b: each with the majorant of the page
// cell its samples read (cellmaj, at the middle of the part of the ray in it).
__device__ float cellwalk(const Scene& S, int k, int b, V3 ow, V3 dw, V3 ov, V3 dv, float ta, float tb, Rng& rng, int mode, Track& tr) {
  const float* L = S.slv + SLV * k;
  V3 ok = aff(L, ow), dk = lin(L, dw);
  V3 p = ok + dk * ta;
  float o[3] = {ok.x, ok.y, ok.z}, d[3] = {dk.x, dk.y, dk.z}, pp[3] = {p.x, p.y, p.z};
  int c[3], st[3];
  float tn[3], td[3];
  for (int a = 0; a < 3; ++a) {
    c[a] = (int)floorf((pp[a] + 0.5f) * 0.25f);
    if (d[a] > 0.f) { st[a] = 1; tn[a] = ((c[a] + 1) * 4.f - 0.5f - o[a]) / d[a]; td[a] = 4.f / d[a]; }
    else if (d[a] < 0.f) { st[a] = -1; tn[a] = (c[a] * 4.f - 0.5f - o[a]) / d[a]; td[a] = -4.f / d[a]; }
    else { st[a] = 0; tn[a] = 1e30f; td[a] = 1e30f; }
  }
  S.foot->k = k;
  float t = ta;
  // The last level-k page looked up and what its table holds: the next cells of a page on the GPU (or known empty)
  // take their majorants without the tables.
  int lp0 = -1 << 30, lp1 = 0, lp2 = 0, le = PG_OUTSIDE;
  for (int guard = 0; guard < 4096 && t < tb; ++guard) {
    int a = (tn[0] < tn[1]) ? ((tn[0] < tn[2]) ? 0 : 2) : ((tn[1] < tn[2]) ? 1 : 2);
    float te = fminf(tn[a], tb);
    if (te > t) {
      float m;
      if ((c[0] >> 2) == lp0 && (c[1] >> 2) == lp1 && (c[2] >> 2) == lp2 && (le >= 0 || le == PG_EMPTY)) {
        m = le >= 0 ? S.cmaj[(u64)le * 64 + ((c[2] & 3) * 4 + (c[1] & 3)) * 4 + (c[0] & 3)] : 0.f;
      } else {
        m = cellmaj(S, k, ow + dw * (0.5f * (t + te)), b, &le);
        lp0 = c[0] >> 2; lp1 = c[1] >> 2; lp2 = c[2] >> 2;
      }
      float r = woodcock(S, ow, dw, ov, dv, t, te, m, rng, mode, tr);
      if (mode == 0 && r >= 0.f) return r;
      if (mode == 1 && tr.T <= 0.f) return -1.f;
      t = te;
    }
    c[a] += st[a];
    tn[a] += td[a];
  }
  return -1.f;
}

// track() for streamed volumes: the coarse bricks along the ray, and in each with medium (smaj > 0), the stretches of
// one level: the coarse level's with its brick's majorant, a paged level's through its cells.
__device__ float trackstream(const Scene& S, V3 ow, V3 dw, V3 ov, V3 dv, float t0, float t1, Rng& rng, int mode, Track& tr) {
  const float* P = S.P;
  float B = P[P_BRICK];
  int nlev = (int)P[P_STREAM_NLEV];
  float band = P[P_STREAM_BAND];
  if (S.foot->u < 0.f) S.foot->u = band > 1.f ? 1.f + (band - 1.f) * rnd(rng) : 1.f;  // once a camera path
  int g[3] = {(int)P[P_MGRID], (int)P[P_MGRID + 1], (int)P[P_MGRID + 2]};
  float t = t0;
  V3 p = ov + dv * (t + 1e-4f);
  int c[3] = {(int)floorf((p.x + 0.5f) / B), (int)floorf((p.y + 0.5f) / B), (int)floorf((p.z + 0.5f) / B)};
  float d[3] = {dv.x, dv.y, dv.z}, o[3] = {ov.x, ov.y, ov.z};
  int step[3];
  float tnext[3], tdelta[3];
  for (int a = 0; a < 3; ++a) {
    c[a] = max(0, min(g[a] - 1, c[a]));
    if (d[a] > 0.f) { step[a] = 1; tnext[a] = ((c[a] + 1) * B - 0.5f - o[a]) / d[a]; tdelta[a] = B / d[a]; }
    else if (d[a] < 0.f) { step[a] = -1; tnext[a] = (c[a] * B - 0.5f - o[a]) / d[a]; tdelta[a] = -B / d[a]; }
    else { step[a] = 0; tnext[a] = 1e30f; tdelta[a] = 1e30f; }
  }
  for (int guard = 0; guard < 4096 && t < t1; ++guard) {
    int ax = (tnext[0] < tnext[1]) ? ((tnext[0] < tnext[2]) ? 0 : 2) : ((tnext[1] < tnext[2]) ? 1 : 2);
    float tend = fminf(tnext[ax], t1);
    int b = (c[2] * g[1] + c[1]) * g[0] + c[0];
    if (S.smaj[b] > 0.f) {
      float ta = t;
      while (ta < tend) {
        int k = levelat(S, ta);
        float te = k < nlev ? fminf(tend, levelend(S, k)) : tend;
        float r;
        if (k >= nlev) {
          S.foot->k = nlev;
          r = woodcock(S, ow, dw, ov, dv, ta, te, S.maj[b], rng, mode, tr);
        } else {
          r = cellwalk(S, k, b, ow, dw, ov, dv, ta, te, rng, mode, tr);
        }
        if (mode == 0 && r >= 0.f) return r;
        if (mode == 1 && tr.T <= 0.f) return -1.f;
        ta = te;
      }
    }
    t = tend;
    if (t >= t1) break;
    c[ax] += step[ax];
    if (c[ax] < 0 || c[ax] >= g[ax]) break;
    tnext[ax] += tdelta[ax];
  }
  return -1.f;
}
#endif
"""

STREAM_KERNELS = r"""
#ifdef STREAMED
// Each page cell's majorant: density times the largest opacity the transfer function gives between the cell's least
// and greatest value (cmin, cmax: uint16 as the atlas holds them, 0..65535 for 0..1).
extern "C" __global__ void cellmajorant(const float* P, const float* tf, const unsigned short* cmin, const unsigned short* cmax, float* out, int n) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= n) return;
  float lo = cmin[i] * (1.f / 65535.f), hi = cmax[i] * (1.f / 65535.f);
  int a = (int)floorf(lo * (TF_SIZE - 1)), b = min(TF_SIZE - 1, (int)ceilf(hi * (TF_SIZE - 1)));
  float m = 0.f;
  for (int k = a; k <= b; ++k) m = fmaxf(m, tf[4 * k + 3]);
  out[i] = P[P_DENSITY] * m;
}

// Each coarse brick's majorant raised to its pages' on the GPU (smaj starts as maj): every slot's page (keys: level,
// px, py, pz, or -1), its greatest cell majorant into every brick its box (level voxels 16 p - 0.5 .. 16 p + 15.5)
// touches. Majorants are not negative, so their bits order as the floats do (atomicMax on int).
extern "C" __global__ void pagebricks(const float* P, const float* slv, const int* keys, const float* cmaj, float* smaj, int n) {
  int s = blockIdx.x * blockDim.x + threadIdx.x;
  if (s >= n) return;
  int k = keys[4 * s];
  if (k < 0) return;
  float m = 0.f;
  for (int i = 0; i < 64; ++i) m = fmaxf(m, cmaj[(u64)s * 64 + i]);
  if (m <= 0.f) return;
  const float* L = slv + SLV * k;
  float B = P[P_BRICK];
  int g[3] = {(int)P[P_MGRID], (int)P[P_MGRID + 1], (int)P[P_MGRID + 2]};
  float lo[3] = {1e30f, 1e30f, 1e30f}, hi[3] = {-1e30f, -1e30f, -1e30f};
  for (int corner = 0; corner < 8; ++corner) {
    V3 q = v3(16.f * keys[4 * s + 1] - 0.5f + ((corner & 1) ? 16.f : 0.f), 16.f * keys[4 * s + 2] - 0.5f + ((corner & 2) ? 16.f : 0.f),
              16.f * keys[4 * s + 3] - 0.5f + ((corner & 4) ? 16.f : 0.f));
    V3 v = aff(P + P_VOX_FROM_WORLD, aff(L + 12, q));
    float vv[3] = {v.x, v.y, v.z};
    for (int a = 0; a < 3; ++a) { lo[a] = fminf(lo[a], vv[a]); hi[a] = fmaxf(hi[a], vv[a]); }
  }
  int b0[3], b1[3];
  for (int a = 0; a < 3; ++a) {
    b0[a] = max(0, (int)floorf((lo[a] + 0.5f) / B));
    b1[a] = min(g[a] - 1, (int)floorf((hi[a] + 0.5f - 1e-3f) / B));
  }
  for (int z = b0[2]; z <= b1[2]; ++z)
    for (int y = b0[1]; y <= b1[1]; ++y)
      for (int x = b0[0]; x <= b1[0]; ++x) atomicMax((int*)(smaj + ((u64)z * g[1] + y) * g[0] + x), __float_as_int(m));
}

// For tests: at world points pts (n x 3), each read at level lev[i] (as the tracking would), the extinction there, the
// majorant tracking takes for it (cellmaj), and its coarse brick's (smaj): out[3 i .. 3 i + 2].
extern "C" __global__ void streamcheck(const float* P, cudaTextureObject_t vol, const float* tf, const float* maj,
                                       const unsigned short* lab, const float* lut, const float* lutflags, cudaTextureObject_t env,
                                       cudaTextureObject_t det, const float* dmaj, const float* gtris, const int* gkind,
                                       const int* gtobj, const float* gnodes, const int* gkids, int gn, const float* gcol,
                                       const unsigned char* ghide STREAM_ARGS, const float* pts, const int* lev, int n, float* out) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= n) return;
  Scene S; S.P = P; S.vol = vol; S.tf = tf; S.maj = maj; S.lab = lab; S.lut = lut; S.lutflags = lutflags; S.env = env;
  S.det = det; S.dmaj = dmaj;
  S.G.tris = gtris; S.G.kind = gkind; S.G.tobj = gtobj; S.G.nodes = gnodes; S.G.kids = gkids; S.G.n = gn; S.G.hide = ghide; S.gcol = gcol;
  STREAM_INIT(S);
  V3 w = v3(pts[3 * i], pts[3 * i + 1], pts[3 * i + 2]);
  V3 v = aff(P + P_VOX_FROM_WORLD, w);
  float B = P[P_BRICK];
  int bx = max(0, min((int)P[P_MGRID] - 1, (int)floorf((v.x + 0.5f) / B))), by = max(0, min((int)P[P_MGRID + 1] - 1, (int)floorf((v.y + 0.5f) / B))),
      bz = max(0, min((int)P[P_MGRID + 2] - 1, (int)floorf((v.z + 0.5f) / B)));
  int b = (bz * (int)P[P_MGRID + 1] + by) * (int)P[P_MGRID] + bx;
  int k = lev[i], ek;
  foot_.k = k;
  out[3 * i] = medium(S, w, v, 0);
  out[3 * i + 1] = k < (int)P[P_STREAM_NLEV] ? cellmaj(S, k, w, b, &ek) : maj[b];
  out[3 * i + 2] = S.smaj[b];
}
#endif
"""

SOURCE = SOURCE.replace("@@STREAM_SAMPLE@@", STREAM_SAMPLE_SOURCE, 1).replace("@@STREAM_TRACK@@", STREAM_TRACK_SOURCE, 1) + STREAM_KERNELS
#: The kernels with streamed volumes (renderer.set_streamed); SOURCE without them is as before.
STREAMED_SOURCE = "#define STREAMED 1\n" + SOURCE
