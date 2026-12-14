"""Local SBG accounts and RFC 6238 authenticator codes."""
import base64
import hashlib
import hmac
import json
import re
import secrets
import time
from pathlib import Path


def password_record(password):
    salt = secrets.token_hex(16)
    return {"salt": salt, "hash": password_hash(password, salt)}


def password_hash(password, salt):
    return hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt), 600_000).hex()


def password_ok(record, password):
    return (isinstance(password, str) and 0 < len(password) <= 128
            and hmac.compare_digest(record["hash"], password_hash(password, record["salt"])))


def valid_password(password):
    return isinstance(password, str) and 10 <= len(password) <= 128


def authenticator_key():
    return base64.b32encode(secrets.token_bytes(20)).decode()


def otp_step(key, code, last=-1, now=None):
    if not isinstance(code, str) or not re.fullmatch(r"[0-9]{6}", code):
        return None
    counter = int((time.time() if now is None else now) // 30)
    for step in (counter, counter - 1, counter + 1):
        digest = hmac.digest(base64.b32decode(key), step.to_bytes(8, "big"), "sha1")
        offset = digest[-1] & 15
        value = (int.from_bytes(digest[offset:offset + 4], "big") & 0x7fffffff) % 1_000_000
        if step > last and hmac.compare_digest(f"{value:06d}", code):
            return step
    return None


class Accounts:
    def __init__(self, directory, write):
        self.path = Path(directory) / "accounts.json"
        self.legacy = Path(directory) / "panel.pass"
        self.write = write

    def load(self):
        if self.path.is_file():
            return json.loads(self.path.read_text())
        if not self.legacy.is_file():
            return {}
        password = self.legacy.read_text().strip()
        if not password:
            return {}
        accounts = {"admin": {"role": "admin", **password_record(password)}}
        self.save(accounts)
        self.legacy.unlink(missing_ok=True)
        return accounts

    def save(self, accounts):
        self.write(self.path, json.dumps(accounts))
