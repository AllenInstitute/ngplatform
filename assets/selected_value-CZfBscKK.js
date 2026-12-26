function n(t){let e=t?.value;if(typeof e=="object"&&e!==null&&(e=e.value??e.key),typeof e=="string"&&/^\d+$/.test(e)||typeof e=="number"&&Number.isInteger(e)&&e>=0)return BigInt(e)}export{n as l};
