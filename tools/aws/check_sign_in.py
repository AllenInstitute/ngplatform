#!/usr/bin/env python3
"""Step 0 checks of the AWS sign-in against the real AWS project (never in CI).

    check_sign_in.py A_EMAIL B_EMAIL

A_EMAIL must be invited to s3://<bucket>/private/A/ and B_EMAIL to
s3://<bucket>/private/B/, both made with `invite.py add --test-user` (their
passwords are read from ~/.config/ngplatform/aws-test-users.json).  Run with
the AWS account's own sign-in: it gets the test users' tokens with
ADMIN_USER_PASSWORD_AUTH.  It removes A's invitation for one check and puts
it back.
"""
import datetime
import hashlib
import hmac
import json
import os
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

STACK = os.environ.get("STACK", "ngplatform-sign-in")
REGION = os.environ.get("AWS_REGION", "eu-north-1")
BUCKET = os.environ.get("BUCKET", "zarr-vectors-test-aws")
CLOUDFRONT = os.environ.get("CLOUDFRONT", "https://d10uemn89l871p.cloudfront.net")
PASSWORDS = os.path.expanduser("~/.config/ngplatform/aws-test-users.json")
here = os.path.dirname(os.path.abspath(__file__))
failures = []


def check(name, ok, detail=""):
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  ({detail})" if detail else ""))
    if not ok:
        failures.append(name)


def aws(*args, env=None):
    run = subprocess.run(["aws", "--region", REGION, "--output", "json", *args], capture_output=True, text=True, env=env)
    if run.returncode != 0:
        raise RuntimeError(run.stderr.strip())
    return json.loads(run.stdout) if run.stdout.strip() else None


def http(url, method="GET", headers=None, body=None):
    request = urllib.request.Request(url, method=method, headers=headers or {}, data=body)
    try:
        with urllib.request.urlopen(request, timeout=30) as r:
            return r.status, dict(r.headers), r.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()


def tokens(pool, client, email):
    password = json.load(open(PASSWORDS))[email]
    answer = aws("cognito-idp", "admin-initiate-auth", "--user-pool-id", pool, "--client-id", client,
                 "--auth-flow", "ADMIN_USER_PASSWORD_AUTH", "--auth-parameters", f"USERNAME={email},PASSWORD={password}")
    return answer["AuthenticationResult"]


def presign(url, keys, when):
    """The app's signing (src/engine/aws_sigv4.ts), in Python: query string, host only, at `when`."""
    enc = lambda s: urllib.parse.quote(s, safe="-_.~")
    u = urllib.parse.urlsplit(url)
    date = when.strftime("%Y%m%dT%H%M%SZ")
    scope = f"{date[:8]}/{keys['region']}/s3/aws4_request"
    params = urllib.parse.parse_qsl(u.query, keep_blank_values=True) + [
        ("X-Amz-Algorithm", "AWS4-HMAC-SHA256"), ("X-Amz-Credential", f"{keys['accessKeyId']}/{scope}"),
        ("X-Amz-Date", date), ("X-Amz-Expires", "900"), ("X-Amz-SignedHeaders", "host"),
        ("X-Amz-Security-Token", keys["sessionToken"])]
    query = "&".join(f"{k}={v}" for k, v in sorted((enc(k), enc(v)) for k, v in params))
    path = urllib.parse.quote(urllib.parse.unquote(u.path), safe="/-_.~")
    canonical = "\n".join(["GET", path, query, f"host:{u.netloc}", "", "host", "UNSIGNED-PAYLOAD"])
    to_sign = "\n".join(["AWS4-HMAC-SHA256", date, scope, hashlib.sha256(canonical.encode()).hexdigest()])
    key = ("AWS4" + keys["secretAccessKey"]).encode()
    for part in (date[:8], keys["region"], "s3", "aws4_request"):
        key = hmac.new(key, part.encode(), hashlib.sha256).digest()
    signature = hmac.new(key, to_sign.encode(), hashlib.sha256).hexdigest()
    return f"{u.scheme}://{u.netloc}{path}?{query}&X-Amz-Signature={signature}"


def s3_code(body):
    text = body.decode(errors="replace")
    return text.split("<Code>")[1].split("</Code>")[0] if "<Code>" in text else ""


def main():
    a_email, b_email = (e.lower() for e in sys.argv[1:3])
    outputs = {o["OutputKey"]: o["OutputValue"] for o in aws("cloudformation", "describe-stacks", "--stack-name", STACK)["Stacks"][0]["Outputs"]}
    pool, client, service = outputs["UserPoolId"], outputs["ClientId"], outputs["KeyServiceUrl"]
    host = f"https://{BUCKET}.s3.{REGION}.amazonaws.com"
    a_folder, b_folder = f"s3://{BUCKET}/private/A/", f"s3://{BUCKET}/private/B/"

    a = tokens(pool, client, a_email)
    auth = {"authorization": f"Bearer {a['IdToken']}", "content-type": "application/json"}

    def keys_for(path, headers=auth):
        status, _, body = http(f"{service}/keys", "POST", headers, json.dumps({"bucket": BUCKET, "path": path}).encode())
        return status, (json.loads(body) if body else {})

    # The key service.
    status, _, body = http(f"{service}/folders", headers=auth)
    check("A's folders are A's invitation", status == 200 and json.loads(body)["folders"] == [a_folder], body.decode()[:200])
    status, a_keys = keys_for("private/A/APEX_hackathon/sub-I80_tracts.zarrvectors/")
    check("A gets keys for A", status == 200 and a_keys.get("folder") == a_folder, str(status))
    status, _ = keys_for("private/B/")
    check("A is refused keys for B", status == 403, str(status))
    status, _ = keys_for("private/")
    check("A is refused keys for the folder above A", status == 403, str(status))
    status, _, _ = http(f"{service}/folders")
    check("no token: refused before the function", status == 401, str(status))
    status, _, _ = http(f"{service}/folders", headers={"authorization": "Bearer not.a.token"})
    check("a made-up token: refused", status == 401, str(status))
    status, _, _ = http(f"{service}/folders", headers={"authorization": f"Bearer {a['AccessToken']}"})
    check("an access token (no email): refused", status == 401, str(status))
    status, headers, _ = http(f"{service}/folders", "OPTIONS", {"origin": "https://evil.example", "access-control-request-method": "GET", "access-control-request-headers": "authorization"})
    allowed = {k.lower(): v for k, v in headers.items()}.get("access-control-allow-origin")
    check("the key service's CORS does not allow other sites", allowed in (None, ""), f"{status} {allowed}")

    # Reading with A's keys, signed as the app signs (in the query string, at the window's start).
    listing = aws("s3api", "list-objects-v2", "--bucket", BUCKET, "--prefix", "private/A/APEX_hackathon/sub-I80_tracts.zarrvectors/", "--max-items", "40")
    obj = next(o for o in listing["Contents"] if o["Size"] > 100)["Key"]
    now = datetime.datetime.now(datetime.timezone.utc)
    window = now.replace(minute=now.minute - now.minute % 5, second=0, microsecond=0)
    status, headers, body = http(presign(f"{host}/{obj}", a_keys, window), headers={"range": "bytes=0-99"})
    check("A reads a private object with a Range request: 206", status == 206 and len(body) == 100, f"{status} {obj}")
    exposed = {k.lower(): v for k, v in headers.items()}
    status, _, body = http(presign(f"{host}/private/A/APEX_hackathon/no-such-chunk", a_keys, window))
    check("a missing object inside A: 404", status == 404, f"{status} {s3_code(body)}")
    status, _, body = http(presign(f"{host}/private/B/test.txt", a_keys, window))
    check("A's keys read nothing in B", status == 403, f"{status} {s3_code(body)}")
    status, _, body = http(presign(f"{host}/public/APEX_hackathon/sub-I80_tracts.zarrvectors/{obj.split('sub-I80_tracts.zarrvectors/')[1]}", a_keys, window))
    check("A's keys read nothing outside private/A/ (public/)", status == 403, f"{status} {s3_code(body)}")
    status, _, body = http(presign(f"{host}/?list-type=2&prefix=private%2FA%2F&max-keys=3", a_keys, window))
    check("A's keys list inside A", status == 200 and b"<Contents>" in body, str(status))
    status, _, body = http(presign(f"{host}/?list-type=2&prefix=private%2FB%2F&max-keys=3", a_keys, window))
    check("A's keys list nothing in B", status == 403, f"{status} {s3_code(body)}")
    status, _, body = http(f"{host}/{obj}")
    check("no keys: refused", status == 403, str(status))
    # CORS on S3 for the app's reads (preflight, for a browser that sends one).
    status, headers, _ = http(f"{host}/{obj}", "OPTIONS", {"origin": "https://alleninstitute.github.io", "access-control-request-method": "GET", "access-control-request-headers": "range"})
    check("S3 answers a preflight from the app", status == 200, str(status))

    # B.
    b = tokens(pool, client, b_email)
    status, _, _ = http(f"{service}/keys", "POST", {"authorization": f"Bearer {b['IdToken']}"}, json.dumps({"bucket": BUCKET, "path": "private/A/"}).encode())
    check("B is refused keys for A", status == 403, str(status))
    status, _, body = http(f"{service}/keys", "POST", {"authorization": f"Bearer {b['IdToken']}"}, json.dumps({"bucket": BUCKET, "path": "private/B/test.txt"}).encode())
    b_keys = json.loads(body)
    check("B gets keys for B, with no content-type sent", status == 200 and b_keys.get("folder") == b_folder, str(status))
    status, _, body = http(presign(f"{host}/private/B/test.txt", b_keys, now))
    check("B reads B", status == 200 and body == b"test B\n", str(status))

    # Taking A's invitation back.
    invite = [sys.executable, os.path.join(here, "invite.py")]
    subprocess.run(invite + ["remove", a_email, a_folder], check=True, capture_output=True)
    try:
        status, _ = keys_for("private/A/")
        check("after invite.py remove: no new keys", status == 403, str(status))
    finally:
        subprocess.run(invite + ["add", a_email, a_folder], check=True, capture_output=True)

    # CloudFront: the public copy only.
    rest = obj.split("private/A/")[1]
    status, _, _ = http(f"{CLOUDFRONT}/{rest}", headers={"range": "bytes=0-99"})
    check("CloudFront reads the public copy at its old address", status == 206, str(status))
    for path in (f"private/A/{rest}", f"public/{rest}", f"../private/A/{rest}", f"%2e%2e/private/A/{rest}"):
        status, _, _ = http(f"{CLOUDFRONT}/{path}")
        check(f"CloudFront cannot read /{path[:40]}…", status in (400, 403, 404), str(status))
    status, _, _ = http(f"{CLOUDFRONT}/APEX_hackathon/no-such-chunk")
    check("CloudFront: a missing public object is a 404", status == 404, str(status))

    print(f"\n{len(failures)} failed" if failures else "\nAll passed.")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
