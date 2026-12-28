// Translations and locale settings, rendered into the page by templates/index.html (see index() in app.py)
const TRANSLATIONS = window.I18N || {};
const LOCALE_SETTINGS = window.LOCALE_SETTINGS || {};
const CURRENCY_SYMBOL = window.CURRENCY_SYMBOL || '¤';
const AUTO_SETTING = 'auto';

// Language of the rendered page, already resolved by the server ("auto" uses the browser's Accept-Language)
const UI_LANGUAGE = document.documentElement.lang || 'en';

// Regions that commonly use °F and inches
const IMPERIAL_REGIONS = ['US', 'LR', 'MM'];

function browserRegion() {
    try {
        return new Intl.Locale(navigator.language).maximize().region;
    } catch (error) {
        return null;
    }
}

/**
 * Locale used for numbers and numeric dates: the configured number format, or for "auto" the browser locale
 * if it has the page language (keeps regional variants like en-GB), otherwise the page language.
 */
function resolveNumberLocale() {
    if (LOCALE_SETTINGS.number_format && LOCALE_SETTINGS.number_format !== AUTO_SETTING) {
        return LOCALE_SETTINGS.number_format;
    }
    const browserLocale = navigator.language || '';
    return browserLocale.split('-')[0] === UI_LANGUAGE ? browserLocale : UI_LANGUAGE;
}

const NUMBER_LOCALE = resolveNumberLocale();
const USES_IMPERIAL_UNITS = IMPERIAL_REGIONS.includes(browserRegion());

const resolveUnitSetting = (configured, imperialUnit, metricUnit) =>
    configured && configured !== AUTO_SETTING ? configured : (USES_IMPERIAL_UNITS ? imperialUnit : metricUnit);

const IS_FAHRENHEIT = resolveUnitSetting(LOCALE_SETTINGS.temperature_unit, 'fahrenheit', 'celsius') === 'fahrenheit';
const IS_INCH = resolveUnitSetting(LOCALE_SETTINGS.precipitation_unit, 'inch', 'mm') === 'inch';

const TEMPERATURE_SYMBOL = IS_FAHRENHEIT ? '°F' : '°C';
const PRECIPITATION_SYMBOL = IS_INCH ? 'in' : 'mm';
const PRECIPITATION_DIGITS = IS_INCH ? 2 : 1;

/**
 * Translation of `key` with {name} placeholders replaced by `params`.
 * Unknown keys return the key itself; unknown placeholders are left as they are.
 */
function t(key, params = {}) {
    const text = TRANSLATIONS[key] ?? key;
    return text.replace(/\{(\w+)\}/g, (placeholder, name) => (name in params ? params[name] : placeholder));
}

function formatNumber(value, maximumDigits = 0, minimumDigits = maximumDigits) {
    return Number(value).toLocaleString(NUMBER_LOCALE, {
        minimumFractionDigits: minimumDigits,
        maximumFractionDigits: maximumDigits,
    });
}

/**
 * Number followed by a space and the unit, e.g. "1.234 W". Missing or non-numeric values return '--'.
 */
function formatUnit(value, unit, maximumDigits = 0, minimumDigits = maximumDigits) {
    if (value == null || !Number.isFinite(Number(value))) {
        return '--';
    }
    return `${formatNumber(value, maximumDigits, minimumDigits)} ${unit}`;
}

const formatCurrency = amount => formatUnit(amount, CURRENCY_SYMBOL, 2);

// Open-Meteo delivers °C and mm, conversion only happens for display
const convertTemperature = celsius => (celsius == null || !IS_FAHRENHEIT ? celsius : celsius * 9 / 5 + 32);
const convertPrecipitation = millimeters => (millimeters == null || !IS_INCH ? millimeters : millimeters / 25.4);

const DAY_MONTH_FORMAT = new Intl.DateTimeFormat(NUMBER_LOCALE, {day: '2-digit', month: '2-digit'});

// uPlot axis template with the locale's day/month order, e.g. "{DD}.{MM}." or "{MM}/{DD}"
const DAY_MONTH_TEMPLATE = DAY_MONTH_FORMAT.formatToParts(new Date(2000, 0, 2))
    .map(part => ({day: '{DD}', month: '{MM}'})[part.type] ?? part.value)
    .join('');

const formatDayMonth = date => DAY_MONTH_FORMAT.format(date);

// Times are always shown in 24h format
const formatClockTime = date =>
    `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;

const formatWeekday = (date, style = 'short') =>
    date.toLocaleDateString(UI_LANGUAGE, {weekday: style}).replace('.', '');
