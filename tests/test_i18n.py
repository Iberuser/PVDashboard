import os
import sys
import unittest

from werkzeug.datastructures import LanguageAccept

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import i18n
import settings


class TranslationFilesTest(unittest.TestCase):
    def test_all_languages_have_the_same_keys(self):
        reference_keys = set(i18n.TRANSLATIONS[i18n.DEFAULT_LANGUAGE])
        for language, translations in i18n.TRANSLATIONS.items():
            self.assertEqual(set(translations), reference_keys, f"Key mismatch in {language}.json")

    def test_schema_keys_are_translated(self):
        keys = set(i18n.TRANSLATIONS[i18n.DEFAULT_LANGUAGE])
        for section in settings.SCHEMA:
            self.assertIn(section["label"], keys)
            if "note" in section:
                self.assertIn(section["note"], keys)
            for field in section["fields"]:
                self.assertIn(field["label"], keys)
                if "help" in field:
                    self.assertIn(field["help"], keys)
                if field.get("translate_choices"):
                    for label in field["choice_labels"].values():
                        self.assertIn(label, keys)


class TranslateTest(unittest.TestCase):
    def test_placeholders_are_replaced(self):
        self.assertEqual(i18n.t("error.min", language="en", value=5), "At least 5")
        self.assertEqual(i18n.t("error.min", language="de", value=5), "Mindestens 5")

    def test_unknown_key_returns_key(self):
        self.assertEqual(i18n.t("does.not.exist", language="de"), "does.not.exist")

    def test_outside_request_uses_default_language(self):
        self.assertEqual(i18n.t("error.required"), i18n.TRANSLATIONS[i18n.DEFAULT_LANGUAGE]["error.required"])


class ResolveLanguageTest(unittest.TestCase):
    def test_configured_language_wins(self):
        self.assertEqual(i18n.resolve_language("de", LanguageAccept([("en-US", 1)])), "de")

    def test_auto_uses_best_browser_match(self):
        self.assertEqual(i18n.resolve_language("auto", LanguageAccept([("fr", 1), ("de-AT", 0.8)])), "de")

    def test_auto_without_match_falls_back(self):
        self.assertEqual(i18n.resolve_language("auto", LanguageAccept([("fr", 1)])), i18n.DEFAULT_LANGUAGE)
        self.assertEqual(i18n.resolve_language("auto"), i18n.DEFAULT_LANGUAGE)


if __name__ == "__main__":
    unittest.main()
