# Agent Rules

### Coding & Output Rules

1. **Readability First:** Never output minified, compressed, or single-line code blocks. Use clear vertical spacing,
   standard indentation, and descriptive multi-character names for variables/functions (no single-letter variables
   outside basic loop counters).
2. **Docblocks:** Functions with non-trivial logic must include a standard docblock describing what the function does
   from an outside perspective, explicitly listing special cases and edge-case behavior.
3. **Inline Comments:** Write purposeful comments explaining the "why" for complex logic. No dead/commented-out code.
4. **Architecture:** Prefer early returns to reduce nesting. Keep functions focused and modular.
5. **No Hardcoded Secrets or Private Data:** This project is public. Never hardcode sensitive information like keys or
   private personal data (such as real coordinates or local file paths). Templates like .env.example, as well as default
   values in code must use generic placeholders.
