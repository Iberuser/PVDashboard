const WEATHER_DEFAULT_LOCATION = window.WEATHER_LOCATION || { lat: 50.0000, lon: 7.0000 };
let weatherChart = null;

function getWeatherLocation() {
    try {
        const stored = JSON.parse(localStorage.getItem('weatherLocation'));
        if (stored && isFinite(stored.lat) && isFinite(stored.lon)) return stored;
    } catch (e) { /* ignore */ }
    return WEATHER_DEFAULT_LOCATION;
}

function createWeatherChart(containerId) {
    const container = document.getElementById(containerId);
    const axis = UPLOT_AXIS;
    const fmt = (unit, digits = 0) => (u, v) => v == null ? '--' : v.toFixed(digits) + ' ' + unit;

    const withForecast = (unit) => (u, v, sIdx, idx) => {
        const val = v ?? (idx == null ? null : u.data[sIdx + 1][idx]);
        return val == null ? '--' : val.toFixed(0) + ' ' + unit;
    };
    const MERGED = { 4: 5, 6: 7, 8: 9 };
    const hideMergedLegend = (u) => hideLegendRows(u, Object.values(MERGED));
    const syncMerged = (u, sIdx) => {
        const f = MERGED[sIdx];
        if (f != null && u.series[f].show !== u.series[sIdx].show) u.setSeries(f, { show: u.series[sIdx].show });
    };

    const nowLine = (u) => {
        const now = Date.now() / 1000;
        const [min, max] = [u.scales.x.min, u.scales.x.max];
        if (now < min || now > max) return;
        const x = Math.round(u.valToPos(now, 'x', true));
        const ctx = u.ctx;
        ctx.save();
        ctx.strokeStyle = '#f8fafc';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(x, u.bbox.top);
        ctx.lineTo(x, u.bbox.top + u.bbox.height);
        ctx.stroke();
        ctx.restore();
    };

    const opts = {
        width: container.clientWidth || 600,
        height: 250,
        cursor: { drag: { x: true, y: false } },
        plugins: [touchZoomPlugin()],
        scales: {
            x: { time: true },
            W: { range: (u, min, max) => [0, Math.max(1000, max || 0)] },
            pct: { range: [0, 100] },
            temp: { range: (u, min, max) => [Math.min(0, min ?? 0) - 2, (max ?? 20) + 2] },
            mm: { range: (u, min, max) => [0, Math.max(4, (max || 0) * 2)] },
        },
        axes: [
            { ...axis, size: 50, values: (u, vals) => {
                const pad = n => String(n).padStart(2, '0');
                let prevDay = null;
                return vals.map(v => {
                    const d = new Date(v * 1000);
                    const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
                    const day = d.toDateString();
                    const newDay = day !== prevDay;
                    prevDay = day;
                    return newDay ? `${time}\n${pad(d.getDate())}.${pad(d.getMonth() + 1)}.` : time;
                });
            } },
            { ...axis, scale: 'W', size: 55, values: (u, vals) => vals.map(v => +(v / 1000).toFixed(1) + ' kW') },
            { ...axis, scale: 'pct', side: 1, size: 45, grid: { show: false }, values: (u, vals) => vals.map(v => v + '%') },
        ],
        series: [
            { label: 'Zeit', value: (u, v) => {
                if (v == null) return '--';
                const d = new Date(v * 1000);
                const wd = d.toLocaleDateString('de-DE', { weekday: 'long' }).replace('.', '');
                return `${wd}\u2003${d.getHours()} Uhr`;
            } },
            { label: 'Regen', scale: 'mm', stroke: '#3b82f6', fill: '#3b82f680', width: 1,
              paths: uPlot.paths.bars({ size: [0.8, 20] }), points: { show: false }, value: fmt('mm', 1) },
            { label: 'Wolken', scale: 'pct', stroke: '#94a3b8', width: 1.5, dash: [4, 3], value: fmt('%'),
              fill: (u) => {
                  if (!u.bbox || !isFinite(u.bbox.top) || !isFinite(u.bbox.height)) return 'rgba(255, 255, 255, 0.08)';
                  const g = u.ctx.createLinearGradient(0, u.bbox.top, 0, u.bbox.top + u.bbox.height);
                  g.addColorStop(0, 'rgba(255, 255, 255, 0.2)');
                  g.addColorStop(0.8, 'rgba(255, 255, 255, 0)');
                  return g;
              } },
            { label: 'Temp.', scale: 'temp', stroke: '#f97316', width: 1.5, show: false, value: fmt('°C', 1) },
            { label: 'PV', scale: 'W', stroke: '#ffd100', width: 2, value: withForecast('W') },
            { label: 'PV-Prognose', scale: 'W', stroke: '#ffd100', width: 2, dash: [6, 4], value: fmt('W') },
            { label: 'Verbr.', scale: 'W', stroke: '#de5353', width: 2, show: false, value: withForecast('W') },
            { label: 'Verbrauch-Prognose', scale: 'W', stroke: '#de5353', width: 2, dash: [6, 4], show: false, value: fmt('W') },
            { label: 'Akku', scale: 'pct', stroke: '#11dd00', width: 2, value: withForecast('%') },
            { label: 'Akku-Prognose', scale: 'pct', stroke: '#11dd00', width: 2, dash: [6, 4], value: fmt('%') },
        ],
        hooks: { draw: [nowLine], init: [hideMergedLegend], setSeries: [syncMerged] },
    };
    const chart = new uPlot(opts, [[], [], [], [], [], [], [], [], [], []], container);
    fitToContainer(chart, container);
    return chart;
}

const FIT_DAYS = 7; // used for pv-production calibration
const displayPastDays = () => window.matchMedia('(max-width: 768px)').matches ? 1 : 5;

const LOAD_PROFILE_DAYS = 7;
const CHARGE_LIMITS = [[90, 1600], [80, 3000], [0, 5000]];
const DISCHARGE_LIMITS = [[20, 5000], [10, 1500], [0, 0]];
const powerLimit = (limits, soc) => limits.find(([minSoc]) => soc >= minSoc)[1];

function buildLoadProfile(pvData, nowS) {
    const sums = new Array(24).fill(0), counts = new Array(24).fill(0);
    const cutoff = nowS - LOAD_PROFILE_DAYS * 86400;
    (pvData.t || []).forEach((t, i) => {
        const l = pvData.load ? pvData.load[i] : null;
        if (l == null || new Date(t).getTime() / 1000 < cutoff) return;
        const hour = Number(t.slice(11, 13));
        sums[hour] += l;
        counts[hour]++;
    });
    return sums.map((s, h) => counts[h] ? s / counts[h] : null);
}

function simulateSoc(times, xs, pvForecast, loadProfile, startSoc, nowS) {
    const capWh = (window.BATTERY_CAPACITY_KWH || 0) * 1000;
    const eta = Math.sqrt(window.BATTERY_ROUNDTRIP_EFFICIENCY || 1);
    const out = new Array(xs.length).fill(null);
    const startIdx = xs.findIndex(x => x <= nowS && nowS < x + 3600);
    if (capWh <= 0 || startIdx < 0 || startSoc == null) return out;

    let soc = startSoc;
    out[startIdx] = soc;
    for (let i = startIdx; i < xs.length - 1; i++) {
        const load = loadProfile[Number(times[i].slice(11, 13))];
        if (pvForecast[i] == null || load == null) break;
        const frac = i === startIdx ? (xs[i] + 3600 - nowS) / 3600 : 1;
        const net = pvForecast[i] - load;
        const SUBSTEPS = 12;
        for (let s = 0; s < SUBSTEPS; s++) {
            const power = net > 0
                ? Math.min(net, powerLimit(CHARGE_LIMITS, soc))
                : -Math.min(-net, powerLimit(DISCHARGE_LIMITS, soc));
            soc += (power > 0 ? power * eta : power / eta) * frac / SUBSTEPS / capWh * 100;
            soc = Math.min(100, Math.max(0, soc));
        }
        out[i + 1] = Math.round(soc * 10) / 10;
    }
    return out;
}

function fitPvFactor(pv, rad) {
    let sumPv = 0, sumRad = 0;
    pv.forEach((p, i) => {
        if (p != null && rad[i] != null && rad[i] > 20) { sumPv += p; sumRad += rad[i]; }
    });
    return sumRad > 0 ? sumPv / sumRad : null;
}

const K_PRIOR_RAD = 500; // W/m² of radiation the global k counts as, pulls sparse hours toward k

// Per hour-of-day factor; captures horizon shading and orientation, blended toward the global k
function fitHourlyPvFactors(times, pv, rad, k) {
    if (k == null) return null;
    const sumPv = new Array(24).fill(0), sumRad = new Array(24).fill(0);
    pv.forEach((p, i) => {
        if (p == null || rad[i] == null || rad[i] <= 0) return;
        const hour = Number(times[i].slice(11, 13));
        sumPv[hour] += p;
        sumRad[hour] += rad[i];
    });
    return sumPv.map((s, h) => (s + K_PRIOR_RAD * k) / (sumRad[h] + K_PRIOR_RAD));
}

const NOWCAST_TAU_S = 2 * 3600;
const NOWCAST_MIN_PEAK_FRAC = 0.25;
const NOWCAST_RATIO_RANGE = [0.3, 1.5];

// Scale upcoming hours by actual/forecast of the current hour, decaying back to 1
function applyNowcast(times, xs, forecast, livePv, nowS) {
    const idx = xs.findIndex(x => x <= nowS && nowS < x + 3600);
    if (idx < 0 || livePv == null || !forecast[idx]) return forecast;
    const day = times[idx].slice(0, 10);
    const peak = Math.max(0, ...forecast.filter((f, i) => f != null && times[i].startsWith(day)));
    if (forecast[idx] < NOWCAST_MIN_PEAK_FRAC * peak) return forecast;
    const r = Math.min(NOWCAST_RATIO_RANGE[1], Math.max(NOWCAST_RATIO_RANGE[0], livePv / forecast[idx]));
    return forecast.map((f, i) => {
        if (f == null || i < idx) return f;
        const dt = Math.max(0, xs[i] + 1800 - nowS);
        return Math.round(f * (1 + (r - 1) * Math.exp(-dt / NOWCAST_TAU_S)));
    });
}

function renderForecastSummary(times, xs, forecast, k) {
    const el = document.getElementById('weather-forecast-summary');
    if (!el) return;
    if (k == null) { el.innerText = 'PV Prognose: keine Daten'; return; }
    const days = new Map();
    forecast.forEach((w, i) => {
        if (w == null) return;
        const day = times[i].slice(0, 10);
        days.set(day, (days.get(day) || 0) + w);
    });
    const parts = [...days].map(([day, wh]) => {
        const label = new Date(day + 'T12:00').toLocaleDateString('de-DE', { weekday: 'short' });
        return `${label}: ${(wh / 1000).toFixed(1)} kWh`;
    });
    el.innerText = parts.join('  |  ');
}

async function updateWeatherChart() {
    const { lat, lon } = getWeatherLocation();
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}`
        + '&hourly=temperature_2m,cloud_cover,precipitation,shortwave_radiation&models=dwd_icon_seamless'
        + `&timezone=Europe%2FBerlin&past_days=${FIT_DAYS}&forecast_days=3`;
    try {
        const [weather, pvData] = await Promise.all([
            fetch(url).then(r => r.json()),
            fetch(`/api/data/hourly_pv?days=${FIT_DAYS}`).then(r => r.json()),
        ]);
        const h = weather.hourly;
        if (!h || !h.time) return;

        const pvMap = new Map(), socMap = new Map(), loadMap = new Map();
        (pvData.t || []).forEach((t, i) => {
            pvMap.set(t, pvData.pv[i]);
            socMap.set(t, pvData.soc[i]);
            loadMap.set(t, pvData.load ? pvData.load[i] : null);
        });

        const xs = h.time.map(t => new Date(t).getTime() / 1000);
        const pv = h.time.map(t => pvMap.has(t) ? pvMap.get(t) : null);
        // Open-Meteo radiation is the mean of the preceding hour, PV "HH:00" is the mean of the following hour
        const rad = h.time.map((t, i) => h.shortwave_radiation[i + 1] ?? null);

        const k = fitPvFactor(pv, rad);
        const nowS = Date.now() / 1000;
        const kHour = fitHourlyPvFactors(h.time, pv, rad, k);
        const baseForecast = xs.map((x, i) => (kHour && x + 3600 > nowS && rad[i] != null) ? Math.round(kHour[Number(h.time[i].slice(11, 13))] * rad[i]) : null);
        const forecast = applyNowcast(h.time, xs, baseForecast, typeof smoothedLivePv === 'number' ? smoothedLivePv : null, nowS);
        renderForecastSummary(h.time, xs, forecast, k);

        const lastSoc = (pvData.soc || []).filter(v => v != null).slice(-1)[0];
        const startSoc = (typeof latestLiveSoc === 'number') ? latestLiveSoc : lastSoc;
        const loadProfile = buildLoadProfile(pvData, nowS);
        const socForecast = simulateSoc(h.time, xs, forecast, loadProfile, startSoc, nowS);
        const loadForecast = xs.map((x, i) => {
            const l = loadProfile[Number(h.time[i].slice(11, 13))];
            return (x + 3600 > nowS && l != null) ? Math.round(l) : null;
        });

        const start = xs.findIndex(x => x >= nowS - displayPastDays() * 86400);
        const cut = arr => arr.slice(Math.max(0, start));
        weatherChart.setData([
            cut(xs),
            cut(h.precipitation),
            cut(h.cloud_cover),
            cut(h.temperature_2m),
            cut(pv),
            cut(forecast),
            cut(h.time.map(t => loadMap.has(t) ? loadMap.get(t) : null)),
            cut(loadForecast),
            cut(h.time.map(t => socMap.has(t) ? socMap.get(t) : null)),
            cut(socForecast),
        ]);
    } catch (err) {
        console.error('Fehler beim Abrufen der Wetterdaten:', err);
    }
}

function initializeWeatherChart() {
    weatherChart = createWeatherChart('chart-weather');
    updateWeatherChart();
    setInterval(updateWeatherChart, 15 * 60 * 1000);
    setInterval(() => weatherChart.redraw(false), 60 * 1000);
}
