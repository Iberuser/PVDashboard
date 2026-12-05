const CORRECTION_NOTE_THRESHOLD = 0.2;
const STRONG_FLUCTUATION_CV = 0.3;
const RANGE_HUE = 50;
const RANGE_SATURATION = [25, 100];
const RANGE_LIGHTNESS = [45, 62];
const RANGE_STRENGTH_WITHOUT_REFERENCE = 0.5;

const DAY_TYPES = {
    clear: {icon: '☀️', label: 'Sonnig'},
    broken: {icon: '⛅', label: 'Wechselhaft'},
    overcast: {icon: '☁️', label: 'Bewölkt'},
}; // 🌤️ 🌦️ 🌧️

const VERDICT_TEXTS = {
    stable: 'Prognose stabil',
    partly: 'Prognose teilweise unsicher',
    unreliable: 'Prognose unzuverlässig',
};

const formatKwh = energyWh => (energyWh / 1000).toFixed(1);

const toLocalDayKey = date => [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
].join('-');

/**
 * Label for a forecast day: "Heute" for the local current date, otherwise the short German weekday (e.g. "Fr").
 *
 * @param {string} dayKey  "YYYY-MM-DD"
 */
function formatDayName(dayKey) {
    if (dayKey === toLocalDayKey(new Date())) {
        return 'Heute';
    }
    return new Date(dayKey + 'T12:00').toLocaleDateString('de-DE', {weekday: 'short'}).replace('.', '');
}

/**
 * Yellow text color for a range bound, scaled by the bound relative to the best recent day:
 * low values are dim and greyish, values at or above the best day are bright, fully saturated yellow.
 * Without a reference (no completed day in the history) a medium tint is used.
 *
 * @param {number}  boundWh
 * @param {?number} bestDayWh  Highest measured daily yield of the recent history
 */
function rangeBoundColor(boundWh, bestDayWh) {
    const strength = bestDayWh > 0
        ? Math.min(1, Math.max(0, boundWh / bestDayWh))
        : RANGE_STRENGTH_WITHOUT_REFERENCE;

    const interpolate = ([min, max]) => min + strength * (max - min);
    return `hsl(${RANGE_HUE}, ${interpolate(RANGE_SATURATION)}%, ${interpolate(RANGE_LIGHTNESS)}%)`;
}

/**
 * Renders the pessimistic – optimistic range of a day, each bound tinted relative to the best recent day.
 * Renders an empty cell if the day has no range (no uncertainty factors learned yet), so grid rows stay aligned.
 *
 * @param {{lowWh: ?number, highWh: ?number}} day
 * @param {?number} bestDayWh
 */
function renderRange(day, bestDayWh) {
    if (day.lowWh == null || day.highWh == null) {
        return '<span class="forecast-range"></span>';
    }

    const lowColor = rangeBoundColor(day.lowWh, bestDayWh);
    const highColor = rangeBoundColor(day.highWh, bestDayWh);

    return `
        <span class="forecast-range" title="Pessimistisch – optimistisch (P10 – P90)">
            <span style="color: ${lowColor}">${formatKwh(day.lowWh)}</span>
            –
            <span style="color: ${highColor}">${formatKwh(day.highWh)}</span>
        </span>`;
}

const renderDayTypeIcon = dayType => `<span class="forecast-icon">${DAY_TYPES[dayType]?.icon ?? ''}</span>`;

const renderDayTypeLabel = dayType =>
    `<span class="forecast-day-type">${DAY_TYPES[dayType]?.label ?? '--'}</span>`;

/**
 * Renders the nowcast correction note for today, expandable for an explanation.
 * Returns an empty string while the nowcast is inactive or the deviation is at most CORRECTION_NOTE_THRESHOLD.
 * If the PV power fluctuates strongly (CV above STRONG_FLUCTUATION_CV), a hint that the correction is uncertain
 * is appended.
 *
 * @param {?number} nowcastRatio            Measured / predicted, clipped to NOWCAST_RATIO_RANGE
 * @param {?number} coefficientOfVariation  PV fluctuation over the lookback window
 */
function renderCorrectionNote(nowcastRatio, coefficientOfVariation) {
    if (nowcastRatio == null || Math.abs(nowcastRatio - 1) <= CORRECTION_NOTE_THRESHOLD) {
        return '';
    }

    const isBetter = nowcastRatio > 1;
    const deviationPercent = Math.round(Math.abs(nowcastRatio - 1) * 100);
    const fluctuationHint = coefficientOfVariation != null && coefficientOfVariation > STRONG_FLUCTUATION_CV
        ? ' (stark schwankend, Korrektur unsicher)'
        : '';

    const [minRatio, maxRatio] = NOWCAST_RATIO_RANGE;
    const explanation = `Ist / Prognose der letzten ${NOWCAST_LOOKBACK_MIN} min: ${nowcastRatio.toFixed(2)} `
        + `(begrenzt auf ${minRatio}–${maxRatio}). Die Korrektur wirkt vor allem auf die nächsten 1–2 Stunden `
        + 'und klingt danach ab.';

    return `
        <details class="forecast-correction ${isBetter ? 'forecast-correction-up' : 'forecast-correction-down'}">
            <summary>
                ${isBetter ? '↑' : '↓'} Läuft ~${deviationPercent} % ${isBetter ? 'besser' : 'schwächer'} als erwartet,
                Prognose wird nach ${isBetter ? 'oben' : 'unten'} korrigiert${fluctuationHint} ⓘ
            </summary>
            <div class="forecast-correction-info">${explanation}</div>
        </details>`;
}

/**
 * Renders the detailed first day: day type, expected yield with range, verdict and the correction note.
 *
 * @param {Object}  day                     Entry of summarizeForecastDays
 * @param {?number} bestDayWh
 * @param {?number} nowcastRatio
 * @param {?number} coefficientOfVariation
 */
function renderDetailedDay(day, bestDayWh, nowcastRatio, coefficientOfVariation) {
    return `
        <div class="forecast-day forecast-day-detailed">
            <div class="forecast-day-header">
                ${renderDayTypeIcon(day.dayType)}
                ${renderDayTypeLabel(day.dayType)}
                <span class="forecast-day-name">${formatDayName(day.day)}</span>
            </div>
            <div class="forecast-yield">
                <span class="forecast-expected">${formatKwh(day.expectedWh)} kWh</span>
                ${renderRange(day, bestDayWh)}
            </div>
            <div class="forecast-verdict forecast-verdict-${day.verdict}">${VERDICT_TEXTS[day.verdict]}</div>
            ${renderCorrectionNote(nowcastRatio, coefficientOfVariation)}
        </div>`;
}

/**
 * Renders a compact single-row day: icon, weekday, day type, expected yield and range.
 *
 * @param {Object}  day        Entry of summarizeForecastDays
 * @param {?number} bestDayWh
 */
function renderCompactDay(day, bestDayWh) {
    return `
        <div class="forecast-day forecast-day-compact">
            ${renderDayTypeIcon(day.dayType)}
            <span class="forecast-day-name">${formatDayName(day.day)}</span>
            ${renderDayTypeLabel(day.dayType)}
            <span class="forecast-expected">${formatKwh(day.expectedWh)} kWh</span>
            ${renderRange(day, bestDayWh)}
        </div>`;
}

/**
 * Fills the forecast card: the first day in detail, all following days compact.
 * Shows a placeholder if there is no forecast (e.g. not enough per-string telemetry yet).
 *
 * @param {?Array<Object>} days                    Result of summarizeForecastDays, null without forecast
 * @param {?number}        bestDayWh               Reference for the range colors (findBestRecentDayWh)
 * @param {?number}        nowcastRatio
 * @param {?number}        coefficientOfVariation
 */
function renderForecastCard(days, bestDayWh, nowcastRatio, coefficientOfVariation) {
    const container = document.getElementById('forecast-days');
    if (!container) {
        return;
    }

    if (!days || days.length === 0) {
        container.innerHTML = '<div class="forecast-empty">Keine Prognosedaten</div>';
        return;
    }

    const [firstDay, ...followingDays] = days;
    const compactDays = followingDays.map(day => renderCompactDay(day, bestDayWh)).join('');
    container.innerHTML = renderDetailedDay(firstDay, bestDayWh, nowcastRatio, coefficientOfVariation)
        + `<div class="forecast-compact-list">${compactDays}</div>`;
}
