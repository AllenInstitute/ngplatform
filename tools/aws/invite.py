#!/usr/bin/env python3
"""Invite people to read folders of a bucket through ngplatform's AWS sign-in.

    invite.py add alice@lab.org s3://bucket/private/datasetA/
    invite.py list [alice@lab.org | s3://bucket/private/datasetA/]
    invite.py remove alice@lab.org s3://bucket/private/datasetA/
    invite.py remove-person alice@lab.org
    invite.py account alice@lab.org

Run with the AWS account's own sign-in (`aws login`).  `add` creates the
person's account if there is none (Cognito emails a temporary password) and
writes the invitation.  An invitation is to a folder and everything under it;
a folder ends in `/`, so `datasetA/` never covers `datasetA2/`.  Removing an
invitation stops new keys at once; keys already given last until they expire
(at most an hour).  `account` makes the account alone, for servers that people
sign in to with it (SERVER_RETURN_URLS in setup.sh).

Uses the AWS CLI, so it needs nothing beyond Python and `aws`.
"""
import argparse
import datetime
import json
import os
import re
import secrets
import string
import subprocess
import sys

STACK = os.environ.get("STACK", "ngplatform-sign-in")
REGION = os.environ.get("AWS_REGION", "eu-north-1")
FOLDER = re.compile(r"^s3://[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]/(.+/)?$")
# The reader role reads only under this folder of the bucket (tools/aws/sign-in.yaml).
PRIVATE_PREFIX = os.environ.get("PRIVATE_PREFIX", "private/")


def aws(*args, check=True):
    """Runs the AWS CLI; returns its JSON answer (None when it prints nothing)."""
    run = subprocess.run(["aws", "--region", REGION, "--output", "json", *args], capture_output=True, text=True)
    if check and run.returncode != 0:
        sys.exit(run.stderr.strip())
    if run.returncode != 0:
        return run
    return json.loads(run.stdout) if run.stdout.strip() else None


def stack():
    outputs = aws("cloudformation", "describe-stacks", "--stack-name", STACK)["Stacks"][0]["Outputs"]
    return {o["OutputKey"]: o["OutputValue"] for o in outputs}


def email_arg(value):
    value = value.strip().lower()
    if not re.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", value):
        raise argparse.ArgumentTypeError(f"not an email address: {value}")
    return value


def folder_arg(value):
    if not FOLDER.match(value):
        raise argparse.ArgumentTypeError(f"expected s3://<bucket>/<folder>/ (ending in /): {value}")
    return value


def find_user(pool, email):
    users = aws("cognito-idp", "list-users", "--user-pool-id", pool, "--filter", f'email = "{email}"')["Users"]
    return users[0] if users else None


def account(args, out=None):
    """Makes the person's account if there is none, or enables it again."""
    pool = (out or stack())["UserPoolId"]
    user = find_user(pool, args.email)
    if user is None:
        create = ["cognito-idp", "admin-create-user", "--user-pool-id", pool, "--username", args.email,
                  "--user-attributes", f"Name=email,Value={args.email}", "Name=email_verified,Value=true"]
        if args.test_user:
            create += ["--message-action", "SUPPRESS"]
        else:
            create += ["--desired-delivery-mediums", "EMAIL"]
        aws(*create)
        print(f"Created the account of {args.email}" + ("" if args.test_user else " (Cognito emails a temporary password)."))
        if args.test_user:
            alphabet = string.ascii_letters + string.digits
            password = "".join(secrets.choice(alphabet) for _ in range(24)) + "a1A!"
            aws("cognito-idp", "admin-set-user-password", "--user-pool-id", pool, "--username", args.email,
                "--password", password, "--permanent")
            path = os.path.expanduser(args.password_file)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            saved = json.load(open(path)) if os.path.exists(path) else {}
            saved[args.email] = password
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w") as f:
                json.dump(saved, f, indent=1)
            print(f"Test user: no email sent; its password is in {path}.")
    elif not user.get("Enabled", True):
        aws("cognito-idp", "admin-enable-user", "--user-pool-id", pool, "--username", args.email)
        print(f"Enabled the account of {args.email} again.")
    elif out is None:
        print(f"{args.email} has an account.")


def add(args):
    path = args.folder.split("/", 3)[3]
    if not path.startswith(PRIVATE_PREFIX):
        print(f"Warning: {args.folder} is not under {PRIVATE_PREFIX}: the reader role cannot read it, so its keys will read nothing.", file=sys.stderr)
    out = stack()
    account(args, out)
    who = aws("sts", "get-caller-identity")["Arn"]
    item = {
        "email": {"S": args.email},
        "folder": {"S": args.folder},
        "invitedBy": {"S": who},
        "invitedAt": {"S": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")},
    }
    aws("dynamodb", "put-item", "--table-name", out["InvitationsTable"], "--item", json.dumps(item))
    print(f"{args.email} may read {args.folder}")


def scan(table):
    items, start = [], None
    while True:
        extra = ["--starting-token", start] if start else []
        page = aws("dynamodb", "scan", "--table-name", table, "--max-items", "1000", *extra)
        items += page["Items"]
        start = page.get("NextToken")
        if not start:
            return items


def list_(args):
    rows = []
    for item in scan(stack()["InvitationsTable"]):
        email, folder = item["email"]["S"], item["folder"]["S"]
        if args.who is None or args.who == email or (args.who.startswith("s3://") and (folder.startswith(args.who) or args.who.startswith(folder))):
            rows.append((email, folder, item.get("invitedAt", {}).get("S", "")))
    for email, folder, when in sorted(rows):
        print(f"{email}\t{folder}\t{when}")
    if not rows:
        print("No invitations.", file=sys.stderr)


def remove(args):
    table = stack()["InvitationsTable"]
    key = json.dumps({"email": {"S": args.email}, "folder": {"S": args.folder}})
    old = aws("dynamodb", "delete-item", "--table-name", table, "--key", key, "--return-values", "ALL_OLD")
    if old and old.get("Attributes"):
        print(f"{args.email} may no longer read {args.folder} (keys already given last up to an hour).")
    else:
        print(f"{args.email} had no invitation to {args.folder}.")


def remove_person(args):
    out = stack()
    for item in scan(out["InvitationsTable"]):
        if item["email"]["S"] == args.email:
            key = json.dumps({"email": item["email"], "folder": item["folder"]})
            aws("dynamodb", "delete-item", "--table-name", out["InvitationsTable"], "--key", key)
            print(f"Removed {item['folder']['S']}")
    if find_user(out["UserPoolId"], args.email) is not None:
        aws("cognito-idp", "admin-disable-user", "--user-pool-id", out["UserPoolId"], "--username", args.email)
        aws("cognito-idp", "admin-user-global-sign-out", "--user-pool-id", out["UserPoolId"], "--username", args.email)
        print(f"Disabled the account of {args.email} and signed it out everywhere.")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("add", help="invite a person to a folder")
    p.add_argument("email", type=email_arg)
    p.add_argument("folder", type=folder_arg)
    p.add_argument("--test-user", action="store_true", help="send no email; set a password and save it in --password-file")
    p.add_argument("--password-file", default="~/.config/ngplatform/aws-test-users.json")
    p.set_defaults(run=add)
    p = sub.add_parser("account", help="make a person's account, with no folder")
    p.add_argument("email", type=email_arg)
    p.set_defaults(run=account, test_user=False)
    p = sub.add_parser("list", help="who reads what")
    p.add_argument("who", nargs="?", help="an email or an s3:// folder")
    p.set_defaults(run=list_)
    p = sub.add_parser("remove", help="take back one invitation")
    p.add_argument("email", type=email_arg)
    p.add_argument("folder", type=folder_arg)
    p.set_defaults(run=remove)
    p = sub.add_parser("remove-person", help="take back every invitation and disable the account")
    p.add_argument("email", type=email_arg)
    p.set_defaults(run=remove_person)
    args = parser.parse_args()
    if getattr(args, "who", None):
        args.who = args.who if args.who.startswith("s3://") else args.who.lower()
    args.run(args)


if __name__ == "__main__":
    main()
