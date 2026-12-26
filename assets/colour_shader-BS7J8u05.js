function m(t,o){const e=o.split(",").map(n=>n.trim().split(/\s+/).map(Number)),r=e.length,a=e.map(n=>`vec3(${n.map(i=>w(i)).join(", ")})`).join(`,
    `);return`vec3 ${t}(float x) {
  const vec3 nodes[${r}] = vec3[${r}](
    ${a});
  float s = clamp(x, 0.0, 1.0) * ${w(r-1)};
  int i = int(min(floor(s), ${w(r-2)}));
  return mix(nodes[i], nodes[i + 1], s - float(i));
}`}function w(t){const o=String(Number(t.toFixed(3)));return o.includes(".")?o:`${o}.0`}const z=t=>[1,3,5].map(o=>(parseInt(t.slice(o,o+2),16)/255).toFixed(3)).join(" ");function s(t,o,e){return{id:t,label:o,definition:e,shader:r=>`${r}
// Colour map: ${t}
${e}
void main() {
  emitRGB(colormap(normalized()));
}
`}}const v={viridis:"0.267 0.005 0.329, 0.277 0.050 0.376, 0.282 0.095 0.417, 0.283 0.135 0.453, 0.279 0.175 0.483, 0.271 0.213 0.507, 0.259 0.251 0.524, 0.245 0.287 0.537, 0.230 0.321 0.545, 0.215 0.354 0.551, 0.200 0.386 0.555, 0.186 0.417 0.557, 0.173 0.447 0.558, 0.161 0.477 0.558, 0.150 0.506 0.557, 0.138 0.536 0.555, 0.128 0.565 0.551, 0.121 0.594 0.544, 0.120 0.624 0.534, 0.131 0.653 0.521, 0.155 0.682 0.503, 0.193 0.710 0.481, 0.241 0.737 0.455, 0.299 0.762 0.423, 0.363 0.787 0.387, 0.433 0.809 0.345, 0.508 0.829 0.299, 0.587 0.847 0.249, 0.669 0.862 0.195, 0.753 0.875 0.143, 0.836 0.886 0.102, 0.917 0.896 0.101, 0.993 0.906 0.144",magma:"0.001 0.000 0.014, 0.014 0.012 0.068, 0.039 0.031 0.133, 0.074 0.052 0.202, 0.112 0.065 0.276, 0.158 0.068 0.351, 0.210 0.062 0.417, 0.264 0.060 0.461, 0.315 0.071 0.485, 0.364 0.090 0.498, 0.413 0.110 0.504, 0.461 0.129 0.508, 0.511 0.147 0.508, 0.560 0.165 0.505, 0.611 0.181 0.499, 0.662 0.197 0.490, 0.713 0.214 0.476, 0.764 0.232 0.459, 0.814 0.254 0.438, 0.860 0.281 0.414, 0.901 0.316 0.390, 0.935 0.361 0.370, 0.959 0.414 0.360, 0.976 0.471 0.363, 0.986 0.530 0.380, 0.992 0.589 0.407, 0.996 0.648 0.442, 0.997 0.706 0.483, 0.997 0.763 0.530, 0.995 0.821 0.580, 0.993 0.878 0.634, 0.990 0.935 0.690, 0.987 0.991 0.750",inferno:"0.001 0.000 0.014, 0.014 0.011 0.072, 0.042 0.028 0.141, 0.081 0.043 0.214, 0.128 0.047 0.290, 0.182 0.040 0.354, 0.237 0.037 0.396, 0.289 0.045 0.418, 0.340 0.062 0.429, 0.390 0.080 0.433, 0.439 0.099 0.432, 0.489 0.116 0.426, 0.539 0.134 0.416, 0.588 0.152 0.401, 0.637 0.170 0.382, 0.686 0.191 0.359, 0.733 0.214 0.332, 0.778 0.241 0.302, 0.820 0.273 0.269, 0.858 0.309 0.233, 0.892 0.350 0.197, 0.921 0.395 0.158, 0.945 0.445 0.119, 0.964 0.497 0.078, 0.977 0.553 0.038, 0.985 0.610 0.025, 0.988 0.669 0.060, 0.985 0.730 0.122, 0.976 0.791 0.197, 0.962 0.852 0.287, 0.949 0.911 0.396, 0.952 0.961 0.525, 0.988 0.998 0.645",plasma:"0.050 0.030 0.528, 0.132 0.022 0.563, 0.193 0.018 0.590, 0.247 0.014 0.613, 0.299 0.010 0.631, 0.349 0.004 0.646, 0.398 0.001 0.656, 0.446 0.002 0.660, 0.493 0.012 0.658, 0.539 0.034 0.649, 0.583 0.067 0.634, 0.624 0.102 0.612, 0.663 0.137 0.587, 0.700 0.172 0.559, 0.734 0.208 0.530, 0.766 0.243 0.500, 0.796 0.278 0.471, 0.825 0.313 0.443, 0.851 0.349 0.416, 0.877 0.385 0.389, 0.900 0.422 0.362, 0.922 0.460 0.335, 0.941 0.499 0.308, 0.958 0.540 0.281, 0.972 0.582 0.254, 0.983 0.625 0.227, 0.991 0.671 0.201, 0.994 0.718 0.177, 0.993 0.766 0.157, 0.988 0.817 0.144, 0.976 0.868 0.143, 0.959 0.922 0.152, 0.940 0.975 0.131",cividis:"0.000 0.135 0.305, 0.000 0.158 0.357, 0.000 0.179 0.414, 0.017 0.198 0.441, 0.102 0.220 0.436, 0.153 0.242 0.430, 0.194 0.264 0.426, 0.230 0.286 0.424, 0.263 0.307 0.423, 0.294 0.329 0.424, 0.323 0.350 0.426, 0.352 0.372 0.430, 0.380 0.394 0.435, 0.407 0.416 0.442, 0.434 0.439 0.451, 0.460 0.461 0.461, 0.487 0.484 0.471, 0.516 0.507 0.473, 0.546 0.530 0.472, 0.576 0.554 0.469, 0.607 0.578 0.464, 0.638 0.602 0.457, 0.669 0.627 0.449, 0.701 0.652 0.438, 0.733 0.678 0.425, 0.766 0.704 0.410, 0.799 0.731 0.392, 0.833 0.759 0.371, 0.867 0.786 0.346, 0.902 0.815 0.317, 0.937 0.844 0.281, 0.973 0.874 0.234, 0.996 0.909 0.218",turbo:"0.190 0.072 0.232, 0.225 0.163 0.450, 0.251 0.252 0.632, 0.268 0.337 0.779, 0.276 0.420 0.890, 0.276 0.500 0.965, 0.259 0.578 0.999, 0.215 0.657 0.981, 0.160 0.733 0.925, 0.113 0.803 0.848, 0.093 0.863 0.765, 0.118 0.910 0.690, 0.192 0.947 0.599, 0.299 0.976 0.495, 0.421 0.994 0.391, 0.540 0.999 0.300, 0.638 0.991 0.236, 0.721 0.967 0.207, 0.799 0.928 0.204, 0.870 0.877 0.215, 0.929 0.817 0.226, 0.971 0.752 0.226, 0.992 0.681 0.206, 0.996 0.595 0.172, 0.985 0.502 0.132, 0.961 0.408 0.092, 0.925 0.323 0.058, 0.880 0.252 0.035, 0.823 0.191 0.019, 0.755 0.137 0.009, 0.675 0.089 0.004, 0.583 0.049 0.005, 0.480 0.016 0.011"},O=["#053061","#2166ac","#4393c3","#92c5de","#d1e5f0","#f7f7f7","#fddbc7","#f4a582","#d6604d","#b2182b","#67001f"].map(z).join(", "),b={...v,ge:"0 0 0, 0 0.471 0.471, 0.490 0 0.980, 1 0.502 0, 1 1 1",nih:"0 0 0, 0.333 0 0.550, 0 0 0.900, 0 0.750 0.250, 0.900 0.900 0, 1 0.500 0, 1 0 0",pet:"0 0 0, 0 0 0.500, 0.500 0 0.500, 1 0 0, 1 0.650 0, 1 1 1",redblue:O},$=[{id:"grayscale",label:"Grayscale",shader:t=>`${t}
void main() {
  emitGrayscale(normalized());
}
`},{id:"heat",label:"Heat (min, mid, max)",shader:(t,{signed:o})=>{const e=o?`float raw = float(toRaw(getDataValue()));
  float t = normalized(abs(toRaw(getDataValue())));`:`float raw = 1.0;
  float t = normalized();`;return`${E(t)}
#uicontrol float mid slider(min=0, max=1, default=0.5, step=0.01)
#uicontrol bool opaque checkbox(default=false)
// Colour map: heat
vec3 heat(float t, bool negative) {
  float m = clamp(mid, 0.01, 0.99);
  vec3 low = negative ? vec3(0.0, 0.0, 0.5) : vec3(0.5, 0.0, 0.0);
  vec3 full = negative ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0);
  vec3 high = negative ? vec3(0.0, 1.0, 1.0) : vec3(1.0, 1.0, 0.0);
  if (t < m) return mix(low, full, t / m);
  return mix(full, high, clamp((t - m) / (1.0 - m), 0.0, 1.0));
}
void main() {
  ${e}
  // Below min: nothing, so the image underneath shows (as an overlay in Freeview).
  if (t < 0.0) {
    if (opaque) emitRGB(vec3(0.0));
    else emitTransparent();
    return;
  }
  // From min to mid the colour fades in over the image, as Freeview blends it.
  float alpha = opaque ? 1.0 : clamp(t / clamp(mid, 0.01, 0.99), 0.0, 1.0);
  emitRGBA(vec4(heat(t, raw < 0.0), alpha));
}
`}},s("jet","Jet",`vec3 colormap(float x) {
  x = clamp(x, 0.0, 1.0);
  return clamp(vec3(1.5) - abs(4.0 * x - vec3(3.0, 2.0, 1.0)), 0.0, 1.0);
}`),s("ge","GE colour",m("colormap",b.ge)),s("nih","NIH",m("colormap",b.nih)),s("pet","PET",m("colormap",b.pet)),{id:"binary",label:"Binary colour",shader:t=>`${t}
#uicontrol vec3 colour color(default="#ff3030")
#uicontrol bool shade checkbox(default=false)
// Colour map: binary
void main() {
  // Above the contrast's minimum: one colour (shaded by the value if asked); below it, nothing.
  float t = normalized();
  if (t <= 0.0) {
    emitTransparent();
    return;
  }
  emitRGB(shade ? colour * clamp(t, 0.0, 1.0) : colour);
}
`},s("hot","Hot",`vec3 colormap(float x) {
  x = clamp(x, 0.0, 1.0);
  return clamp(vec3(3.0 * x, 3.0 * x - 1.0, 3.0 * x - 2.0), 0.0, 1.0);
}`),s("cool","Cool",`vec3 colormap(float x) {
  x = clamp(x, 0.0, 1.0);
  return vec3(x, 1.0 - x, 1.0);
}`),s("viridis","Viridis",m("colormap",v.viridis)),s("magma","Magma",m("colormap",v.magma)),s("inferno","Inferno",m("colormap",v.inferno)),s("plasma","Plasma",m("colormap",v.plasma)),s("cividis","Cividis",m("colormap",v.cividis)),s("turbo","Turbo",m("colormap",v.turbo)),s("cubehelix","Cubehelix",`vec3 colormap(float x) {
  // Green (2011): start 0.5, rotations -1.5, hue 1, gamma 1.
  x = clamp(x, 0.0, 1.0);
  float angle = 6.2831853 * (0.5 / 3.0 + 1.0 - 1.5 * x);
  float amp = x * (1.0 - x) / 2.0;
  float c = cos(angle);
  float s = sin(angle);
  return clamp(x + amp * vec3(-0.14861 * c + 1.78277 * s, -0.29227 * c - 0.90649 * s, 1.97294 * c), 0.0, 1.0);
}`),s("redblue","Red-blue (diverging)",m("colormap",b.redblue))],P="#uicontrol invlerp normalized",N=/^#uicontrol\s+invlerp\s+normalized\b.*$/m;function _(t){return N.exec(t)?.[0].trim()??P}function E(t){return/\bclamp\s*=/.test(t)?t.replace(/\bclamp\s*=\s*\w+/,"clamp=false"):/\(.*\)\s*$/.test(t)?t.replace(/\)\s*$/,", clamp=false)").replace("(, ","("):`${t}(clamp=false)`}function B(t){return t.replace(/,?\s*clamp\s*=\s*false/,"").replace(/\(\s*\)$/,"").replace(/\(\s*,\s*/,"(")}function F(t,o,e={}){return $.find(a=>a.id===t)?.shader(B(_(o)),e)}const R=t=>t.replace(N,"").replace(/\s+/g," ").trim();function T(t,o={}){const e=R(t);for(const r of $){const a=r.shader(B(_(t)),o);if(R(a)===e)return r.id}}const C={grayscale:t=>[t,t,t],jet:t=>[0,1,2].map(o=>d(1.5-Math.abs(4*t-(3-o)))),hot:t=>[d(3*t),d(3*t-1),d(3*t-2)],cool:t=>[t,1-t,1],cubehelix:t=>{const o=6.2831853*(1.1666666666666667-1.5*t),e=t*(1-t)/2,r=Math.cos(o),a=Math.sin(o);return[d(t+e*(-.14861*r+1.78277*a)),d(t+e*(-.29227*r-.90649*a)),d(t+e*(1.97294*r))]}};function d(t){return Math.min(1,Math.max(0,t))}function U(t,o=32){const e=b[t],r=Array.from({length:o},(n,i)=>o===1?0:i/(o-1));if(e!==void 0){const n=e.split(",").map(i=>i.trim().split(/\s+/).map(Number));return r.map(i=>{const l=d(i)*(n.length-1),c=Math.min(Math.floor(l),n.length-2),f=l-c;return[0,1,2].map(u=>n[c][u]+(n[c+1][u]-n[c][u])*f)})}const a=C[t];return a===void 0?void 0:r.map(n=>a(n))}const M="// Colour by: ",V=$.filter(t=>t.definition!==void 0).map(t=>({id:t.id,label:t.label}));function h(t){const o=String(Number(t.toPrecision(6)));return/[.e]/.test(o)?o:`${o}.0`}function L(t){const o=[...new Set(t.filter(r=>Number.isInteger(r)&&r>=0))].sort((r,a)=>r-a),e=[];for(const r of o){const a=e[e.length-1];a!==void 0&&r===a[1]+1?a[1]=r:e.push([r,r])}return e}const I=256,S="vec3(0.4)";function A(t,o=!1){const e=[`${M}${JSON.stringify(t)}`],r=[];if(t.by==="group"&&t.group!==void 0){const a=t.group;r.push(`  float group = prop_${a.attribute}();`);const n=a.shown===void 0?void 0:L(a.shown);n!==void 0&&n.length<=I&&(e.push("bool zvShown(float group) {","  int k = int(floor(group + 0.5));",...n.map(([i,l])=>i===l?`  if (k == ${i}) return true;`:`  if (k >= ${i} && k <= ${l}) return true;`),"  return false;","}"),r.push("  if (!zvShown(group)) discard;")),a.colours==="stored"&&a.colorAttribute!==void 0?(e.push("vec3 zvPacked(float packed) {","  // 0xRRGGBB, exact as a float up to 2^24.","  float v = floor(packed + 0.5);","  return vec3(floor(v / 65536.0), mod(floor(v / 256.0), 256.0), mod(v, 256.0)) / 255.0;","}"),r.push(`  emitRGB(zvPacked(prop_${a.colorAttribute}()));`)):(e.push("vec3 zvPalette(float group) {","  // A colour per group: hues spread by the golden angle, two lightnesses alternating.","  float k = floor(group + 0.5);","  float h = fract(k * 0.61803398875);","  vec3 c = clamp(abs(mod(h * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);","  return mix(vec3(1.0), c, mod(k, 2.0) < 1.0 ? 0.75 : 0.55) * (mod(floor(k / 2.0), 2.0) < 1.0 ? 1.0 : 0.8);","}"),r.push(o?"  emitRGB(zvPalette(group));":`  emitRGB(group < -0.5 ? ${S} : zvPalette(group));`))}else if(t.by==="attribute"&&t.attribute!==void 0){const[a,n]=t.range??[0,1],i=n-a||1,l=h(Math.abs(i)/1e3);e.push(`#uicontrol float low slider(min=${h(a)}, max=${h(n)}, step=${l}, default=${h(t.low??a)})`,`#uicontrol float high slider(min=${h(a)}, max=${h(n)}, step=${l}, default=${h(t.high??n)})`);const c=$.find(u=>u.id===(t.colormap??"viridis"))?.definition??$.find(u=>u.definition!==void 0)?.definition??"";e.push(c),r.push(`  float value = prop_${t.attribute}();`),t.hideOutside&&r.push("  if (!(value >= low && value <= high)) discard;");const f="colormap(clamp((value - low) / max(high - low, 1e-12), 0.0, 1.0))";r.push(o?`  emitRGB(${f});`:`  emitRGB(isnan(value) ? ${S} : ${f});`)}else t.by==="direction"?r.push("  emitRGB(abs(prop_tangent()));"):r.push("  emitDefault();");return`${e.join(`
`)}
void main() {
${r.join(`
`)}
}
`}function G(t){const o=t.split(`
`,1)[0];if(o.startsWith(M))try{const e=JSON.parse(o.slice(M.length));return e!==null&&typeof e=="object"&&typeof e.by=="string"?e:void 0}catch{return}}const y=t=>t.replace(/\s+/g," ").trim(),j=[["void main() { emitDefault(); }",{by:"segment"}],["void main() { emitRGB(abs(prop_tangent())); }",{by:"direction"}]];function q(t){const o=y(t),e=G(t);return e!==void 0?y(A(e))===o||y(A(e,!0))===o?e:void 0:j.find(([r])=>r===o)?.[1]}function x(t,o){const e=Number(t.toPrecision(6)),[r,a]=[Math.fround(e),Math.fround(t)];if(o?r>=a:r<=a)return e;const n=10**(Math.floor(Math.log10(Math.abs(t)))-5);return Number((e+(o?n:-n)).toPrecision(6))}const D=2e5;function H(t){let[o,e]=[1/0,-1/0];const r=[],a=Math.max(1,Math.ceil(t.length/D));for(let g=0;g<t.length;++g){const p=t[g];Number.isFinite(p)&&(p<o&&(o=p),p>e&&(e=p),g%a===0&&r.push(p))}if(o>e)return{range:[0,1],low:0,high:1};const n=Float64Array.from(r).sort(),i=(g,p)=>n[g]??p,l=x(o,!1),c=o===e?l+1:x(e,!0),f=x(i(Math.floor(.02*(n.length-1)),o),!1),u=Math.min(c,x(i(Math.ceil(.98*(n.length-1)),e),!0));return o<e&&u<=f?{range:[l,c],low:l,high:c}:{range:[l,c],low:f,high:Math.max(f,u)}}function J(t){t.startsWith("obj:")&&(t=`obj_${t.slice(4)}`);let o=t.replace(/[^a-zA-Z0-9_]/g,"_");return/^[a-z]/.test(o)||(o=`a_${o}`),o.replace(/__+/g,"_")}function k(t){const o=t?.skeletonRendering,e=typeof o?.shader=="string"?G(o.shader):void 0;if(e===void 0||e.by==="segment"||e.by==="direction")return;if(e.by==="group")return e.group===void 0?void 0:e;if(e.attribute===void 0)return;const r=a=>{const n=o?.shaderControls?.[a];return typeof n=="number"&&Number.isFinite(n)?n:void 0};return{...e,low:r("low")??e.low,high:r("high")??e.high}}function W(t){return t?.by==="group"&&t.group!==void 0?[t.group.attribute,...t.group.colours==="stored"&&t.group.colorAttribute?[t.group.colorAttribute]:[]]:t?.by==="attribute"&&t.attribute!==void 0?[t.attribute]:[]}function X(t){const o=Math.floor(t+.5),e=(o*.61803398875%1+1)%1,r=(o%2+2)%2<1?.75:.55,a=(Math.floor(o/2)%2+2)%2<1?1:.8;return[0,4,2].map(n=>(1+(Math.min(1,Math.max(0,Math.abs(((e*6+n)%6+6)%6-3)-1))-1)*r)*a)}function Y(t){const o=Math.floor(t+.5);return[Math.floor(o/65536)%256,Math.floor(o/256)%256,o%256].map(e=>e/255)}export{$ as C,I as M,T as a,U as b,F as c,J as d,A as e,V as f,H as g,X as h,W as i,k as l,L as r,Y as u,q as w};
