// PV forecast model: per-string fit against tilted irradiance, nowcast correction and uncertainty range.
// All arrays are hourly and aligned with the Open-Meteo time axis (local time, "YYYY-MM-DDTHH:00").

const RAD_MIN = 20; // W/m², hours below are ignored for the global factor (dawn/dusk noise)
const K_PRIOR_RAD = 300; // W/m² of radiation the global k counts as, pulls sparse hours toward k

const NOWCAST_LOOKBACK_MIN = 30;
const NOWCAST_TAU_S = 30 * 60;
const NOWCAST_MIN_PEAK_FRAC = 0.25;
const NOWCAST_RATIO_RANGE = [0.3, 1.5];

const CLOUD_CLEAR_MAX = 30;
const CLOUD_OVERCAST_MIN = 80;
const UNCERTAINTY_MIN_PREDICTION_W = 100;
const UNCERTAINTY_MIN_CLASS_HOURS = 10;
const UNCERTAINTY_LOW_QUANTILE = 0.1;
const UNCERTAINTY_HIGH_QUANTILE = 0.9;
const VERDICT_UNRELIABLE_SHARE = 0.5;
const VERDICT_PARTLY_SHARE = 0.2;

const CLOUD_CLASSES = ['clear', 'broken', 'overcast'];

const hourOfDay = time => Number(time.slice(11, 13));
const dayOf = time => time.slice(0, 10);
const findCurrentHourIndex = (hourStarts, nowSeconds) =>
    hourStarts.findIndex(hourStart => hourStart <= nowSeconds && nowSeconds < hourStart + 3600);

/**
 * Shifts Open-Meteo radiation one step so it matches the telemetry hour buckets.
 * Open-Meteo "HH:00" is the mean of the preceding hour, telemetry "HH:00" the mean of the following hour.
 * The last entry becomes null.
 *
 * @param {Array<?number>} radiation  Open-Meteo radiation per hour (W/m²)
 * @returns {Array<?number>}
 */
function alignRadiationToTelemetry(radiation) {
    return radiation.map((value, index) => radiation[index + 1] ?? null);
}

/**
 * Returns the first index from which per-string telemetry can be trusted.
 * Before the strings were logged separately, every string except the first reads 0. The start is the hour after the
 * first hour in which the latest-starting additional string reported power > 0 (that first hour may be partial).
 *
 * Special cases: a single string returns 0; an additional string that never reported power returns -1.
 *
 * @param {Array<Array<?number>>} stringPower  Hourly mean power per string (W)
 * @returns {number}
 */
function findPerStringStartIndex(stringPower) {
    let startIndex = 0;

    for (let stringIndex = 1; stringIndex < stringPower.length; stringIndex++) {
        const firstActiveIndex = stringPower[stringIndex].findIndex(power => power != null && power > 0);
        if (firstActiveIndex < 0) {
            return -1;
        }
        startIndex = Math.max(startIndex, firstActiveIndex + 1);
    }

    return startIndex;
}

/**
 * Global PV factor k = Σ power / Σ radiation over all hours with radiation above RAD_MIN.
 * Hours with missing power or radiation are skipped. Returns null if no hour qualifies.
 *
 * @param {Array<?number>} power      Hourly mean PV power (W)
 * @param {Array<?number>} radiation  Aligned radiation (W/m²)
 * @returns {?number}
 */
function fitPvFactor(power, radiation) {
    let sumPower = 0;
    let sumRadiation = 0;

    power.forEach((value, index) => {
        if (value == null || radiation[index] == null || radiation[index] <= RAD_MIN) {
            return;
        }
        sumPower += value;
        sumRadiation += radiation[index];
    });

    return sumRadiation > 0 ? sumPower / sumRadiation : null;
}

/**
 * Per hour-of-day PV factor, captures horizon shading and orientation effects.
 * Each hour is shrunk toward the global factor as if K_PRIOR_RAD W/m² of radiation had produced globalFactor,
 * so hours without data fall back to exactly the global factor.
 *
 * @param {string[]}       times         Hour timestamps
 * @param {Array<?number>} power         Hourly mean PV power (W)
 * @param {Array<?number>} radiation     Aligned radiation (W/m²)
 * @param {number}         globalFactor  Result of fitPvFactor
 * @returns {number[]}  24 factors (W per W/m²)
 */
function fitHourlyPvFactors(times, power, radiation, globalFactor) {
    const sumPower = new Array(24).fill(0);
    const sumRadiation = new Array(24).fill(0);

    power.forEach((value, index) => {
        if (value == null || radiation[index] == null || radiation[index] <= 0) {
            return;
        }
        const hour = hourOfDay(times[index]);
        sumPower[hour] += value;
        sumRadiation[hour] += radiation[index];
    });

    return sumPower.map((hourPower, hour) =>
        (hourPower + K_PRIOR_RAD * globalFactor) / (sumRadiation[hour] + K_PRIOR_RAD));
}

/**
 * Fits one hour-of-day factor table per string against that string's own tilted irradiance.
 * Telemetry before the per-string start index (see findPerStringStartIndex) is ignored.
 *
 * Returns null if per-string data is missing or any string has no usable hours.
 *
 * @param {string[]}              times            Hour timestamps
 * @param {Array<Array<?number>>} stringPower      Hourly mean power per string (W)
 * @param {Array<Array<?number>>} stringRadiation  Aligned radiation per string (W/m²)
 * @returns {?number[][]}  Hourly factors per string
 */
function fitStringModels(times, stringPower, stringRadiation) {
    const startIndex = findPerStringStartIndex(stringPower);
    if (startIndex < 0) {
        return null;
    }

    const models = [];
    for (let stringIndex = 0; stringIndex < stringPower.length; stringIndex++) {
        const power = stringPower[stringIndex].map((value, index) => index < startIndex ? null : value);
        const radiation = stringRadiation[stringIndex];

        const globalFactor = fitPvFactor(power, radiation);
        if (globalFactor == null) {
            return null;
        }
        models.push(fitHourlyPvFactors(times, power, radiation, globalFactor));
    }

    return models;
}

/**
 * Predicts total PV power per hour as Σ over strings of hourFactor · radiation.
 * Hours where any string lacks a radiation value are null.
 *
 * @param {string[]}              times            Hour timestamps
 * @param {number[][]}            models           Hourly factors per string (fitStringModels)
 * @param {Array<Array<?number>>} stringRadiation  Aligned radiation per string (W/m²)
 * @returns {Array<?number>}  Predicted power (W)
 */
function predictPv(times, models, stringRadiation) {
    return times.map((time, index) => {
        let totalPower = 0;

        for (let stringIndex = 0; stringIndex < models.length; stringIndex++) {
            const radiation = stringRadiation[stringIndex][index];
            if (radiation == null) {
                return null;
            }
            totalPower += models[stringIndex][hourOfDay(time)] * radiation;
        }

        return Math.round(totalPower);
    });
}

/**
 * Ratio measured / predicted PV over the lookback window, clipped to NOWCAST_RATIO_RANGE.
 * The denominator weights each hour's prediction with the number of samples in that hour, so a window spanning two
 * hours is compared against the matching mix of both predictions.
 *
 * Returns null (nowcast inactive) if:
 * - there is no window, "now" lies outside the time axis or the current hour has no prediction,
 * - the current hour's prediction is below NOWCAST_MIN_PEAK_FRAC of today's peak (dawn/dusk would give huge ratios),
 * - the window contains no samples with a matching prediction.
 *
 * @param {string[]}       times          Hour timestamps
 * @param {number[]}       hourStarts     Hour start times (s)
 * @param {Array<?number>} prediction     Model output for every hour (W), without nowcast
 * @param {?{buckets: Array<{t: string, sum: number, count: number}>}} nowcastWindow  From /api/nowcast
 * @param {number}         nowSeconds
 * @returns {?number}
 */
function computeNowcastRatio(times, hourStarts, prediction, nowcastWindow, nowSeconds) {
    const currentIndex = findCurrentHourIndex(hourStarts, nowSeconds);
    if (!nowcastWindow || currentIndex < 0 || !prediction[currentIndex]) {
        return null;
    }

    const today = dayOf(times[currentIndex]);
    const todayPredictions = prediction.filter((value, index) => value != null && dayOf(times[index]) === today);
    const todayPeak = Math.max(0, ...todayPredictions);
    if (prediction[currentIndex] < NOWCAST_MIN_PEAK_FRAC * todayPeak) {
        return null;
    }

    const indexByTime = new Map(times.map((time, index) => [time, index]));
    let measuredSum = 0;
    let predictedSum = 0;

    for (const bucket of nowcastWindow.buckets || []) {
        const bucketIndex = indexByTime.get(bucket.t);
        if (bucketIndex == null || prediction[bucketIndex] == null) {
            continue;
        }
        measuredSum += bucket.sum;
        predictedSum += bucket.count * prediction[bucketIndex];
    }

    if (predictedSum <= 0) {
        return null;
    }

    const [minRatio, maxRatio] = NOWCAST_RATIO_RANGE;
    return Math.min(maxRatio, Math.max(minRatio, measuredSum / predictedSum));
}

/**
 * Scales the current and future hours by the nowcast ratio, decaying back to 1 with NOWCAST_TAU_S.
 * The decay uses the distance from now to each hour's center, so the current hour gets almost the full ratio.
 * Returns the forecast unchanged if the ratio is null; past hours and null values are never touched.
 *
 * @param {number[]}       hourStarts  Hour start times (s)
 * @param {Array<?number>} forecast    Base forecast (W)
 * @param {?number}        ratio       Result of computeNowcastRatio
 * @param {number}         nowSeconds
 * @returns {Array<?number>}
 */
function applyNowcast(hourStarts, forecast, ratio, nowSeconds) {
    if (ratio == null) {
        return forecast;
    }

    const currentIndex = findCurrentHourIndex(hourStarts, nowSeconds);

    return forecast.map((value, index) => {
        if (value == null || index < currentIndex) {
            return value;
        }
        const secondsToHourCenter = Math.max(0, hourStarts[index] + 1800 - nowSeconds);
        const weight = Math.exp(-secondsToHourCenter / NOWCAST_TAU_S);
        return Math.round(value * (1 + (ratio - 1) * weight));
    });
}

/**
 * Classifies every hour by its mean total cloud cover.
 * Open-Meteo cloud cover is instantaneous, so the hour mean is (cc[HH] + cc[HH+1]) / 2.
 * Classes: 'clear' below CLOUD_CLEAR_MAX, 'overcast' above CLOUD_OVERCAST_MIN, 'broken' in between (inclusive).
 * Hours with a missing value on either side (e.g. the last hour) are null.
 *
 * @param {Array<?number>} cloudCover  Cloud cover per hour (%)
 * @returns {Array<?string>}
 */
function classifyCloudCover(cloudCover) {
    return cloudCover.map((value, index) => {
        const nextValue = cloudCover[index + 1];
        if (value == null || nextValue == null) {
            return null;
        }

        const hourMean = (value + nextValue) / 2;
        if (hourMean < CLOUD_CLEAR_MAX) {
            return 'clear';
        }
        return hourMean > CLOUD_OVERCAST_MIN ? 'overcast' : 'broken';
    });
}

/**
 * Linear-interpolated quantile of an ascending sorted, non-empty array.
 *
 * @param {number[]} sortedValues
 * @param {number}   fraction  0..1
 * @returns {number}
 */
function quantile(sortedValues, fraction) {
    const position = (sortedValues.length - 1) * fraction;
    const lowerIndex = Math.floor(position);
    const upperIndex = Math.ceil(position);
    const weight = position - lowerIndex;
    return sortedValues[lowerIndex] * (1 - weight) + sortedValues[upperIndex] * weight;
}

/**
 * Learns pessimistic / optimistic factors (P10 / P90 of actual / predicted) per cloud class from past hours.
 * Only completed past hours with measured PV, a cloud class and a prediction of at least
 * UNCERTAINTY_MIN_PREDICTION_W are used (low predictions give meaningless ratios).
 *
 * Returns null without any usable history. Otherwise { all, clear, broken, overcast }, each { low, high };
 * classes with fewer than UNCERTAINTY_MIN_CLASS_HOURS hours use the factors over all hours.
 *
 * @param {number[]}       hourStarts    Hour start times (s)
 * @param {Array<?number>} actualPv      Measured hourly mean PV (W)
 * @param {Array<?number>} prediction    Model output for every hour (W)
 * @param {Array<?string>} cloudClasses  Result of classifyCloudCover
 * @param {number}         nowSeconds
 * @returns {?Object<string, {low: number, high: number}>}
 */
function learnUncertaintyFactors(hourStarts, actualPv, prediction, cloudClasses, nowSeconds) {
    const ratiosByClass = {all: [], clear: [], broken: [], overcast: []};

    hourStarts.forEach((hourStart, index) => {
        const isCompletedHour = hourStart + 3600 <= nowSeconds;
        const predicted = prediction[index];
        const cloudClass = cloudClasses[index];
        if (!isCompletedHour || actualPv[index] == null || cloudClass == null) {
            return;
        }
        if (predicted == null || predicted < UNCERTAINTY_MIN_PREDICTION_W) {
            return;
        }

        const ratio = actualPv[index] / predicted;
        ratiosByClass.all.push(ratio);
        ratiosByClass[cloudClass].push(ratio);
    });

    if (ratiosByClass.all.length === 0) {
        return null;
    }

    const toFactors = ratios => {
        const sorted = [...ratios].sort((left, right) => left - right);
        return {low: quantile(sorted, UNCERTAINTY_LOW_QUANTILE), high: quantile(sorted, UNCERTAINTY_HIGH_QUANTILE)};
    };

    const factors = {all: toFactors(ratiosByClass.all)};
    for (const cloudClass of CLOUD_CLASSES) {
        const ratios = ratiosByClass[cloudClass];
        factors[cloudClass] = ratios.length >= UNCERTAINTY_MIN_CLASS_HOURS ? toFactors(ratios) : factors.all;
    }

    return factors;
}

/**
 * Picks the verdict from the share of the remaining forecast energy that falls into 'broken' hours.
 * Returns 'unreliable' above VERDICT_UNRELIABLE_SHARE, 'partly' above VERDICT_PARTLY_SHARE, otherwise 'stable'
 * (also when no forecast energy remains).
 *
 * @param {number} brokenWh     Forecast energy in broken hours
 * @param {number} remainingWh  Total remaining forecast energy
 * @returns {string}
 */
function forecastVerdict(brokenWh, remainingWh) {
    const brokenShare = remainingWh > 0 ? brokenWh / remainingWh : 0;

    if (brokenShare > VERDICT_UNRELIABLE_SHARE) {
        return 'unreliable';
    }
    return brokenShare > VERDICT_PARTLY_SHARE ? 'partly' : 'stable';
}

/**
 * Aggregates the forecast per calendar day, for every day that still has forecast hours (today first).
 *
 * Per day:
 * - expectedWh: measured PV of today's completed hours + forecast of the current and remaining hours
 * - lowWh / highWh: the same, with the remaining hours scaled by their class's low / high factor; hours without a
 *   cloud class use the overall factors; null when no factors could be learned
 * - dayType: cloud class with the largest share of the predicted energy of the whole day (incl. past hours),
 *   null if the day has no predicted energy
 * - verdict: see forecastVerdict, based on the remaining hours only
 *
 * @param {string[]} times       Hour timestamps
 * @param {number[]} hourStarts  Hour start times (s)
 * @param {{actualPv: Array<?number>, prediction: Array<?number>, forecast: Array<?number>,
 *          cloudClasses: Array<?string>, factors: ?Object}} series
 * @param {number}   nowSeconds
 * @returns {Array<{day: string, expectedWh: number, lowWh: ?number, highWh: ?number, dayType: ?string,
 *                  verdict: string}>}
 */
function summarizeForecastDays(times, hourStarts, series, nowSeconds) {
    const {actualPv, prediction, forecast, cloudClasses, factors} = series;
    const dayTotals = new Map();

    times.forEach((time, index) => {
        const dayKey = dayOf(time);
        if (!dayTotals.has(dayKey)) {
            dayTotals.set(dayKey, {
                hasForecast: false, measuredWh: 0, remainingWh: 0, lowWh: 0, highWh: 0, brokenWh: 0,
                energyByClass: {clear: 0, broken: 0, overcast: 0},
            });
        }
        const totals = dayTotals.get(dayKey);
        const cloudClass = cloudClasses[index];

        if (prediction[index] != null && cloudClass != null) {
            totals.energyByClass[cloudClass] += prediction[index];
        }

        const isCompletedHour = hourStarts[index] + 3600 <= nowSeconds;
        if (isCompletedHour && actualPv[index] != null) {
            totals.measuredWh += actualPv[index];
        }

        const forecastWh = forecast[index];
        if (forecastWh == null) {
            return;
        }
        totals.hasForecast = true;
        totals.remainingWh += forecastWh;
        if (cloudClass === 'broken') {
            totals.brokenWh += forecastWh;
        }
        if (factors) {
            const classFactors = factors[cloudClass] || factors.all;
            totals.lowWh += forecastWh * classFactors.low;
            totals.highWh += forecastWh * classFactors.high;
        }
    });

    return [...dayTotals]
        .filter(([, totals]) => totals.hasForecast)
        .map(([dayKey, totals]) => {
            const dominantClass = CLOUD_CLASSES.reduce((best, cloudClass) =>
                totals.energyByClass[cloudClass] > totals.energyByClass[best] ? cloudClass : best);

            return {
                day: dayKey,
                expectedWh: totals.measuredWh + totals.remainingWh,
                lowWh: factors ? totals.measuredWh + totals.lowWh : null,
                highWh: factors ? totals.measuredWh + totals.highWh : null,
                dayType: totals.energyByClass[dominantClass] > 0 ? dominantClass : null,
                verdict: forecastVerdict(totals.brokenWh, totals.remainingWh),
            };
        });
}

/**
 do * Highest measured daily PV yield (Wh) among the completed days of the history, i.e. all days before today.
 * Hours without telemetry count as 0. Returns null if there is no completed day with measured PV.
 *
 * @param {string[]}       times       Hour timestamps
 * @param {number[]}       hourStarts  Hour start times (s)
 * @param {Array<?number>} actualPv    Measured hourly mean PV (W)
 * @param {number}         nowSeconds
 * @returns {?number}
 */
function findBestRecentDayWh(times, hourStarts, actualPv, nowSeconds) {
    const currentIndex = findCurrentHourIndex(hourStarts, nowSeconds);
    if (currentIndex < 0) {
        return null;
    }

    const today = dayOf(times[currentIndex]);
    const yieldByDay = new Map();

    times.forEach((time, index) => {
        const dayKey = dayOf(time);
        if (dayKey >= today || actualPv[index] == null) {
            return;
        }
        yieldByDay.set(dayKey, (yieldByDay.get(dayKey) || 0) + actualPv[index]);
    });

    const bestDayWh = Math.max(0, ...yieldByDay.values());
    return bestDayWh > 0 ? bestDayWh : null;
}

/**
 * Runs the full forecast pipeline: per-string fit, prediction, nowcast and per-day uncertainty summary.
 *
 * Returns null if the per-string model cannot be fitted (no or too little per-string telemetry). Otherwise:
 * - prediction: model output for every hour (a backtest for the past), without nowcast
 * - forecast: current and future hours only, nowcast applied
 * - nowcastRatio: measured / predicted over the lookback window, null while the nowcast is inactive
 * - days: result of summarizeForecastDays
 *
 * @param {{times: string[], hourStarts: number[], actualPv: Array<?number>, cloudCover: Array<?number>,
 *          stringPower: Array<Array<?number>>, stringRadiation: Array<Array<?number>>}} inputs
 * @param {?Object} nowcastWindow  From /api/nowcast, may be null
 * @param {number}  nowSeconds
 */
function computePvForecast(inputs, nowcastWindow, nowSeconds) {
    const {times, hourStarts, actualPv, cloudCover, stringPower, stringRadiation} = inputs;

    const models = fitStringModels(times, stringPower, stringRadiation);
    if (!models) {
        return null;
    }

    const prediction = predictPv(times, models, stringRadiation);
    const baseForecast = prediction.map((value, index) => hourStarts[index] + 3600 > nowSeconds ? value : null);
    const nowcastRatio = computeNowcastRatio(times, hourStarts, prediction, nowcastWindow, nowSeconds);
    const forecast = applyNowcast(hourStarts, baseForecast, nowcastRatio, nowSeconds);

    const cloudClasses = classifyCloudCover(cloudCover);
    const factors = learnUncertaintyFactors(hourStarts, actualPv, prediction, cloudClasses, nowSeconds);
    const days = summarizeForecastDays(
        times, hourStarts, {actualPv, prediction, forecast, cloudClasses, factors}, nowSeconds
    );

    return {prediction, forecast, nowcastRatio, days};
}
