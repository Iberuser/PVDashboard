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
        cursor: { drag: { x: false, y: false } },
        scales: {
            x: { time: true },
            W: { range: (u, min, max) => [0, Math.max(1000, max || 0)] },
            pct: { range: [0, 100] },
            temp: { range: (u, min, max) => [Math.min(0, min ?? 0) - 2, (max ?? 20) + 2] },
            mm: { range: (u, min, max) => [0, Math.max(4, (max || 0) * 2)] },
        },
        axes: [
            { ...axis },
            { ...axis, scale: 'W', size: 55, values: (u, vals) => vals.map(v => v + ' W') },
            { ...axis, scale: 'pct', side: 1, size: 45, grid: { show: false }, values: (u, vals) => vals.map(v => v + '%') },
        ],
        series: [
            { label: 'Zeit', value: '{DD}.{MM}. {HH}:{mm}' },
            { label: 'Niederschlag', scale: 'mm', stroke: '#3b82f6', fill: '#3b82f680', width: 1,
              paths: uPlot.paths.bars({ size: [0.8, 20] }), points: { show: false }, value: fmt('mm', 1) },
            { label: 'Bewölkung', scale: 'pct', stroke: '#94a3b8', width: 1.5, dash: [4, 3], value: fmt('%') },
            { label: 'Temperatur', scale: 'temp', stroke: '#f97316', width: 1.5, value: fmt('°C', 1) },
            { label: 'PV', scale: 'W', stroke: '#ffd100', fill: '#ffd10022', width: 2, value: fmt('W') },
            { label: 'Akku SoC', scale: 'pct', stroke: '#11dd00', width: 2, value: fmt('%') },
        ],
        hooks: { draw: [nowLine] },
    };
    const chart = new uPlot(opts, [[], [], [], [], [], []], container);
    fitToContainer(chart, container);
    return chart;
}

async function updateWeatherChart() {
    const { lat, lon } = getWeatherLocation();
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}`
        + '&hourly=temperature_2m,cloud_cover,precipitation&models=dwd_icon_seamless'
        + '&timezone=Europe%2FBerlin&past_days=5&forecast_days=3';
    try {
        const [weather, pvData] = await Promise.all([
            fetch(url).then(r => r.json()),
            fetch('/api/data/hourly_pv?days=5').then(r => r.json()),
        ]);
        const h = weather.hourly;
        if (!h || !h.time) return;

        const pvMap = new Map(), socMap = new Map();
        (pvData.t || []).forEach((t, i) => { pvMap.set(t, pvData.pv[i]); socMap.set(t, pvData.soc[i]); });

        weatherChart.setData([
            h.time.map(t => new Date(t).getTime() / 1000),
            h.precipitation,
            h.cloud_cover,
            h.temperature_2m,
            h.time.map(t => pvMap.has(t) ? pvMap.get(t) : null),
            h.time.map(t => socMap.has(t) ? socMap.get(t) : null),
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
