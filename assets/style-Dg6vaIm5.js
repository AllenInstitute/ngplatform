import{h as G,b as V}from"./colour_shader-BS7J8u05.js";import{g as I,h as Z,i as X,k as P,l as tt}from"./table-B58fUtpB.js";import{e as v,s as u}from"./dom-ZBvVIgCg.js";import{t as D}from"./format-BzYbr8Z2.js";const F=[110,110,110],O=t=>Math.round(Math.min(1,Math.max(0,t))*255);function ot(t){if(t.kind!=="number")return[0,1];const o=Z(t,Uint32Array.from({length:t.values.length},(a,e)=>e));if(o.length===0)return[0,1];const[h,p]=[X(o,.02),X(o,.98)];return p>h?[h,p]:o[o.length-1]>o[0]?[o[0],o[o.length-1]]:[o[0],o[0]+1]}const et=(t,o=256)=>(V(t,o)??V("viridis",o)).map(h=>h.map(O)),nt=t=>G(t).map(O);function it(t){if(t.key.startsWith("class:"))return t.names.map((a,e)=>nt(e));const o=t.names.map(()=>F),h=new Map(t.names.map((a,e)=>[a,e]));let p=0;for(const{name:a}of I(t,Uint32Array.from({length:t.codes.length},(e,n)=>n)))a!==""&&(o[h.get(a)]=G(p++).map(O));return o}function pt(t,o,h,p){const a=t.column(o),{ids:e}=t;if(e===void 0||a===void 0||a.kind==="id")return;const n=new Uint8Array(3*t.rows),d=(s,l)=>{n[3*s]=l[0],n[3*s+1]=l[1],n[3*s+2]=l[2]};if(a.kind==="text"){const s=it(a);for(let l=0;l<t.rows;++l)d(l,a.codes[l]<0?F:s[a.codes[l]]);return{ids:e,rgb:n}}const c=et(h),[r,b]=p??ot(a),f=c.length/(b-r);for(let s=0;s<t.rows;++s){const l=a.values[s];d(s,l!==l?F:c[Math.min(c.length-1,Math.max(0,Math.floor((l-r)*f)))])}return{ids:e,rgb:n}}const k=(t,o=4)=>Number.isFinite(t)?Math.abs(t)>=1e6||t!==0&&Math.abs(t)<.001?t.toExponential(2):String(Number(t.toPrecision(o))):"–",E=300,N=150,m={left:46,right:10,top:8,bottom:30},g=E-m.left-m.right,x=N-m.top-m.bottom,L=48,z=24,U=t=>`rgb(${t.join(", ")})`,$=(t,o,h,p="middle")=>{const a=u("text",{x:t,y:o,class:"ob-tick","text-anchor":p});return a.textContent=h,a},_=(t,o=N)=>u("svg",{viewBox:`0 0 ${E} ${o}`,class:"ob-plot",role:"img","aria-label":t});function J(t,o,h){const p=e=>m.left+(e-o.lo)/(o.hi-o.lo||1)*g,a=e=>m.top+(1-(e-h.lo)/(h.hi-h.lo||1))*x;for(const e of D(h.lo,h.hi,3))t.append(u("line",{x1:m.left,x2:m.left+g,y1:a(e),y2:a(e),class:"ob-grid"}),$(m.left-4,a(e)+3,k(e,3),"end"));for(const e of D(o.lo,o.hi,4))t.append($(p(e),m.top+x+13,k(e,3)));t.append(u("line",{x1:m.left,x2:m.left+g,y1:m.top+x,y2:m.top+x,class:"ob-axis"}),$(m.left+g,N-4,o.title,"end")),h.title&&t.append($(m.left,N-4,h.title,"start"))}function K(t,o,h){const p=u("rect",{x:m.left,y:m.top,width:g,height:x,fill:"transparent",class:"ob-hit"}),a=u("rect",{class:"ob-drag",visibility:"hidden"});t.append(p,a);let e;const n=d=>{const c=t.getBoundingClientRect(),r=b=>Math.min(1,Math.max(0,b));return[r(((d.clientX-c.left)/c.width*E-m.left)/g),r(1-((d.clientY-c.top)/c.height*N-m.top)/x)]};p.addEventListener("pointerdown",d=>{e=n(d),p.setPointerCapture?.(d.pointerId)}),p.addEventListener("pointermove",d=>{if(e===void 0)return;const c=n(d),[r,b]=[Math.min(e[0],c[0]),Math.max(e[0],c[0])],[f,s]=o?[Math.min(e[1],c[1]),Math.max(e[1],c[1])]:[0,1];for(const[l,i]of Object.entries({x:m.left+r*g,width:(b-r)*g,y:m.top+(1-s)*x,height:(s-f)*x,visibility:"visible"}))a.setAttribute(l,String(i))}),p.addEventListener("pointerup",d=>{if(e===void 0)return;const[c,r]=[e,n(d)];e=void 0,a.setAttribute("visibility","hidden"),!(Math.abs(c[0]-r[0])*g<3&&(!o||Math.abs(c[1]-r[1])*x<3))&&h([Math.min(c[0],r[0]),Math.max(c[0],r[0])],[Math.min(c[1],r[1]),Math.max(c[1],r[1])])})}function ct(t,o,h,p,a,e){const n=P(t,o,L),d=P(t,h,L,[n.lo,n.hi]),c=Math.max(1,...n.counts),r=_(`How many objects have each ${t.title}`);J(r,{lo:n.lo,hi:n.hi,title:t.title},{lo:0,hi:c,title:""});const b=g/L,f=(s,l,i,y)=>{if(s===0)return;const w=Math.max(1,s/c*x);r.append(u("rect",{x:m.left+l*b,y:m.top+x-w,width:Math.max(.5,b-.6),height:w,class:i,...y?{style:`fill: ${y}`}:{}}))};if(n.counts.forEach((s,l)=>{f(s,l,"ob-all"),f(d.counts[l],l,"ob-found",e&&U(e(n.lo+(l+.5)/L*(n.hi-n.lo))))}),p!==void 0){const s=l=>m.left+Math.min(1,Math.max(0,(l-n.lo)/(n.hi-n.lo||1)))*g;r.append(u("rect",{x:s(p[0]),y:m.top,width:Math.max(1,s(p[1])-s(p[0])),height:x,class:"ob-kept"}))}return K(r,!1,([s,l])=>a([n.lo+s*(n.hi-n.lo),n.lo+l*(n.hi-n.lo)])),v("div",{},r)}function ht(t,o,h,p,a,e){const n=I(t,o),d=new Map(I(t,h).map(r=>[r.name,r.count])),c=Math.max(1,n[0]?.count??1);return v("div",{class:"ob-names"},...n.slice(0,z).map(({name:r,count:b})=>{const f=d.get(r)??0;return v("button",{type:"button",class:"ob-name","aria-pressed":String(p.includes(r)),title:p.includes(r)?"Let go of it":"Show only these",onclick:()=>a(r)},v("span",{class:"ob-name-text"},r||"(none)"),v("span",{class:"ob-name-bar"},v("span",{class:"ob-all",style:`width: ${100*b/c}%`}),v("span",{class:"ob-found",style:`width: ${100*f/c}%${e?`; background: ${U(e(r))}`:""}`})),v("span",{class:"ob-name-count"},f===b?String(b):`${f} of ${b}`))}),n.length>z?v("p",{class:"hint"},`The ${z} commonest of ${n.length}: a query finds the others.`):null)}function dt(t,o,h,p,a,e){const[n,d]=[P(t,h,1),P(o,h,1)],c=_(`${o.title} against ${t.title}`);J(c,{...n,title:t.title},{...d,title:`${o.title} ↑`});const r=v("canvas",{class:"ob-points",width:2*g,height:2*x,"aria-hidden":"true"}),b=r.getContext?.("2d");if(b){const f=b.createImageData(2*g,2*x),s=(y,w,T,q)=>{for(let M=0;M<y.length;++M){const S=y[M],[H,W]=[t.values[S],o.values[S]];if(!Number.isFinite(H)||!Number.isFinite(W))continue;const Y=Math.round((H-n.lo)/(n.hi-n.lo||1)*(2*g-1)),R=Math.round((1-(W-d.lo)/(d.hi-d.lo||1))*(2*x-1)),Q=T(S);for(let C=0;C<w;++C)for(let j=0;j<w;++j){const B=4*((R+C)*2*g+Y+j);if(!(Y+j>=2*g||R+C>=2*x)){for(let A=0;A<3;++A)f.data[B+A]=Q[A];f.data[B+3]=Math.min(255,f.data[B+3]+q)}}}},l=p.length>2e4?1:p.length>2e3?2:4,i=p.length>2e5?40:p.length>2e4?110:220;h.length>p.length&&s(h,l,()=>[128,128,128],i/3),s(p,l,e??(()=>[160,160,160]),i),b.putImageData(f,0,0)}return K(c,!0,(f,s)=>{const l=(i,y)=>[i.lo+y[0]*(i.hi-i.lo),i.lo+y[1]*(i.hi-i.lo)];a(l(n,f),l(d,s))}),v("div",{class:"ob-scatter"},r,c)}function mt(t,o,h,p){const a=tt(t,o,h,z).filter(i=>i.count>0);if(a.length===0)return v("p",{class:"hint"},"No object has both.");const e=Math.min(...a.map(i=>i.min)),n=Math.max(...a.map(i=>i.max)),d=18,c=96,r=a.length*d+m.bottom,b=_(`${t.title} for each ${o.title}`,r),f=E-c-m.right,s=i=>c+(i-e)/(n-e||1)*f;for(const i of D(e,n,4))b.append(u("line",{x1:s(i),x2:s(i),y1:0,y2:a.length*d,class:"ob-grid"}),$(s(i),a.length*d+13,k(i,3)));a.forEach((i,y)=>{const w=y*d+d/2,T=`${i.name||"(none)"}: ${i.count} objects, median ${k(i.median)}, middle half ${k(i.q1)} to ${k(i.q3)}, all ${k(i.min)} to ${k(i.max)}`,q=u("title");q.textContent=T;const M=i.name||"(none)",S=u("g",{});S.append(q,u("rect",{x:0,y:w-d/2,width:E,height:d,fill:"transparent"}),$(c-6,w+3,M.length>15?`${M.slice(0,14)}…`:M,"end"),u("line",{x1:s(i.min),x2:s(i.max),y1:w,y2:w,class:"ob-whisker"}),u("rect",{x:s(i.q1),y:w-5,width:Math.max(1,s(i.q3)-s(i.q1)),height:10,class:"ob-box",...p?{style:`fill: ${U(p(i.name))}`}:{}}),u("line",{x1:s(i.median),x2:s(i.median),y1:w-6,y2:w+6,class:"ob-median"})),b.append(S)}),b.append($(E-m.right,r-4,t.title,"end"));const l=I(o,h).length;return v("div",{},b,l>a.length?v("p",{class:"hint"},`The ${a.length} commonest of ${l}.`):null)}const bt=t=>t.columns.filter(o=>o.kind==="number"),ft=t=>t.columns.filter(o=>o.kind==="text"),gt=`
.ob { display: flex; flex-direction: column; gap: var(--sp-3); height: 100%; min-height: 0; }
.ob-bar select { height: 24px; width: auto; max-width: 220px; }
.ob-bar .ob-search { flex: 1 1 220px; min-width: 150px; max-width: 460px; height: 24px; }
.ob-count { font: var(--fs-caption) var(--mono); white-space: nowrap; }
.ob-measure { display: flex; flex-wrap: wrap; align-items: end; gap: var(--sp-3) 14px; padding-bottom: var(--sp-3); border-bottom: 1px solid var(--line); }
.ob-measure .field { min-width: 180px; }
.ob-measure .hint { flex-basis: 100%; order: 1; margin: 0; }
.ob-classes { display: grid; gap: var(--sp-2); padding-bottom: var(--sp-3); border-bottom: 1px solid var(--line); }
.ob-classes .hint { margin: 0; }
.ob-classes .row { flex-wrap: wrap; }
.ob-class { display: inline-flex; align-items: center; gap: var(--sp-1); }
.ob-class .text-input { width: 110px; height: 24px; }
.ob-swatch { width: 10px; height: 10px; flex: none; }
.ob-learnt { display: flex; flex-wrap: wrap; gap: var(--sp-1) 14px; max-height: 120px; overflow: auto; }
.ob-rows .ob-give { padding: 0; }
.ob-rows .ob-give button { width: 100%; height: 100%; padding: 0 var(--sp-2); border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.ob-rows .ob-give button:hover { background: var(--hover); }
.ob-body { display: grid; grid-template-columns: minmax(0, 1fr) 560px; gap: 10px; flex: 1; min-height: 0; }
.ob-rows { overflow: auto; min-height: 0; }
.ob-rows:focus-visible { outline: 1px solid var(--text); outline-offset: -1px; }
.ob-rows table { border-collapse: collapse; table-layout: fixed; font-size: var(--fs-body); }
.ob-rows th { position: sticky; top: 0; z-index: 1; background: var(--ink-2); color: var(--faint); font-weight: 500; text-align: left; padding: 0 var(--sp-2); height: 24px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; user-select: none; }
.ob-rows th:hover { color: var(--text); }
.ob-rows th svg { width: 12px; height: 12px; vertical-align: -2px; }
.ob-rows td { padding: 0 var(--sp-2); height: 21px; border-top: 1px solid var(--line); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ob-rows .num { text-align: right; font-family: var(--mono); font-size: var(--fs-caption); }
.ob-rows tr.ob-space td { padding: 0; border: 0; }
.ob-rows tr[data-row] { cursor: pointer; }
.ob-rows tr[data-row]:hover td { background: var(--hover); }
.ob-rows tr.ob-current { outline: 1px solid var(--text); outline-offset: -1px; }
.ob-side { overflow: auto; min-height: 0; border-left: 1px solid var(--line); padding-left: 10px; display: grid; grid-template-columns: 220px minmax(0, 1fr); gap: 14px; align-content: start; }
.ob-side div:has(> .field, > .ob-kepts) { display: grid; gap: var(--sp-3); align-content: start; min-width: 0; }
.ob-side .ob-pair { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: var(--sp-2); }
.ob-map { height: 8px; border: 1px solid var(--line); box-sizing: border-box; background-origin: border-box; }
.ob-ends { display: flex; justify-content: space-between; font: var(--fs-caption) var(--mono); color: var(--muted); }
.ob-kepts { display: flex; flex-wrap: wrap; gap: var(--sp-2); }
.ob-kepts:empty { display: none; }
.ob-plot { width: 100%; height: auto; display: block; touch-action: none; }
.ob-grid { stroke: var(--line); stroke-width: 1; }
.ob-axis { stroke: var(--line-strong); stroke-width: 1; }
.ob-tick { fill: var(--faint); font: var(--fs-caption) var(--mono); }
.ob-all { fill: var(--line-strong); background: var(--line-strong); }
.ob-found { fill: var(--select); background: var(--select); }
.ob-kept { fill: none; stroke: var(--text); stroke-width: 1; pointer-events: none; }
.ob-hit { cursor: crosshair; }
.ob-drag { fill: var(--hover); stroke: var(--text); stroke-width: 1; pointer-events: none; }
.ob-scatter { position: relative; }
.ob-scatter .ob-points { position: absolute; left: ${4600/300}%; top: ${800/150}%; width: ${24400/300}%; height: ${11200/150}%; }
.ob-scatter .ob-plot { position: relative; }
.ob-names { display: grid; }
.ob-name { display: grid; grid-template-columns: minmax(0, 1fr) 90px auto; gap: var(--sp-2); align-items: center; height: 21px; padding: 0 var(--sp-1); border: 0; background: none; color: var(--text); font: var(--fs-body) var(--ui); text-align: left; cursor: pointer; }
.ob-name:hover { background: var(--hover); }
.ob-name[aria-pressed="true"] { outline: 1px solid var(--text); outline-offset: -1px; }
.ob-name-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ob-name-bar { position: relative; height: 8px; }
.ob-name-bar > span { position: absolute; inset: 0 auto 0 0; }
.ob-name-count { font: var(--fs-caption) var(--mono); color: var(--muted); min-width: 4ch; text-align: right; }
.ob-box { fill: var(--select); }
.ob-whisker { stroke: var(--muted); stroke-width: 1; }
.ob-median { stroke: var(--ink-2); stroke-width: 2; }
@media (max-width: 1300px) { .ob-body { grid-template-columns: minmax(0, 1fr) 300px; } .ob-side { grid-template-columns: minmax(0, 1fr); } }
@media (max-width: 900px) { .ob-body { grid-template-columns: minmax(0, 1fr); } .ob-side { border-left: 0; padding-left: 0; } }
`;export{F as N,gt as S,ct as a,mt as b,pt as c,ht as d,ot as e,k as f,it as g,nt as h,et as m,bt as n,dt as s,ft as t};
