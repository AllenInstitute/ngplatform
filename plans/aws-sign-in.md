# AWS sign-in: plan

*Written 2026-12-03. Line references are to `origin/main` at `2c29997`.*

ngplatform reads public S3 data today (`s3://` becomes an anonymous request to
`https://<bucket>.s3.amazonaws.com/`, `neuroglancer/src/kvstore/s3/common.ts:121`) and nothing else from
AWS: there is no request signing anywhere, so a private bucket cannot be read. This plan adds a sign-in that
reads private S3 data a folder at a time, built the way `gs+google://` reads private Google Cloud Storage.

## Status (2026-12-04)

Steps 0 to 5 are built and checked, uncommitted. Checked in Chromium against the real project, from a local
build of the site (`vite preview`, `localhost:4173`):

- **Signing in**: the AWS card's Sign in (and the status line's) opens Cognito's page; the code comes back
  through `aws-signed-in.html`; the card lists the invited folder. A reload reads again with no window.
  Sign out: data waits, naming the AWS sign-in. A refresh token revoked in AWS: **Expired**, Sign in again.
- **Reading**: a private OME-Zarr (`private/A/test/sphere.ome.zarr`, 2-D and 3-D) and the private I80 tracts
  render. I80 reads exactly as from the public Cloud Storage copy (940 reads, 4 missing, the same messages):
  link arrays are listed (a worker-safe S3 listing; Neuroglancer's uses DOMParser, which workers lack). The
  `label_id` warning at levels 3 and 4 is the same from Cloud Storage: not AWS's.
- **Folders**: Open, Up and Add in the AWS card; the added dataset renders, its drop-down says AWS.
- **Not invited**: a link to `private/B/` as A fails the layer with "test-a@example.com is not invited to read
  s3://…/private/B/…".
- **Service worker** (`<app>/s3-aws/`): 200, 206 for a range, 404 missing, a listing, 403 for B.
- Not checked live: renewal after an hour (unit-tested), Firefox's sign-in window, a filtered view of
  private data (its address mapping is unit-tested; the route it uses is checked above).

## Decisions

| | Decision |
|---|---|
| Who signs in | Invite-only accounts in an Amazon Cognito user pool. Self sign-up is off. A "Continue with Google" button may come later (see Open questions). Decided 2026-12-03. |
| First version | Private **reads** only: OME-Zarr and other Neuroglancer formats, the Zarr Vectors plugin, and filtered views. Saving edits to S3 is the next plan, on the same sign-in. Decided 2026-12-03. |
| Access | **Per folder**: a person is invited to one or more folders of a bucket (a dataset, or a folder of datasets) and reads only those. Decided 2026-12-03, replacing "everyone invited reads the whole bucket". |
| How per-folder access is given | A small key service (below) hands out one-hour keys limited to one invited folder. Proposed 2026-12-03; the alternative considered is under "Not chosen". |
| No AWS SDK in the app | Signing (AWS Signature Version 4) and the calls to Cognito and the key service are a few HTTPS requests and WebCrypto HMAC-SHA256; the SDK would cost far more of the bundle budget than the ~300 lines they need. |
| Region | eu-north-1: the AWS project is fixed to it. |
| Where private data lives | **One bucket, two folders**: `zarr-vectors-test-aws/public/` (served by CloudFront, whose origin path becomes `/public`, so its addresses do not change and it cannot reach anything else) and `zarr-vectors-test-aws/private/` (read only with keys from the key service; invitations are to its sub-folders). The same I80 store goes in both, to compare the two ways of reading it. Decided 2026-12-04. |

## How it works

```
Settings › Sign-in › AWS: Sign in
  └─ window: Cognito's sign-in page (authorisation code + PKCE, scopes openid email)
       └─ returns to <app>/aws-signed-in.html, which posts the code to the app (origin checked) and closes
  └─ app: code → ID token (1 h) + refresh token (Cognito's token endpoint)
  └─ app: GET /folders with the ID token → the folders this person is invited to (shown in the AWS card)

A layer whose source is s3+aws://bucket/datasetA/x.zarr
  └─ app: POST /keys {bucket, folder: "datasetA/x.zarr/…"} with the ID token
       └─ key service: is this email invited to a folder covering it? (longest covering folder wins)
            └─ yes: one-hour keys that may read only s3://bucket/datasetA/   no: 403, named in the status line
  └─ Neuroglancer's S3 store, with a fetch that signs each request with those keys
       └─ https://bucket.s3.eu-north-1.amazonaws.com/datasetA/x.zarr/…?X-Amz-Algorithm=…&X-Amz-Signature=…
```

- **Keys per invited folder.** The app keeps one set of keys for each invited folder it is reading, so two
  datasets from different invitations open side by side. The credentials provider is already asked with a
  bucket and folder (`src/engine/google_gcs.ts:30-34`); it answers with the keys of the invited folder that
  covers it.
- **The key service** checks the ID token (an API Gateway JWT authoriser for the user pool, so the function
  never sees an unchecked request), looks up the person's email in the invitations table, and calls
  `sts:AssumeRole` on one reader role with a session policy that allows only:
  - `s3:GetObject` on `arn:aws:s3:::<bucket>/<folder>*`;
  - `s3:ListBucket` on the bucket where `s3:prefix` starts with `<folder>`.

  Keys can never read more than both the reader role and that session policy allow, so a fault in the app
  cannot widen them. Listing inside the folder also makes a missing chunk a 404, not a 403.
- **Signing in the query string, not in headers.** A request carrying `Authorization`, `x-amz-date` and
  `x-amz-security-token` headers makes the browser send a CORS preflight (`OPTIONS`) before it. A URL signed in
  its query string sends only `Range`, which should need none. Measured 2026-12-04 (Chromium 159, from
  `localhost` to the private bucket): a single `bytes=a-b` range is read with no preflight (206); a two-range
  request did get one, so the measurement sees preflights. Firefox 159 read it too (206), but Playwright
  showed no preflight even for the two-range control, so Firefox is not settled. Neuroglancer only sends
  single ranges.
- **Stable URLs.** Requests signed within the same few minutes share one signing time, so the same chunk has
  the same URL within that window, and the browser's cache and any preflight cache can reuse it. The URL's
  expiry is longer than the window.
- **Renewal.** Keys last an hour. Before they expire the app asks the key service again with a fresh ID token
  from the refresh token, with no window. When the refresh token expires or is revoked, the AWS sign-in shows
  **Expired** with **Sign in again**, and data waits for it, as an expired Google account does today
  (`docs/guide/signing-in.md:67-74`).
- **Taking an invitation back.** Removing it stops new keys at once; keys already handed out still work until
  they expire, at most an hour later (or 15 minutes, if the key lifetime is set to AWS's minimum).
- **403s.** S3's `ExpiredToken` or `InvalidToken` gets new keys and tries again; any other 403 is final, and
  the status line says this account is not invited to that folder.
- **The service worker.** The Zarr Vectors plugin and filtered views read through `fetch`, not through
  Neuroglancer's stores. A route `<app>/s3-aws/<bucket>/<key>` in `src/sw.ts` signs those requests, with keys
  the page gives the worker per invited folder (as `google-tokens` does), asked for again when it restarts.
- **Listing for Zarr Vectors.** Signed `ListObjectsV2` requests inside the folder let the plugin find link
  arrays, vertex attributes and object attributes, which it cannot do through CloudFront (tested on I80,
  2026-12-03: `label_id` and the segment properties were missing).

## Inviting people

A command, `tools/aws/invite.py`, run with the bucket owner's AWS sign-in:

```
invite.py add alice@lab.org s3://<bucket>/datasetA/    # invite; emails a temporary password if new
invite.py add alice@lab.org s3://<bucket>/datasetB/    # a second folder for the same person
invite.py list [email | s3://<bucket>/folder/]         # who reads what
invite.py remove alice@lab.org s3://<bucket>/datasetA/
invite.py remove-person alice@lab.org                  # every invitation, and disable the account
```

`add` creates the Cognito user if there is none (Cognito emails the invitation) and writes the invitation;
an invitation is to a folder and everything under it. A folder must end in `/`, so `datasetA/` never covers
`datasetA2/`. An owner's page in the app (invite from Settings) can come later, on the same table.

## What the AWS project needs

All in eu-north-1, one CloudFormation stack (`tools/aws/sign-in.yaml`, deployed by `tools/aws/setup.sh`) so it can be rebuilt
or removed whole.

| Part | Settings |
|---|---|
| User pool | Self sign-up off; users created by `invite.py` with an emailed temporary password. Email as the user name. MFA optional (authenticator app). |
| Its sign-in page | Cognito's managed login on a Cognito domain (`<prefix>.auth.eu-north-1.amazoncognito.com`). |
| App client | Public (no secret); authorisation code with PKCE only; scopes `openid email`. Return addresses: `https://alleninstitute.github.io/ngplatform/aws-signed-in.html`, the same under `/ngplatform/dev/`, and `http://localhost:5173/…` and `http://localhost:4173/…`. ID token 60 min; refresh token 30 days (see Open questions). |
| Invitations table | DynamoDB, on-demand: email (lower case) and folder (`s3://bucket/path/`), with who invited and when. |
| Key service | API Gateway HTTP API with a JWT authoriser for the user pool's app client; one Lambda function (Python, ~100 lines): `GET /folders` and `POST /keys`. CORS for the app's addresses only. |
| Reader role | Assumable only by the key service's function role. Allows `s3:GetObject` and `s3:ListBucket` on the private bucket(s), and nothing else; each set of keys is narrowed further by its session policy. |
| Function role | May read the invitations table and assume the reader role; nothing else. |
| Bucket CORS | GET and HEAD from the app's addresses; `Range` allowed; `Content-Range`, `Content-Length`, `Accept-Ranges` and `ETag` exposed (as `zarr-vectors-test-aws` has now). |

No identity pool: the key service takes its place, because an identity pool gives one role per sign-in and
cannot narrow it to the folders a person was invited to.

**The private data must not be readable through CloudFront.** The CloudFront distribution made on
2026-12-03 (`EPGRG6AL2D10G`) may read every object in `zarr-vectors-test-aws`. Step 0 narrows it to `public/`
twice over: its origin path becomes `/public`, and the bucket policy lets it read `public/*` only (and list
only under `public/`, if a missing object then still reads as a 404, which step 0 checks).

**Cost.** Cognito's user pool is free up to 10,000 active users a month on its lowest tier. The key service
is one call per invited folder per person per hour: well inside the free allowances of Lambda, API Gateway and
DynamoDB at this scale. Private data is read from S3 directly, not cached by CloudFront: $0.09 per GB out to
the internet and $0.004 per 10,000 reads, in eu-north-1.

## Changes in ngplatform

| Where | What |
|---|---|
| `src/engine/aws_s3.ts` (new) | The `s3+aws` scheme: Neuroglancer's `ReadableS3KvStore` (its constructor takes a `fetch`, `common.ts:45-50`) with a fetch that signs in the query string; registered on the main thread and in `src/engine/workers/chunk_worker.ts`, as `google_gcs.ts` is. The SigV4 signer lives here, checked against AWS's published test cases. |
| `src/engine/aws_credentials.ts` (new) | The credentials provider the workers ask (by bucket and folder), keys kept per invited folder, the 403 handling above. |
| `src/platform/aws_auth.ts` (new) | Sign-in window, PKCE, token exchange, renewal, sign-out (Cognito's revoke endpoint), the calls to the key service, the state the panel shows. |
| `aws-signed-in.html` (new) | The page Cognito returns to; a build entry beside `index.html` and `neuroglancer.html` (`vite.config.ts:279`), with its script in a file so the Content Security Policy holds. |
| `src/sdk/types.ts:1075` | A sign-in's `storage` gains `"s3"`. |
| `src/core/source_auth.ts` | **None (public)** and **AWS** for `s3://` sources (`s3://b/p` ↔ `s3+aws://b/p`). |
| `src/core/sign_in_rules.ts` | Rules for `s3://bucket/` and `s3://bucket/folder/` addresses. |
| `src/ui/panels/auth.ts` | An **AWS** card: signed in as, until when, the folders this person is invited to (each with **Open**), Sign in, Sign out, Check; and an **AWS sign-in setup** card for the settings below. |
| `src/sw.ts` | The `<app>/s3-aws/` route and the `aws-keys` messages. |
| `plugins/zarr-vectors/src/source_url.ts` | `s3://` (to the public https address) and `s3+aws://` (to the service worker route). |
| `plugins/zarr-vectors/src/http_listing.ts` | S3's `ListObjectsV2` answer, beside Google's JSON and HTML directory pages. |
| `src/platform/csp.ts` | Probably nothing: `connect-src https:` already covers S3, Cognito and the key service, and the sign-in is a window, not a frame. Checked in step 2. |
| Docs | `docs/guide/signing-in.md` (the AWS sign-in, invitations, rules for `s3://`, setting up the AWS project), `docs/dev/security.md` (where the refresh token and keys are kept, and the risk left), `docs/guide/data.md` (private S3 data). |

**Settings the site needs** (none is a secret), built in with `VITE_AWS_REGION`, `VITE_AWS_USER_POOL_ID`,
`VITE_AWS_CLIENT_ID`, `VITE_AWS_COGNITO_DOMAIN` and `VITE_AWS_KEY_SERVICE_URL`, and replaceable in this
browser in the setup card, as the Google client ID is (`docs/guide/signing-in.md:209-223`).

## Steps

Each step ends with checks that pass before the next starts. No full test suites: the tests of the files
changed, plus the checks named.

### Step 0: the AWS project and the key service (one day)

1. The bucket: copy I80 to `public/` and `private/`; CloudFront's origin path `/public`; its bucket policy
   narrowed to `public/`.
2. `tools/aws/setup.sh`: user pool, domain, app client, invitations table, reader and function roles, the
   function and its HTTP API. `tools/aws/invite.py`.
3. Confirm the AWS project allows it: the project's managed policies cover IAM, Cognito, Lambda and API
   Gateway, and creating a role may be refused.
4. Two test users: one invited to folder A, one to folder B. From a small test page on `localhost`: sign in,
   get keys, read with a URL signed in its query string.

**Checks**:
- user A gets keys for A and a 403 for B, and A's keys read nothing in B or elsewhere in the bucket;
- a request with no token, or with an expired one, is refused before the function runs;
- a private object reads with a 206 for a `Range` request;
- a missing object inside A is a 404;
- whether Chrome and Firefox send a preflight (written into this plan);
- after `invite.py remove`, no new keys are given;
- the same object through CloudFront is refused.

**Done 2026-12-04.** Stack `ngplatform-sign-in` deployed (the project allowed IAM roles, Cognito, Lambda and
API Gateway); I80 copied to `public/` and `private/A/`, a test file in `private/B/`; CloudFront's origin path is
`/public` and its policy reads `public/*` only. `tools/aws/check_sign_in.py test-a@example.com
test-b@example.com`: 26 checks pass (each user's keys read their folder only, list only inside it, a missing
object in it is a 404; no or wrong token refused before the function; removed invitation gives no keys;
CloudFront serves the old I80 address and refuses `private/`, `public/` and `..` paths). Fix found on the
way: the function now decodes bodies API Gateway passes base64-encoded (no `content-type`).

### Step 1: signing and the `s3+aws://` store

1. The signer, with AWS's Signature Version 4 test cases as unit tests.
2. `aws_s3.ts` and `aws_credentials.ts`, first with keys pasted into Settings › Developer (removed in step 2).

**Checks**: unit tests pass; a private OME-Zarr opens as `zarr://s3+aws://<bucket>/<path>` in the 2-D and
3-D views; a chunk that does not exist reads as missing, not as an error.

### Step 2: signing in

1. `aws_auth.ts`, `aws-signed-in.html`, the AWS card (with the invited folders) and the setup card.
2. Renewal and sign-out.

**Checks**: sign in once and see the invited folders; open one, and data reads; reload and still read with no
window; after an hour, reads go on with no window; two datasets from different invitations open in one scene;
sign out, and reads stop with the status line naming the AWS sign-in; a refresh token revoked in AWS leads to
**Expired**; no Content Security Policy violation (the listener the style audit uses).

### Step 3: rules and the layers' drop-downs

**Checks**: a rule for `s3://<bucket>/` turns a pasted `s3://` source into `s3+aws://` when the layer is
added (one undo takes both back); the drop-down offers **None (public)** and **AWS** for S3 sources; the
link carries `s3+aws://` and never the account; opening someone else's link to a folder you are not invited
to says so, by folder.

### Step 4: the service worker and the Zarr Vectors plugin

**Checks**: a private copy of the I80 tracts renders as in the CloudFront test of 2026-12-03, with `label_id`
found without `#attributes=` and the segment properties present; a filtered view of a private OME-Zarr reads;
after the worker is stopped (DevTools › Application › Stop), reads go on.

### Step 5: documents and a test against AWS

1. The documents in the table above, and `tools/aws/README.md` for setting up and inviting.
2. An end-to-end test against the real bucket, run by hand with the two test users' credentials from the
   environment, never in CI (the smoke test stays offline).

## Not chosen

- **A Cognito identity pool with one group and one role per dataset.** No server code, but a person in
  several groups gets keys for one role at a time, so datasets from two invitations could not be read
  together without the app juggling roles; every dataset needs its own IAM role (1,000 per account by
  default); and inviting means editing groups and roles rather than adding a row.
- **S3 Access Grants**, AWS's own folder-level grants: not offered on this AWS project's plan.
- **One policy listing each person's identity ID per folder**: works only after a person's first sign-in,
  and the policy's size limit caps it at a few hundred invitations.

## Open questions

1. ~~Private data: its own bucket, or a `public/` folder?~~ Decided 2026-12-04: `public/` and `private/`
   folders in `zarr-vectors-test-aws`, for the comparison (see Decisions).
2. **How long a sign-in lasts.** The refresh token is kept in localStorage so every tab and a reload stay signed
   in. Any script on the app's origin (a plugin from a URL, say) could take it and read the invited folders
   until it expires or is revoked. 30 days is convenient; 1 to 7 days is safer; sessionStorage (signed in per
   tab) is safest. Google's access tokens are kept the same way but last an hour.
3. **Key lifetime**: an hour (fewer calls) or 15 minutes (a removed invitation stops sooner).
4. **A "Continue with Google" button.** Cognito creates a user the first time someone signs in through Google;
   with invitations by email this is safe for reading (no invitation, no keys), but it fills the user pool
   with uninvited accounts unless a check before sign-up (a Cognito pre sign-up function) refuses them.
5. **MFA**: optional or required for invited users.
6. **Inviting from the app**: whether owners of a folder should invite from Settings rather than the command.

## After this plan

Saving edits to S3 (segmentation's changed chunks to an edits folder, Zarr Vectors' groups) on the same
sign-in: invitations gain a level (read, or read and save edits), the key service's session policy then also
allows writing to that folder's edits folder only, S3's conditional writes stop two people overwriting each
other unseen, and the original data is never written.
