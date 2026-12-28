const WEATHER_DEFAULT_LOCATION = window.WEATHER_LOCATION || { lat: 50.0000, lon: 7.0000 };
const DEFAULT_STRING_ORIENTATIONS = [{ key: 'pv1_power', tilt: 30, azimuth: 0 }];

const FIT_DAYS = 7; // used for pv-production calibration
const FORECAST_DAYS = 3;
const WEATHER_REFRESH_MS = 15 * 60 * 1000;
const NOWCAST_REFRESH_MS = 5 * 60 * 1000;
const displayPastDays = () => window.matchMedia('(max-width: 768px)').matches ? 1 : 5;

const LOAD_PROFILE_DAYS = 7;
const CHARGE_LIMITS = [[90, 1600], [80, 3000], [0, 5000]];
const DISCHARGE_LIMITS = [[20, 5000], [10, 1500], [0, 0]];
const SOC_SIMULATION_SUBSTEPS = 12;
const powerLimit = (limits, soc) => limits.find(([minSoc]) => soc >= minSoc)[1];

let weatherChart = null;
let forecastInputs = null;

/**
 * Weather location: a valid {lat, lon} from localStorage ("weatherLocation") overrides the server default.
 * Invalid or unparsable stored values are ignored.
 */
function getWeatherLocation() {
    try {
        const stored = JSON.parse(localStorage.getItem('weatherLocation'));
        if (stored && isFinite(stored.lat) && isFinite(stored.lon)) {
            return stored;
        }
    } catch (error) {
        // Corrupt localStorage entry, fall back to the default location
    }
    return WEATHER_DEFAULT_LOCATION;
}

const getStringOrientations = () =>
    Array.isArray(window.PV_STRING_ORIENTATIONS) && window.PV_STRING_ORIENTATIONS.length > 0
        ? window.PV_STRING_ORIENTATIONS
        : DEFAULT_STRING_ORIENTATIONS;

/**
 * Draw hook: dashed vertical line at the current time, skipped if "now" is outside the visible x-range.
 *
 * @param {uPlot} plot
 */
function drawNowLine(plot) {
    const nowSeconds = Date.now() / 1000;
    if (nowSeconds < plot.scales.x.min || nowSeconds > plot.scales.x.max) {
        return;
    }

    const positionX = Math.round(plot.valToPos(nowSeconds, 'x', true));
    const context = plot.ctx;
    context.save();
    context.strokeStyle = '#f8fafc';
    context.lineWidth = 1.5;
    context.setLineDash([6, 4]);
    context.beginPath();
    context.moveTo(positionX, plot.bbox.top);
    context.lineTo(positionX, plot.bbox.top + plot.bbox.height);
    context.stroke();
    context.restore();
}

/**
 * X-axis tick labels "HH:MM", with the date (locale day/month order) added below the first tick of every new day.
 */
function formatTimeAxisTicks(plot, tickValues) {
    const pad = number => String(number).padStart(2, '0');
    let previousDay = null;

    return tickValues.map(tickValue => {
        const date = new Date(tickValue * 1000);
        const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
        const day = date.toDateString();
        const isNewDay = day !== previousDay;
        previousDay = day;
        return isNewDay ? `${time}\n${formatDayMonth(date)}` : time;
    });
}

/**
 * Gradient fill for the cloud series, fading out toward the bottom.
 * Falls back to a flat fill while the plot box is not laid out yet.
 */
function cloudFill(plot) {
    if (!plot.bbox || !isFinite(plot.bbox.top) || !isFinite(plot.bbox.height)) {
        return 'rgba(255, 255, 255, 0.08)';
    }
    const gradient = plot.ctx.createLinearGradient(0, plot.bbox.top, 0, plot.bbox.top + plot.bbox.height);
    gradient.addColorStop(0, 'rgba(255, 255, 255, 0.2)');
    gradient.addColorStop(0.8, 'rgba(255, 255, 255, 0)');
    return gradient;
}

/**
 * Creates the weather / forecast chart (rain, clouds, temperature, PV, radiation, battery SoC).
 * Measured series and their forecast counterparts (PV / PV forecast, battery / battery forecast) share one legend row:
 * the measured row shows the forecast value where no measurement exists, and toggling it toggles both.
 *
 * @param {string} containerId  DOM id of the chart container
 * @returns {uPlot}
 */
function createWeatherChart(containerId) {
    const container = document.getElementById(containerId);
    const formatValue = (unit, digits = 0) => (plot, value) => formatUnit(value, unit, digits);

    const withForecastFallback = unit => (plot, value, seriesIndex, dataIndex) => {
        const shownValue = value ?? (dataIndex == null ? null : plot.data[seriesIndex + 1][dataIndex]);
        return formatUnit(shownValue, unit);
    };

    // Measured series index → forecast series index sharing its legend row
    const MERGED_SERIES = { 4: 5, 7: 8 };
    const hideMergedLegend = plot => hideLegendRows(plot, Object.values(MERGED_SERIES));
    const syncMergedVisibility = (plot, seriesIndex) => {
        const forecastIndex = MERGED_SERIES[seriesIndex];
        if (forecastIndex != null && plot.series[forecastIndex].show !== plot.series[seriesIndex].show) {
            plot.setSeries(forecastIndex, { show: plot.series[seriesIndex].show });
        }
    };

    const formatLegendTime = (plot, value) => {
        if (value == null) {
            return '--';
        }
        const date = new Date(value * 1000);
        return t('legend.weekday_hour', { weekday: formatWeekday(date, 'long'), hour: date.getHours() });
    };

    const freezingPoint = convertTemperature(0);

    const options = {
        width: container.clientWidth || 600,
        height: 250,
        cursor: { drag: { x: true, y: false } },
        plugins: [touchZoomPlugin()],
        scales: {
            x: { time: true },
            W: { range: (plot, min, max) => [0, Math.max(1000, max || 0)] },
            pct: { range: [0, 100] },
            temp: {
                range: (plot, min, max) =>
                    [Math.min(freezingPoint, min ?? freezingPoint) - 2, (max ?? convertTemperature(20)) + 2],
            },
            mm: { range: (plot, min, max) => [0, Math.max(convertPrecipitation(4), (max || 0) * 2)] },
            rad: { range: (plot, min, max) => [0, Math.max(1000, max || 0)] },
        },
        axes: [
            { ...UPLOT_AXIS, size: 50, values: formatTimeAxisTicks },
            {
                ...UPLOT_AXIS, scale: 'W', size: 55,
                values: (plot, tickValues) => tickValues.map(tick => formatUnit(tick / 1000, 'kW', 1, 0)),
            },
            {
                ...UPLOT_AXIS, scale: 'pct', side: 1, size: 45, grid: { show: false },
                values: (plot, tickValues) => tickValues.map(tick => tick + '%'),
            },
        ],
        series: [
            { label: t('series.time'), value: formatLegendTime },
            {
                label: t('series.rain'), scale: 'mm', stroke: '#3b82f6', fill: '#3b82f680', width: 1,
                paths: uPlot.paths.bars({ size: [0.8, 20] }), points: { show: false },
                value: formatValue(PRECIPITATION_SYMBOL, PRECIPITATION_DIGITS),
            },
            {
                label: t('series.clouds'), scale: 'pct', stroke: '#94a3b8', width: 1.5, dash: [4, 3],
                value: formatValue('%'), fill: cloudFill,
            },
            {
                label: t('series.temperature'), scale: 'temp', stroke: '#f97316', width: 1.5, show: false,
                value: formatValue(TEMPERATURE_SYMBOL, 1),
            },
            { label: t('kpi.pv'), scale: 'W', stroke: '#ffd100', width: 2, value: withForecastFallback('W') },
            {
                label: t('series.pv_forecast'), scale: 'W', stroke: '#ffd100', width: 2, dash: [6, 4],
                value: formatValue('W'),
            },
            {
                label: t('series.radiation'), scale: 'rad', stroke: '#fb923c', width: 1.5, show: false,
                value: formatValue('W/m²'),
            },
            { label: t('series.battery'), scale: 'pct', stroke: '#11dd00', width: 2, value: withForecastFallback('%') },
            {
                label: t('series.battery_forecast'), scale: 'pct', stroke: '#11dd00', width: 2, dash: [6, 4],
                value: formatValue('%'),
            },
        ],
        hooks: { draw: [drawNowLine], init: [hideMergedLegend], setSeries: [syncMergedVisibility] },
    };

    const chart = new uPlot(options, [[], [], [], [], [], [], [], [], []], container);
    fitToContainer(chart, container);
    return chart;
}

/**
 * Mean load per hour of day over the last LOAD_PROFILE_DAYS days.
 * Hours without any load sample are null (the SoC simulation stops there).
 *
 * @param {{t: string[], load: Array<?number>}} history  From /api/data/hourly_pv
 * @param {number} nowSeconds
 * @returns {Array<?number>}  24 values (W)
 */
function buildLoadProfile(history, nowSeconds) {
    const sums = new Array(24).fill(0);
    const counts = new Array(24).fill(0);
    const cutoffSeconds = nowSeconds - LOAD_PROFILE_DAYS * 86400;

    (history.t || []).forEach((time, index) => {
        const load = history.load ? history.load[index] : null;
        if (load == null || new Date(time).getTime() / 1000 < cutoffSeconds) {
            return;
        }
        const hour = hourOfDay(time);
        sums[hour] += load;
        counts[hour]++;
    });

    return sums.map((sum, hour) => counts[hour] ? sum / counts[hour] : null);
}

/**
 * Simulates the battery SoC from now on, using the PV forecast and the hourly load profile.
 * Charge / discharge power is limited by SoC-dependent limits and the round-trip efficiency is split as √η per
 * direction. Each hour is simulated in SOC_SIMULATION_SUBSTEPS steps so the limits follow the changing SoC.
 *
 * Special cases:
 * - The current hour only counts with its remaining fraction.
 * - All values are null without battery capacity, without a start SoC or if "now" is outside the time axis.
 * - The simulation stops at the first hour without forecast or load profile value.
 *
 * @returns {Array<?number>}  SoC (%) at the start of each hour
 */
function simulateSoc(times, hourStarts, pvForecast, loadProfile, startSoc, nowSeconds) {
    const capacityWh = (window.BATTERY_CAPACITY_KWH || 0) * 1000;
    const directionalEfficiency = Math.sqrt(window.BATTERY_ROUNDTRIP_EFFICIENCY || 1);
    const socForecast = new Array(hourStarts.length).fill(null);
    const startIndex = findCurrentHourIndex(hourStarts, nowSeconds);
    if (capacityWh <= 0 || startIndex < 0 || startSoc == null) {
        return socForecast;
    }

    let soc = startSoc;
    socForecast[startIndex] = soc;

    for (let index = startIndex; index < hourStarts.length - 1; index++) {
        const load = loadProfile[hourOfDay(times[index])];
        if (pvForecast[index] == null || load == null) {
            break;
        }

        const hourFraction = index === startIndex ? (hourStarts[index] + 3600 - nowSeconds) / 3600 : 1;
        const netPower = pvForecast[index] - load;

        for (let step = 0; step < SOC_SIMULATION_SUBSTEPS; step++) {
            const batteryPower = netPower > 0
                ? Math.min(netPower, powerLimit(CHARGE_LIMITS, soc))
                : -Math.min(-netPower, powerLimit(DISCHARGE_LIMITS, soc));
            const storedPower = batteryPower > 0
                ? batteryPower * directionalEfficiency
                : batteryPower / directionalEfficiency;

            soc += storedPower * hourFraction / SOC_SIMULATION_SUBSTEPS / capacityWh * 100;
            soc = Math.min(100, Math.max(0, soc));
        }

        socForecast[index + 1] = Math.round(soc * 10) / 10;
    }

    return socForecast;
}

/**
 * Open-Meteo request for one PV string's tilted irradiance (DWD ICON seamless, past FIT_DAYS + FORECAST_DAYS).
 * With includeWeather, temperature, cloud cover and precipitation are requested as well (needed only once).
 */
function buildOpenMeteoUrl(location, orientation, includeWeather) {
    const variables = includeWeather
        ? 'temperature_2m,cloud_cover,precipitation,global_tilted_irradiance'
        : 'global_tilted_irradiance';

    return `https://api.open-meteo.com/v1/forecast?latitude=${location.lat}&longitude=${location.lon}`
        + `&hourly=${variables}&tilt=${orientation.tilt}&azimuth=${orientation.azimuth}`
        + `&models=dwd_icon_seamless&timezone=Europe%2FBerlin&past_days=${FIT_DAYS}&forecast_days=${FORECAST_DAYS}`;
}

const fetchJson = url => fetch(url).then(response => response.json());

/**
 * Maps hourly history values onto the Open-Meteo time axis; hours without telemetry are null.
 */
function alignToTimes(times, historyTimes, values) {
    const valueByTime = new Map(historyTimes.map((time, index) => [time, values ? values[index] : null]));
    return times.map(time => valueByTime.has(time) ? valueByTime.get(time) : null);
}

/**
 * Loads weather (one Open-Meteo request per PV string orientation) and hourly telemetry history, aligned to the
 * Open-Meteo time axis. Returns null if the weather response has no hourly data.
 */
async function loadForecastInputs() {
    const location = getWeatherLocation();
    const orientations = getStringOrientations();

    const [weatherResponses, history] = await Promise.all([
        Promise.all(orientations.map((orientation, index) =>
            fetchJson(buildOpenMeteoUrl(location, orientation, index === 0)))),
        fetchJson(`/api/data/hourly_pv?days=${FIT_DAYS}`),
    ]);

    const weather = weatherResponses[0].hourly;
    if (!weather || !weather.time) {
        return null;
    }

    const times = weather.time;
    const historyTimes = history.t || [];
    const historyStrings = history.strings || {};

    return {
        times,
        hourStarts: times.map(time => new Date(time).getTime() / 1000),
        weather,
        history,
        actualPv: alignToTimes(times, historyTimes, history.pv),
        actualSoc: alignToTimes(times, historyTimes, history.soc),
        cloudCover: weather.cloud_cover,
        stringPower: orientations.map(orientation =>
            alignToTimes(times, historyTimes, historyStrings[orientation.key])),
        stringRadiation: weatherResponses.map(response =>
            alignRadiationToTelemetry(response.hourly?.global_tilted_irradiance || times.map(() => null))),
    };
}

/**
 * Fetches the nowcast lookback window; returns null on errors so the forecast still renders without nowcast.
 */
async function loadNowcastWindow() {
    try {
        return await fetchJson(`/api/nowcast?minutes=${NOWCAST_LOOKBACK_MIN}`);
    } catch (error) {
        console.error('Failed to fetch the nowcast data:', error);
        return null;
    }
}

/**
 * Recomputes the forecast with a fresh nowcast window and updates the forecast card and the chart.
 * Does nothing until the forecast inputs were loaded. With resetScales = false the current zoom is kept
 * (used for the frequent nowcast refresh).
 *
 * @param {boolean} resetScales
 */
async function renderForecast(resetScales) {
    if (!forecastInputs) {
        return;
    }

    const nowcastWindow = await loadNowcastWindow();
    const nowSeconds = Date.now() / 1000;
    const { times, hourStarts, weather, history, actualPv, actualSoc, stringRadiation } = forecastInputs;

    const result = computePvForecast(forecastInputs, nowcastWindow, nowSeconds);
    const forecast = result ? result.forecast : times.map(() => null);
    const bestDayWh = findBestRecentDayWh(times, hourStarts, actualPv, nowSeconds);
    renderForecastCard(result?.days, bestDayWh, result?.nowcastRatio ?? null, nowcastWindow?.cv ?? null);

    const lastSoc = (history.soc || []).filter(value => value != null).slice(-1)[0];
    const startSoc = (typeof latestLiveSoc === 'number') ? latestLiveSoc : lastSoc;
    const loadProfile = buildLoadProfile(history, nowSeconds);
    const socForecast = simulateSoc(times, hourStarts, forecast, loadProfile, startSoc, nowSeconds);

    const startIndex = hourStarts.findIndex(hourStart => hourStart >= nowSeconds - displayPastDays() * 86400);
    const visible = values => values.slice(Math.max(0, startIndex));

    weatherChart.setData([
        visible(hourStarts),
        visible(weather.precipitation.map(convertPrecipitation)),
        visible(weather.cloud_cover),
        visible(weather.temperature_2m.map(convertTemperature)),
        visible(actualPv),
        visible(forecast),
        visible(stringRadiation[0]),
        visible(actualSoc),
        visible(socForecast),
    ], resetScales);
}

/**
 * Reloads weather and telemetry history, then re-renders forecast card and chart (resetting the zoom).
 * Errors are logged; the previously loaded inputs stay in use.
 */
async function updateWeatherChart() {
    try {
        const inputs = await loadForecastInputs();
        if (inputs) {
            forecastInputs = inputs;
        }
        await renderForecast(true);
    } catch (error) {
        console.error('Failed to fetch the weather data:', error);
    }
}

function initializeWeatherChart() {
    weatherChart = createWeatherChart('chart-weather');
    updateWeatherChart();
    setInterval(updateWeatherChart, WEATHER_REFRESH_MS);
    setInterval(() => renderForecast(false).catch(error => console.error('Failed to render the forecast:', error)),
        NOWCAST_REFRESH_MS);
    setInterval(() => weatherChart.redraw(false), 60 * 1000);
}
