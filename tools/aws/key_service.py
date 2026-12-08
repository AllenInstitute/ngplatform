"""The key service of ngplatform's AWS sign-in (tools/aws/README.md).

API Gateway's JWT authoriser has checked the Cognito token before this runs.

GET /folders   the folders this person is invited to.
POST /keys     {"bucket": "b", "path": "p"}: keys that may read only the
               invited folder covering s3://b/p (the longest one), or 403.

Keys come from one reader role, narrowed by a session policy to that folder,
so they can never read more than the role and the folder both allow.
"""
import base64
import json
import os
import re

import boto3

TABLE = os.environ["TABLE"]
ROLE = os.environ["READER_ROLE"]
SECONDS = int(os.environ.get("KEY_SECONDS", "3600"))
BUCKET = re.compile(r"^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$")
ddb = boto3.client("dynamodb")
sts = boto3.client("sts")


def answer(status, body):
    headers = {"content-type": "application/json", "cache-control": "no-store"}
    return {"statusCode": status, "headers": headers, "body": json.dumps(body)}


def invitations(email):
    folders, start = [], None
    while True:
        args = {
            "TableName": TABLE,
            "KeyConditionExpression": "email = :e",
            "ExpressionAttributeValues": {":e": {"S": email}},
            "ProjectionExpression": "folder",
        }
        if start:
            args["ExclusiveStartKey"] = start
        page = ddb.query(**args)
        folders += [item["folder"]["S"] for item in page["Items"]]
        start = page.get("LastEvaluatedKey")
        if not start:
            return folders


def session_policy(bucket, prefix):
    arn = "arn:aws:s3:::" + bucket
    return json.dumps({
        "Version": "2012-10-17",
        "Statement": [
            {"Effect": "Allow", "Action": "s3:GetObject", "Resource": f"{arn}/{prefix}*"},
            {"Effect": "Allow", "Action": "s3:ListBucket", "Resource": arn,
             "Condition": {"StringLike": {"s3:prefix": prefix + "*"}}},
        ],
    })


def handler(event, context):
    claims = event["requestContext"]["authorizer"]["jwt"]["claims"]
    # An ID token (it names the person); an access token has no email.
    if claims.get("token_use") != "id" or str(claims.get("email_verified")).lower() != "true":
        return answer(401, {"error": "an ID token with a verified email is needed"})
    email = claims["email"].lower()
    invited = invitations(email)
    if event["routeKey"] == "GET /folders":
        return answer(200, {"email": email, "folders": sorted(invited)})

    try:
        body = event.get("body") or "{}"
        if event.get("isBase64Encoded"):
            body = base64.b64decode(body)
        body = json.loads(body)
        bucket, path = body["bucket"], body.get("path", "")
        if not (isinstance(bucket, str) and BUCKET.match(bucket) and isinstance(path, str)):
            raise ValueError
    except (ValueError, KeyError, TypeError):
        return answer(400, {"error": 'expected {"bucket": "<bucket>", "path": "<key or folder>"}'})
    url = f"s3://{bucket}/{path}"
    covering = [folder for folder in invited if url.startswith(folder)]
    if not covering:
        return answer(403, {"error": f"{email} is not invited to a folder holding {url}"})
    folder = max(covering, key=len)
    prefix = folder[len(f"s3://{bucket}/"):]
    keys = sts.assume_role(
        RoleArn=ROLE,
        RoleSessionName=re.sub(r"[^\w+=,.@-]", "-", email)[:64],
        DurationSeconds=SECONDS,
        Policy=session_policy(bucket, prefix),
    )["Credentials"]
    return answer(200, {
        "folder": folder,
        "region": os.environ["AWS_REGION"],
        "accessKeyId": keys["AccessKeyId"],
        "secretAccessKey": keys["SecretAccessKey"],
        "sessionToken": keys["SessionToken"],
        "expiration": keys["Expiration"].isoformat(),
    })
