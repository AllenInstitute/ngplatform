/**
 * @license
 * Copyright 2026 Google Inc.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */function a(r,o=i()){let t=r.trim();if(t.startsWith("zarr-vectors://"))t=t.slice(15);else if(t.includes("|zarr-vectors:"))t=t.split("|zarr-vectors:")[0];else if(!/\.zarrvectors\/?$/.test(t))return;if(t.includes("|"))return;const e=t.match(/^gs:\/\/([^/]+)\/(.*)$/);e&&(t=`https://storage.googleapis.com/${e[1]}/${e[2]}`);const s=t.match(/^s3(\+aws)?:\/\/([^/]+)\/(.*)$/);if(s&&(t=s[1]?`${o}s3-aws/${s[2]}/${s[3]}`:`https://${s[2]}.s3.amazonaws.com/${s[3]}`),!!/^https?:\/\//.test(t))return t.endsWith("/")?t:t+"/"}function i(){const r=globalThis.location?.href;return r===void 0?"/":new URL(".",r).href}export{a as s};
