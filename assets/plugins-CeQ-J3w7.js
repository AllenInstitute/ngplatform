function i(e,t={}){return JSON.stringify(t.revalidate?{plugins:e,revalidate:!0}:{plugins:e})}function n(e){const t=e.fetch.bind(e);e.fetch=(a,r)=>t(a,{cache:"no-cache",...r})}export{n as r,i as w};
