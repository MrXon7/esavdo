import hashlib
import hmac
import json
import time
import unittest
import urllib.parse

from core.security import validate_telegram_init_data
from api.routes.images import _SAFE_FILE_ID_RE
from api.routes.admin.analytics import _sanitize_csv_cell


def _build_init_data(bot_token: str, user_dict: dict, auth_date: int | None = None) -> str:
    params = {"user": json.dumps(user_dict, separators=(",", ":"))}
    if auth_date is not None:
        params["auth_date"] = str(auth_date)
    data_check_string = "\n".join(f"{k}={v}" for k, v in sorted(params.items()))
    secret_key = hmac.new(b"WebAppData", bot_token.encode("utf-8"), hashlib.sha256).digest()
    params["hash"] = hmac.new(secret_key, data_check_string.encode("utf-8"), hashlib.sha256).hexdigest()
    return urllib.parse.urlencode(params)


class TestSecurityAndHelpers(unittest.TestCase):
    BOT_TOKEN = "123456:TEST_BOT_TOKEN_ONLY"

    def test_valid_init_data(self):
        now = int(time.time())
        init_data = _build_init_data(self.BOT_TOKEN, {"id": 999, "first_name": "Ali"}, auth_date=now)
        parsed = validate_telegram_init_data(init_data, self.BOT_TOKEN)
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed["user"]["id"], 999)

    def test_tampered_hash_rejected(self):
        now = int(time.time())
        init_data = _build_init_data(self.BOT_TOKEN, {"id": 999}, auth_date=now) + "tamper"
        self.assertIsNone(validate_telegram_init_data(init_data, self.BOT_TOKEN))

    def test_missing_auth_date_rejected(self):
        init_data = _build_init_data(self.BOT_TOKEN, {"id": 999}, auth_date=None)
        self.assertIsNone(validate_telegram_init_data(init_data, self.BOT_TOKEN))

    def test_expired_auth_date_rejected(self):
        old_time = int(time.time()) - 90000
        init_data = _build_init_data(self.BOT_TOKEN, {"id": 999}, auth_date=old_time)
        self.assertIsNone(validate_telegram_init_data(init_data, self.BOT_TOKEN))

    def test_image_file_id_regex_blocks_traversal(self):
        self.assertIsNotNone(_SAFE_FILE_ID_RE.fullmatch("AgACAgIAAxkBAAIB_123-abc"))
        self.assertIsNone(_SAFE_FILE_ID_RE.fullmatch("../etc/passwd"))
        self.assertIsNone(_SAFE_FILE_ID_RE.fullmatch("..\\secret"))
        self.assertIsNone(_SAFE_FILE_ID_RE.fullmatch("a/b"))
        self.assertIsNone(_SAFE_FILE_ID_RE.fullmatch(""))

    def test_csv_formula_injection_sanitized(self):
        self.assertEqual(_sanitize_csv_cell("=CMD()"), "'=CMD()")
        self.assertEqual(_sanitize_csv_cell("+1+1"), "'+1+1")
        self.assertEqual(_sanitize_csv_cell("-2+3"), "'-2+3")
        self.assertEqual(_sanitize_csv_cell("@SUM(A1)"), "'@SUM(A1)")
        self.assertEqual(_sanitize_csv_cell("Toshkent, Chilonzor 5"), "Toshkent, Chilonzor 5")
        self.assertEqual(_sanitize_csv_cell(12345), 12345)


if __name__ == "__main__":
    unittest.main()
