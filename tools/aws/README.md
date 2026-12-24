# The AWS sign-in: setting up and inviting

ngplatform reads private S3 data a folder at a time. The data's owner
invites people by email to folders of a bucket; each person signs in to
the project's Amazon Cognito user pool and gets keys, from a small key
service, that read only the folders they are invited to. The user guide's
[Signing in](../../docs/guide/signing-in.md#aws) says what people see; the
plan is `plans/aws-sign-in.md`.

Everything here runs with the AWS account's own sign-in (`aws login`), the
AWS CLI v2 and Python 3. Nothing else is needed.

## What gets made

One CloudFormation stack (`sign-in.yaml`, default name `ngplatform-sign-in`):

| Part | What it does |
|---|---|
| Cognito user pool | Invite-only accounts (no self sign-up), email as the user name, MFA optional. |
| Its sign-in domain | Cognito's sign-in page, `https://<prefix>.auth.<region>.amazoncognito.com`. |
| App client | Public (no secret); authorisation code with PKCE; return addresses: the live site, `/dev/`, `localhost:5173` and `localhost:4173`. ID tokens last an hour, refresh tokens 30 days. |
| Client for your servers | Only with `SERVER_RETURN_URLS`: see [Servers of your own](#servers-of-your-own). |
| Invitations table | DynamoDB: one row per (email, folder). |
| Key service | An HTTP API whose JWT authoriser checks the Cognito ID token before anything runs, and one Lambda function (`key_service.py`): `GET /folders`, `POST /keys`. |
| Reader role | May read and list under the bucket's `private/` folder only. Each set of keys is narrowed further, by a session policy, to one invited folder. |
| Function role | May read the invitations table and assume the reader role. |

The bucket itself is not part of the stack. In `zarr-vectors-test-aws`,
`public/` is served by CloudFront (its origin path is `/public`, and its
bucket policy reads `public/*` only) and `private/` is read only with keys
from the key service.

## Setting up

```
tools/aws/setup.sh
```

Settings, as environment variables: `STACK` (`ngplatform-sign-in`),
`AWS_REGION` (`eu-north-1`), `BUCKET` (`zarr-vectors-test-aws`),
`PRIVATE_PREFIX` (`private/`), `DOMAIN_PREFIX` (`ngplatform-sign-in`; must be
unused in the region). It prints the five `VITE_AWS_*` settings the site
needs: put them in `.env.local`, or set them as the repository's variables
for the deploy workflow. Running it again updates the stack in place
(`key_service.py` is put into the template; it must stay under 4,096
characters).

The bucket needs CORS for the app's addresses (GET and HEAD, `Range`
allowed, `Content-Range`, `Content-Length`, `Accept-Ranges` and `ETag`
exposed). The app signs each request in its query string, so a browser
sends no CORS preflight for a single-range read.

## Inviting

```
tools/aws/invite.py add alice@lab.org s3://zarr-vectors-test-aws/private/datasetA/
tools/aws/invite.py add alice@lab.org s3://zarr-vectors-test-aws/private/datasetB/
tools/aws/invite.py list                       # everyone
tools/aws/invite.py list alice@lab.org         # one person
tools/aws/invite.py list s3://zarr-vectors-test-aws/private/datasetA/
tools/aws/invite.py remove alice@lab.org s3://zarr-vectors-test-aws/private/datasetA/
tools/aws/invite.py remove-person alice@lab.org
```

- `add` creates the person's account if there is none (Cognito emails a
  temporary password, changed at the first sign-in), and writes the
  invitation. An invitation is to a folder and everything under it; a
  folder ends in `/`, so `datasetA/` never covers `datasetA2/`. The folder
  must be under `private/`: the reader role reads nothing else.
- `remove` stops new keys for that folder at once; keys already given last
  until they expire (at most an hour).
- `remove-person` takes back every invitation, disables the account and
  signs it out everywhere.
- `--test-user` (with `add`) sends no email and sets a random password,
  saved in `~/.config/ngplatform/aws-test-users.json` (readable by you
  only), for `check_sign_in.py`.

Cognito's own email sender sends at most 50 emails a day; more needs
Amazon SES.

## Servers of your own

People can sign in to servers you run, such as a proofreading server
(`zvtools proofread serve`), with the same account. Name the address each one
is returned to:

```
SERVER_RETURN_URLS=https://proofread.lab.org/login/return,http://localhost:8767/login/return tools/aws/setup.sh
```

It prints the `--sign-in` options to start the server with. The list is kept
the next time you run it without the setting; `none` removes it.

These servers have an app client of their own. The key service does not take
its tokens, so a server cannot read anybody's private folders. The app never
sends its own AWS sign-in to a server.

`invite.py account alice@lab.org` makes an account without a folder. Who may use
a server is in the server's own list of people. `remove-person` does not reach
that list: take the person off there too, or a sign-in they have on the server
goes on until it ends (24 hours, unless the server says otherwise).

## Checking

```
tools/aws/invite.py add test-a@example.com s3://zarr-vectors-test-aws/private/A/ --test-user
tools/aws/invite.py add test-b@example.com s3://zarr-vectors-test-aws/private/B/ --test-user
tools/aws/check_sign_in.py test-a@example.com test-b@example.com
```

Against the real project, never in CI. It checks that each user's keys
read and list their own folder only, that a missing object in it is a 404,
that missing, made-up and access tokens are refused before the function
runs, that a removed invitation gives no keys, and that CloudFront serves
`public/` and refuses `private/`. It needs `private/A/` to hold the I80
tracts and `private/B/test.txt` to say `test B`.

## Costs

At this scale, inside the free allowances: Cognito's first 10,000 monthly
active users, and one key-service call per person, invited folder and hour.
Private data is read from S3 directly, not through CloudFront: $0.09 per GB
out to the internet and $0.004 per 10,000 reads, in eu-north-1.

## Removing it

```
aws cloudformation delete-stack --stack-name ngplatform-sign-in
```

This deletes the user pool (every account) and the invitations, not the
bucket or its data.
