const maxLivePoints = 90;
const LIVE_POLL_INTERVAL_SECONDS = 2;

let historyData = {times: [], pv: [], load: [], bat: [], meter: []};
let sankeyChart = null;
let liveChart = null;
let latestLiveSoc = null;


/**
 * Builds the x-axis values for the live chart as seconds relative to now.
 * The newest sample is at 0, older samples are negative in steps of the poll interval.
 *
 * @param {number} count  Number of samples
 * @returns {number[]}    E.g. count = 3 -> [-4, -2, 0]
 */
function getRelativeTimes(count) {
    const relativeTimes = [];

    for (let index = 0; index < count; index++) {
        relativeTimes.push(-(count - 1 - index) * LIVE_POLL_INTERVAL_SECONDS);
    }

    return relativeTimes;
}

/**
 * Formats a power value with an optional direction hint.
 * Returns '--' for missing values; the hint is only appended for non-zero values.
 *
 * @param {?number} value          Power in W
 * @param {string}  positiveHint   Suffix for values > 0 (may be empty)
 * @param {string}  negativeHint   Suffix for values < 0 (may be empty)
 */
function formatPowerWithDirection(value, positiveHint = '', negativeHint = '') {
    if (value == null) {
        return '--';
    }

    let directionHint = '';
    if (value > 0) {
        directionHint = positiveHint;
    } else if (value < 0) {
        directionHint = negativeHint;
    }

    return formatUnit(value, 'W') + directionHint;
}

/**
 * Creates a uPlot series definition for a power line.
 *
 * @param {string} label       Legend label
 * @param {string} color       Stroke color
 * @param {string} positiveHint Legend suffix for positive values
 * @param {string} negativeHint Legend suffix for negative values
 */
function createPowerSeries(label, color, positiveHint = '', negativeHint = '') {
    return {
        label,
        stroke: color,
        width: 2,
        value: (plot, value) => formatPowerWithDirection(value, positiveHint, negativeHint)
    };
}

/**
 * Creates the live line chart (PV, battery, consumption, grid) inside the given container.
 * The x-axis shows seconds before now; the battery series is hidden by default.
 * The chart is sized to the container and follows its resizes.
 *
 * @param {string} containerId  DOM id of the chart container
 * @returns {uPlot}
 */
function createLiveChart(containerId) {
    const container = document.getElementById(containerId);

    const options = {
        width: container.clientWidth || 600,
        height: 150,
        cursor: {drag: {x: false, y: false}},
        scales: {x: {time: false}},
        axes: [
            {...UPLOT_AXIS, values: (plot, tickValues) => tickValues.map(tick => -tick + 's')},
            {...UPLOT_AXIS, size: 55}
        ],
        series: [
            {
                label: t('series.time'),
                value: (plot, value) => t('legend.ago', {value: value == null ? '--' : -value + 's'})
            },
            createPowerSeries(t('kpi.pv'), '#ffd100'),
            {
                ...createPowerSeries(t('series.battery'), '#11dd00',
                    ` (${t('hint.discharging')})`, ` (${t('hint.charging')})`),
                show: false
            },
            createPowerSeries(t('series.consumption'), '#c94545'),
            createPowerSeries(t('series.grid'), '#6c019e', ` (${t('hint.feeding_in')})`, ` (${t('hint.drawing')})`)
        ]
    };

    const chart = new uPlot(options, [[], [], [], [], []], container);
    fitToContainer(chart, container);

    return chart;
}

/**
 * Sets up all live-tab widgets and starts the polling loops.
 * Live polling only starts after the live chart was prefilled with history,
 * so the first drawn frame already contains past samples (also if prefilling fails).
 */
function initializeDashboard() {
    sankeyChart = new SankeyChart('powerflow-chart');
    liveChart = createLiveChart('chart-live-line');

    prefillLiveChart().finally(() => {
        setInterval(updateDashboard, LIVE_POLL_INTERVAL_SECONDS * 1000);
        updateDashboard();
    });

    updateGridTotals();
    setInterval(updateGridTotals, 10000);

    updateDailyStats();
    setInterval(updateDailyStats, 30000);

    updateTotalStats();
    setInterval(updateTotalStats, 300000);

    initializeWeatherChart();
}

/**
 * Loads the most recent telemetry samples into the live chart buffer.
 * Leaves the buffer untouched if the response is empty; errors are logged, never thrown.
 *
 * @returns {Promise<void>}
 */
function prefillLiveChart() {
    return fetch('/api/data/telemetry?last=' + (maxLivePoints - 1))
        .then(response => response.json())
        .then(data => {
            if (!data || !data.t) {
                return;
            }

            historyData = {
                times: data.t,
                pv: data.pv_input_power,
                load: data.load_combined_power,
                bat: data.battery_power,
                meter: data.meter_power
            };
        })
        .catch(error => console.error("Failed to prefill the live chart:", error));
}

function setText(elementId, text) {
    document.getElementById(elementId).innerText = text;
}

function updateTotalStats() {
    fetch('/api/total_stats')
        .then(response => response.json())
        .then(data => {
            setText('val-total-pv', formatUnit(data.pv_kwh, 'kWh', 1));
            setText('val-self-sufficiency', formatUnit(data.self_sufficiency_pct, '%', 1));
            setText('val-self-consumption', formatUnit(data.self_consumption_pct, '%', 1));
            setText('val-battery-cycles', data.battery_cycles == null ? '--' : formatNumber(data.battery_cycles, 1));
        })
        .catch(error => console.error("Failed to fetch the total stats:", error));
}

function updateGridTotals() {
    fetch('/api/grid_totals')
        .then(response => response.json())
        .then(data => {
            setText('val-grid-out', formatUnit(data.grid_out_kwh, 'kWh', 1));
            setText('val-grid-in', formatUnit(data.grid_in_kwh, 'kWh', 1));
            setText('val-self-consumed', formatUnit(data.self_consumed_kwh, 'kWh', 1));
            setText('val-earnings', formatCurrency(data.earnings));
            setText('val-expenses', formatCurrency(data.expenses));
            setText('val-savings', formatCurrency(data.savings));
        })
        .catch(error => console.error("Failed to fetch the grid totals:", error));
}

function updateDailyStats() {
    fetch('/api/daily_stats')
        .then(response => response.json())
        .then(data => {
            setText('val-today-pv', formatUnit(data.pv_kwh, 'kWh', 2));
            setText('val-today-load', formatUnit(data.load_kwh, 'kWh', 2));
            setText('val-today-grid-in', formatUnit(data.grid_in_kwh, 'kWh', 2));
            setText('val-today-grid-out', formatUnit(data.grid_out_kwh, 'kWh', 2));
        })
        .catch(error => console.error("Failed to fetch the daily stats:", error));
}

/**
 * Returns markup referencing a symbol from the inline SVG sprite in index.html.
 *
 * @param {string} symbolId   ID of the <symbol> to reference.
 * @param {string} className  CSS classes applied to the <svg> element.
 */
function spriteSvg(symbolId, className) {
    return `<svg class="${className}"><use href="#${symbolId}"/></svg>`;
}

/**
 * Renders the connectivity chain "browser -- server -- inverter" in the status badge.
 * Each link is shown as intact or broken. If the server is unreachable, the inverter
 * link is shown as unknown, since its state cannot be determined.
 *
 * @param {boolean} serverReachable  Whether the /api/live request succeeded.
 * @param {boolean} inverterConnected Whether the server reports an inverter connection.
 */
function updateStatusBadge(serverReachable, inverterConnected) {
    const statusElement = document.getElementById('status');

    const linkHtml = (state) => spriteSvg(`link-${state}`, `link-${state}`);

    const serverLinkState = serverReachable ? 'up' : 'down';
    let inverterLinkState = 'unknown';
    if (serverReachable) {
        inverterLinkState = inverterConnected ? 'up' : 'down';
    }

    statusElement.innerHTML =
        `<span title="${t('status.browser')}">${spriteSvg('icon-laptop', '')}</span>` + linkHtml(serverLinkState) +
        `<span title="${t('status.server')}">${spriteSvg('icon-server', '')}</span>` + linkHtml(inverterLinkState) +
        `<span title="${t('status.inverter')}">${spriteSvg('icon-inverter', '')}</span>`;

    document.dispatchEvent(new CustomEvent('server-reachability', {detail: {serverReachable}}));

    const allUp = serverReachable && inverterConnected;
    statusElement.className = "status-badge " + (allUp ? "status-online" : "status-offline");
    let statusKey = 'status.server_unreachable';
    if (allUp) {
        statusKey = 'status.connected';
    } else if (serverReachable) {
        statusKey = 'status.inverter_disconnected';
    }
    statusElement.title = t(statusKey);
}

/**
 * Builds the secondary PV line listing the individual string powers (e.g. "1200 / 800 W").
 * Returns an empty string if there is at most one string; missing values are shown as '--'.
 *
 * @param {Object} data  Live sample containing keys like pv1_power, pv2_power, ...
 */
function formatPvStrings(data) {
    const stringKeys = Object.keys(data)
        .filter(key => /^pv\d+_power$/.test(key))
        .sort();

    if (stringKeys.length <= 1) {
        return '';
    }

    return stringKeys.map(key => (data[key] == null ? '--' : formatNumber(data[key]))).join(' / ') + ' W';
}

/**
 * Returns the text color for the battery power value depending on its direction.
 * > 0 discharging, < 0 charging, 0 idle.
 */
function getBatteryPowerColor(batteryPower) {
    if (batteryPower > 0) {
        return '#ffb499';
    }

    if (batteryPower < 0) {
        return '#d0ffc6';
    }

    return '#c7c8cc';
}

/**
 * Fills the live KPI cards from one sample.
 * - PV shows the total plus a secondary line with the individual strings, only if more than one string exists.
 * - Grid shows the absolute value; the title switches between grid import and feed-in.
 * - Battery power is colored by direction (discharging / charging / idle).
 */
function updateKpis(data, pvPower, loadPower, batteryPower, meterPower) {
    const isGridImport = meterPower < 0;
    const meterTitleElement = document.getElementById('title-meter');
    const batteryPowerElement = document.getElementById('val-bat-pwr');

    setText('val-pv', formatUnit(pvPower, 'W'));
    setText('val-pv-strings', formatPvStrings(data));
    setText('val-load', formatUnit(loadPower, 'W'));
    setText('val-meter', formatUnit(Math.abs(meterPower), 'W'));

    meterTitleElement.innerText = isGridImport ? t('kpi.grid_import') : t('kpi.grid_export');
    meterTitleElement.style.color = isGridImport ? "#b89c94" : "#a2b894";

    batteryPowerElement.innerText = formatUnit(batteryPower, 'W');
    batteryPowerElement.style.color = getBatteryPowerColor(batteryPower);
}

/**
 * Converts a 0..1 fraction into a two-digit hex color channel.
 */
function toHexChannel(fraction) {
    return Math.round(fraction * 255).toString(16).padStart(2, '0');
}

/**
 * Shows the SoC percentage and paints the battery card as a fill bar up to the SoC.
 * The fill color fades from red (0 %) to green (100 %); the edge is softened over +-5 %.
 *
 * @param {number} soc  State of charge in percent (0..100)
 */
function updateBatteryCard(soc) {
    const redChannel = toHexChannel((100 - soc) / 100);
    const greenChannel = toHexChannel(soc / 100);
    const fillColor = '#' + redChannel + greenChannel + '00aa';

    setText('val-bat-soc', soc + "%");

    document.getElementById('kpi-battery').style.background =
        'linear-gradient(to right, ' +
        fillColor + ' 0% ' + (soc - 5) + '%, ' +
        '#000000aa ' + (soc + 5) + '% 100%)';
}

/**
 * Appends one sample to the live chart buffer and redraws the chart.
 * The buffer keeps at most maxLivePoints samples; the oldest one is dropped when full.
 */
function pushLiveSample(timestamp, pvPower, loadPower, batteryPower, meterPower) {
    historyData.times.push(timestamp);
    historyData.pv.push(pvPower);
    historyData.load.push(loadPower);
    historyData.bat.push(batteryPower);
    historyData.meter.push(meterPower);

    if (historyData.times.length > maxLivePoints) {
        historyData.times.shift();
        historyData.pv.shift();
        historyData.load.shift();
        historyData.bat.shift();
        historyData.meter.shift();
    }

    // Series order must match createLiveChart: PV, battery, consumption, grid.
    liveChart.setData([
        getRelativeTimes(historyData.times.length),
        historyData.pv,
        historyData.bat,
        historyData.load,
        historyData.meter
    ]);
}

/**
 * Polls /api/live once and refreshes all live-tab widgets (status, KPIs, battery, Sankey, live chart).
 * Missing values are treated as 0. The SoC is only updated while the inverter is connected,
 * so other modules keep the last valid value during outages.
 */
function updateDashboard() {
    fetch('/api/live')
        .then(response => response.json())
        .then(data => {
            const soc = data.battery_soc || 0;
            const pvPower = data.pv_input_power || 0;
            const loadPower = data.load_combined_power || 0;
            const batteryPower = data.battery_power || 0;
            const meterPower = data.meter_power || 0;

            updateStatusBadge(true, data.connected);

            if (data.connected) {
                latestLiveSoc = soc;
            }

            updateKpis(data, pvPower, loadPower, batteryPower, meterPower);
            updateBatteryCard(soc);
            sankeyChart.setData(computeSankeyLinks(pvPower, loadPower, batteryPower, meterPower));
            pushLiveSample(data.timestamp, pvPower, loadPower, batteryPower, meterPower);
        })
        .catch(error => {
            updateStatusBadge(false, false);
            console.error("Failed to fetch the live data:", error);
        });
}
