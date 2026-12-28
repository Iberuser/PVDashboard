import json
import logging
import os

from flask import g, has_request_context

logger = logging.getLogger(__name__)

TRANSLATIONS_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "translations")

SUPPORTED_LANGUAGES = ("de", "en")
DEFAULT_LANGUAGE = "en"
AUTO = "auto"


def _load_translations():
    translations = {}
    for language in SUPPORTED_LANGUAGES:
        with open(os.path.join(TRANSLATIONS_DIR, f"{language}.json"), encoding="utf-8") as file:
            translations[language] = json.load(file)
    return translations


TRANSLATIONS = _load_translations()


def resolve_language(configured, accept_languages=None):
    """
    Returns the language to use: the configured one if supported, otherwise (e.g. "auto") the best
    supported match of the browser languages (werkzeug LanguageAccept), falling back to DEFAULT_LANGUAGE.
    """
    if configured in SUPPORTED_LANGUAGES:
        return configured
    if accept_languages is not None:
        match = accept_languages.best_match(SUPPORTED_LANGUAGES)
        if match:
            return match
    return DEFAULT_LANGUAGE


def current_language():
    """The language set for the current request (see app.before_request), else DEFAULT_LANGUAGE."""
    if has_request_context():
        return g.get("language", DEFAULT_LANGUAGE)
    return DEFAULT_LANGUAGE


def t(key, language=None, **params):
    """
    Returns the translation of `key` with {name} placeholders replaced by `params`.
    Missing keys fall back to DEFAULT_LANGUAGE, then to the key itself (logged).
    """
    language = language or current_language()
    text = TRANSLATIONS.get(language, {}).get(key) or TRANSLATIONS[DEFAULT_LANGUAGE].get(key)
    if text is None:
        logger.warning(f"Missing translation: {key}")
        return key
    return text.format(**params) if params else text
