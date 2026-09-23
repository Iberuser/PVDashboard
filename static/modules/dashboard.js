const maxLivePoints = 60;
let historyData = { times: [], pv: [], load: [], bat: [], meter: [] };
let sankeyData = null;
let sankeyLayout = null;


function getRelativeTimeLabels(count) {
    const labels = [];
    for (let i = 0; i < count; i++) {
        const secondsAgo = (count - 1 - i) * 2;
        labels.push(`${secondsAgo}s`);
    }
    return labels;
}


function initializeDashboard() {
    // 1. SoC Gauge
    Plotly.newPlot('plotly-soc', [{
        type: "indicator",
        mode: "gauge+number",
        value: 0,
        number: { suffix: "%", font: { color: "#10b981", size: 32 } },
        textfont: { color: '#f0f9ff', size: 14 },
        gauge: {
            axis: { range: [0, 100], tickwidth: 1, tickcolor: "#f0f9ff", tickfont: { color: '#a6a9b0', size: 12 } },
            bar: { color: "#10b981", size: 2 },
            bgcolor: "#334155",
            borderwidth: 0
        }
    }], {
        paper_bgcolor: 'rgba(0,0,0,0)',
        plot_bgcolor: 'rgba(0,0,0,0)',
        margin: { t: 25, b: 15, l: 30, r: 30 }
    }, {responsive: false, displayModeBar: false});


    // 2. Sankey Energiefluss
    sankeyData = [{
        type: 'sankey',
        orientation: 'h',
        arrangement: 'snap',
        node: {
            pad: 20,
            thickness: 18,
            label: ['PV', 'Akku', 'Netz', 'Verbrauch'],
            color: ['#f59e0b', '#10b981', '#aa00ff', '#c94545']
        },
        link: {
            source: [0, 0, 0, 1, 2],
            target: [3, 1, 2, 3, 3],
            value:  [1, 1, 1, 0, 0],
            color:  [
                'rgba(245,158,11,0.35)',
                'rgba(16,185,129,0.35)',
                'rgba(170,0,255,0.35)',
                'rgba(16,185,129,0.35)',
                'rgba(170,0,255,0.35)'
            ]
        }
    }];
    sankeyLayout = {
        paper_bgcolor: 'rgba(0,0,0,0)',
        plot_bgcolor: 'rgba(0,0,0,0)',
        margin: { t: 10, b: 10, l: 10, r: 10 },
        font: { color: '#cbd5e1', size: 13 },
        transition: { duration: 0 }
    };
    Plotly.newPlot('plotly-sankey', sankeyData, sankeyLayout, {responsive: true, displayModeBar: false});


    // 4. Live Liniendiagramm
    Plotly.newPlot('plotly-live-line', [
        { x: [], y: [], name: 'PV', mode: 'lines', line: { color: '#ffd100', width: 2 } },
        { x: [], y: [], name: 'Verbrauch', mode: 'lines', line: { color: '#c94545', width: 2 } },
        { x: [], y: [], name: 'Akku (positiv bei Ladend)', mode: 'lines', line: { color: '#11dd00', width: 2 } },
        { x: [], y: [], name: 'Netz (positiv bei Einspeisung)', mode: 'lines', line: { color: '#6c019e', width: 2 } }
    ], {
        template: 'plotly_dark',
        paper_bgcolor: 'rgba(0,0,0,0)',
        plot_bgcolor: 'rgba(0,0,0,0)',
        margin: { t: 20, b: 40, l: 40, r: 20 },
        hovermode: 'x unified',
        hoverlabel: { bgcolor: '#1e293b', font: { color: '#f0f9ff', size: 14 }, bordercolor: '#475569' },
        legend: { orientation: 'h', x: 0.2, y: 1.25, font: { color: '#cbd5e1', size: 15 } },
        xaxis: { tickfont: { color: '#a6a9b0', size: 12 }, gridcolor: '#283046' },
        yaxis: { tickfont: { color: '#a6a9b0', size: 12 }, gridcolor: '#283046' },
        dragmode: false
    }, {responsive: true, displayModeBar: false, scrollZoom: false});

    // Polling starten
    setInterval(updateDashboard, 2000);
    updateDashboard();
    updateGridTotals();
    setInterval(updateGridTotals, 10000);
    updateDailyStats();
    setInterval(updateDailyStats, 30000);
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
            const pv = data.pv_input_power || 0;
            const load = data.load_combined_power || 0;
            const batPwr = data.battery_power || 0;
            const meter = data.meter_power || 0;

            document.getElementById('val-pv').innerText = pv + " W";
            document.getElementById('val-load').innerText = load + " W";
            document.getElementById('val-bat-pwr').innerText = batPwr + " W";
            document.getElementById('val-meter').innerText = meter + " W";

            const batPwrEl = document.getElementById('val-bat-pwr');
            if (batPwr > 0) {
                batPwrEl.style.color = '#ffb499';
            } else if (batPwr < 0) {
                batPwrEl.style.color = '#d0ffc6';
            } else {
                batPwrEl.style.color = '#c7c8cc';
            }

            Plotly.restyle('plotly-soc', { value: soc });

            const batCharge = batPwr < 0 ? Math.abs(batPwr) : 0;
            const batDischarge = batPwr > 0 ? batPwr : 0;
            const gridFeed = meter > 0 ? meter : 0;
            const gridTake = meter < 0 ? Math.abs(meter) : 0;

            // Sankey links: PV→Load, PV→Battery, PV→Grid, Battery→Load, Grid→Load
            const pvToLoad = Math.max(1, pv - batCharge - gridFeed);
            const pvToBat = Math.max(batCharge > 0 ? 1 : 0, batCharge);
            const pvToGrid = Math.max(gridFeed > 0 ? 1 : 0, gridFeed);
            const batToLoad = Math.max(batDischarge > 0 ? 1 : 0, batDischarge);
            const gridToLoad = Math.max(gridTake > 0 ? 1 : 0, gridTake);

            sankeyData[0].link.value = [pvToLoad, pvToBat, pvToGrid, batToLoad, gridToLoad];
            Plotly.react('plotly-sankey', sankeyData, sankeyLayout);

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

            const relativeLabels = getRelativeTimeLabels(historyData.times.length);
            Plotly.update('plotly-live-line', {
                x: [relativeLabels, relativeLabels, relativeLabels, relativeLabels],
                y: [historyData.pv, historyData.load, historyData.bat, historyData.meter]
            });
            
        })
        .catch(err => console.error("Fehler beim Abrufen der Live-Daten:", err));
}

function updateDailyStats() {
    fetch('/api/daily_stats')
        .then(res => res.json())
        .then(data => {
            document.getElementById('val-self-sufficiency').innerText = data.self_sufficiency_pct + "%";
            document.getElementById('val-self-consumption').innerText = data.self_consumption_pct + "%";
            document.getElementById('val-today-pv').innerText = data.pv_kwh + " kWh";
            document.getElementById('val-today-load').innerText = data.load_kwh + " kWh";
            document.getElementById('val-today-grid-in').innerText = data.grid_in_kwh + " kWh";
            document.getElementById('val-today-grid-out').innerText = data.grid_out_kwh + " kWh";
        })
        .catch(err => console.error("Fehler beim Abrufen der Tagesstatistik:", err));
}
