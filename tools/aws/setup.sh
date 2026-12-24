#!/usr/bin/env bash
# Builds or updates the AWS side of ngplatform's sign-in: one CloudFormation
# stack (sign-in.yaml) with key_service.py as its function's code.  Run with
# the AWS account's own sign-in (`aws login`).  Prints the settings the site
# needs (VITE_AWS_*).  See tools/aws/README.md.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)

STACK=${STACK:-ngplatform-sign-in}
REGION=${AWS_REGION:-eu-north-1}
BUCKET=${BUCKET:-zarr-vectors-test-aws}
PRIVATE_PREFIX=${PRIVATE_PREFIX:-private/}
DOMAIN_PREFIX=${DOMAIN_PREFIX:-ngplatform-sign-in}
# Left out, the servers set before stay; "none" takes them away.
SERVER_RETURN_URLS=${SERVER_RETURN_URLS:-}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# CloudFormation takes inline code of up to 4096 characters.
python3 - "$here/sign-in.yaml" "$here/key_service.py" > "$work/template.yaml" <<'EOF'
import sys
template, code = (open(p).read() for p in sys.argv[1:3])
if len(code) > 4096:
    sys.exit(f"key_service.py is {len(code)} characters; inline code may be 4096 at most")
line = next(l for l in template.splitlines() if l.strip() == "__KEY_SERVICE__")
indent = line[: len(line) - len(line.lstrip())]
body = "\n".join(indent + l if l else "" for l in code.splitlines())
sys.stdout.write(template.replace(line, body))
EOF

servers=()
if [ "$SERVER_RETURN_URLS" = none ]; then servers=("ServerReturnUrls=")
elif [ -n "$SERVER_RETURN_URLS" ]; then servers=("ServerReturnUrls=$SERVER_RETURN_URLS")
fi

aws cloudformation deploy \
  --region "$REGION" \
  --stack-name "$STACK" \
  --template-file "$work/template.yaml" \
  --capabilities CAPABILITY_IAM \
  --no-fail-on-empty-changeset \
  --parameter-overrides "Bucket=$BUCKET" "PrivatePrefix=$PRIVATE_PREFIX" "DomainPrefix=$DOMAIN_PREFIX" ${servers[@]+"${servers[@]}"}

aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" \
  --query 'Stacks[0].Outputs' --output json | python3 -c '
import json, sys
o = {x["OutputKey"]: x["OutputValue"] for x in json.load(sys.stdin)}
print("VITE_AWS_REGION=" + "'"$REGION"'")
print("VITE_AWS_USER_POOL_ID=" + o["UserPoolId"])
print("VITE_AWS_CLIENT_ID=" + o["ClientId"])
print("VITE_AWS_COGNITO_DOMAIN=" + o["CognitoDomain"])
print("VITE_AWS_KEY_SERVICE_URL=" + o["KeyServiceUrl"])
if "ServerClientId" in o:
    print("\nFor your servers: --sign-in " + o["Issuer"] + " --sign-in-client " + o["ServerClientId"])
'
