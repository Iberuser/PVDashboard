const maxLivePoints = 90;
let historyData = { times: [], pv: [], load: [], bat: [], meter: [] };
let sankeyChart = null;
let liveChart = null;
let latestLiveSoc = null;
let smoothedLivePv = null, smoothedLivePvTs = 0;
const LIVE_PV_TAU_S = 600;


function getRelativeTimes(count) {
    const xs = [];
    for (let i = 0; i < count; i++) {
        xs.push(-(count - 1 - i) * 2);
    }
    return xs;
}

function createLiveChart(containerId) {
    const container = document.getElementById(containerId);
    const axis = UPLOT_AXIS;
    const series = (label, color) => ({ label, stroke: color, width: 2, value: (u, v) => v == null ? '--' : v + ' W' });
    const opts = {
        width: container.clientWidth || 600,
        height: 150,
        cursor: { drag: { x: false, y: false } },
        scales: { x: { time: false } },
        axes: [
            { ...axis, values: (u, vals) => vals.map(v => -v + 's') },
            { ...axis, size: 55 }
        ],
        series: [
            { label: 'Zeit', value: (u, v) => 'vor ' + (v == null ? '--' : -v + 's') },
            series('PV', '#ffd100'),
            { ...series('Akku', '#11dd00'), show: false, value: (u, v) => v == null ? '--' : v + ' W' + (v > 0 ? ' (entlädt)' : v < 0 ? ' (lädt)' : '') },
            series('Verbrauch', '#c94545'),
            { ...series('Netz', '#6c019e'), value: (u, v) => v == null ? '--' : v + ' W' + (v > 0 ? ' (speist ein)' : v < 0 ? ' (bezieht)' : '') }
        ]
    };
    const chart = new uPlot(opts, [[], [], [], [], []], container);
    fitToContainer(chart, container);
    return chart;
}


function initializeDashboard() {
    // 2. Sankey Energiefluss
    sankeyChart = new SankeyChart('powerflow-chart');


    // 4. Live Liniendiagramm
    liveChart = createLiveChart('chart-live-line');

    // Polling starten
    prefillLiveChart().finally(() => {
        setInterval(updateDashboard, 2000);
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

function prefillLiveChart() {
    return fetch('/api/data/telemetry?last=' + (maxLivePoints - 1))
        .then(res => res.json())
        .then(data => {
            if (!data || !data.t) return;
            historyData = {
                times: data.t,
                pv: data.pv_input_power,
                load: data.load_combined_power,
                bat: data.battery_power,
                meter: data.meter_power
            };
        })
        .catch(err => console.error("Fehler beim Vorbefüllen des Live-Charts:", err));
}

function updateTotalStats() {
    fetch('/api/total_stats')
        .then(res => res.json())
        .then(data => {
            document.getElementById('val-total-pv').innerText = data.pv_kwh + " kWh";
            document.getElementById('val-self-sufficiency').innerText = data.self_sufficiency_pct + "%";
            document.getElementById('val-self-consumption').innerText = data.self_consumption_pct + "%";
            document.getElementById('val-battery-cycles').innerText = data.battery_cycles ?? "--";
        })
        .catch(err => console.error("Fehler beim Abrufen der Gesamtstatistik:", err));
}

function updateGridTotals() {
    fetch('/api/grid_totals')
        .then(res => res.json())
        .then(data => {
            document.getElementById('val-grid-out').innerText = data.grid_out_kwh + " kWh";
            document.getElementById('val-grid-in').innerText = data.grid_in_kwh + " kWh";
            document.getElementById('val-self-consumed').innerText = data.self_consumed_kwh + " kWh";
            document.getElementById('val-earnings').innerText = data.earnings_eur.toFixed(2) + " €";
            document.getElementById('val-expenses').innerText = data.expenses_eur.toFixed(2) + " €";
            document.getElementById('val-savings').innerText = data.savings_eur.toFixed(2) + " €";
        })
        .catch(err => console.error("Fehler beim Abrufen der Grid Totals:", err));
}

function updateDashboard() {
    fetch('/api/live')
        .then(res => res.json())
        .then(data => {
            const statusEl = document.getElementById('status');
            if (data.connected) {
                statusEl.innerText = "ONLINE";
                statusEl.className = "status-badge status-online";
            } else {
                statusEl.innerText = "OFFLINE";
                statusEl.className = "status-badge status-offline";
            }

            const soc = data.battery_soc || 0;
            if (data.connected) latestLiveSoc = soc;
            const pv = data.pv_input_power || 0;
            if (data.connected) {
                const nowMs = Date.now();
                const a = smoothedLivePv == null ? 1 : 1 - Math.exp(-(nowMs - smoothedLivePvTs) / 1000 / LIVE_PV_TAU_S);
                smoothedLivePv = smoothedLivePv == null ? pv : smoothedLivePv + a * (pv - smoothedLivePv);
                smoothedLivePvTs = nowMs;
            }
            const load = data.load_combined_power || 0;
            const batPwr = data.battery_power || 0;
            const meter = data.meter_power || 0;

            document.getElementById('val-pv').innerText = pv + " W";
            const pvStrings = Object.keys(data).filter(k => /^pv\d+_power$/.test(k)).sort();
            document.getElementById('val-pv-strings').innerText = pvStrings.length > 1 ? pvStrings.map(k => data[k] ?? '--').join(' / ') + " W" : '';
            document.getElementById('val-load').innerText = load + " W";
            document.getElementById('val-bat-pwr').innerText = batPwr + " W";
            document.getElementById('val-meter').innerText = Math.abs(meter) + " W";
            document.getElementById('title-meter').innerText = meter < 0 ? "Netzbezug" : "Einspeisung";
            document.getElementById('title-meter').style.color = meter < 0 ? "#b89c94" : "#a2b894";

            const batPwrEl = document.getElementById('val-bat-pwr');
            if (batPwr > 0) {
                batPwrEl.style.color = '#ffb499';
            } else if (batPwr < 0) {
                batPwrEl.style.color = '#d0ffc6';
            } else {
                batPwrEl.style.color = '#c7c8cc';
            }

            const gradientColor = Math.round(((100 - soc) / 100) * 255).toString(16).padStart(2, '0') + Math.round((soc / 100) * 255).toString(16).padStart(2, '0') + '00aa';
            document.getElementById('val-bat-soc').innerText = soc + "%";
            document.getElementById('kpi-battery').style.background = 'linear-gradient(to right, #' + gradientColor + ' 0% ' + (soc-5) + '%, #000000aa ' + (soc+5) + '% 100%)';
            console.log(document.getElementById('kpi-battery').style.background);

            const minFlow = 10;
            const clip = v => (v >= minFlow ? v : 0);
            const batCharge = clip(batPwr < 0 ? Math.abs(batPwr) : 0);
            const batDischarge = clip(batPwr > 0 ? batPwr : 0);
            const gridFeed = clip(meter > 0 ? meter : 0);
            const gridTake = clip(meter < 0 ? Math.abs(meter) : 0);

            // Sankey links: PV→Load, PV→Battery, PV→Grid, Battery→Load, Grid→Load
            const pvToLoad = Math.max(0, pv - batCharge - gridFeed);

            sankeyChart.setData([
                { from: 'pv', to: 'load', value: pvToLoad },
                { from: 'pv', to: 'batIn', value: batCharge },
                { from: 'pv', to: 'gridOut', value: gridFeed },
                { from: 'batOut', to: 'load', value: batDischarge },
                { from: 'gridIn', to: 'load', value: gridTake }
            ]);

            historyData.times.push(data.timestamp);
            historyData.pv.push(pv);
            historyData.load.push(load);
            historyData.bat.push(batPwr);
            historyData.meter.push(meter);

            if (historyData.times.length > maxLivePoints) {
                historyData.times.shift();
                historyData.pv.shift();
                historyData.load.shift();
                historyData.bat.shift();
                historyData.meter.shift();
            }

            liveChart.setData([
                getRelativeTimes(historyData.times.length),
                historyData.pv, historyData.load, historyData.bat, historyData.meter
            ]);
            
        })
        .catch(err => console.error("Fehler beim Abrufen der Live-Daten:", err));
}

function updateDailyStats() {
    fetch('/api/daily_stats')
        .then(res => res.json())
        .then(data => {
            document.getElementById('val-today-pv').innerText = data.pv_kwh + " kWh";
            document.getElementById('val-today-load').innerText = data.load_kwh + " kWh";
            document.getElementById('val-today-grid-in').innerText = data.grid_in_kwh + " kWh";
            document.getElementById('val-today-grid-out').innerText = data.grid_out_kwh + " kWh";
        })
        .catch(err => console.error("Fehler beim Abrufen der Tagesstatistik:", err));
}
